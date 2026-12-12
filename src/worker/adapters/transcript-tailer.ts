import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { JsonValue } from 'orca/worker';
import type { NormalizedToolEvent } from '../../shared/types.ts';
import type { CommandStore } from '../command-store.ts';
import type { SubagentRegistry } from '../subagent-registry.ts';
import {
  extractWorkspacePathsFromCommand,
  mapToolCallToEvent,
  unwrapArgString,
} from './orca-hook-adapter.ts';

type TranscriptLine = {
  step_index?: number;
  type?: string;
  status?: string;
  model?: string;
  content?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thinking?: string;
  tool_calls?: Array<{
    name?: string;
    args?: JsonValue;
  }>;
  truncated_fields?: string[];
};

type TailCursor = {
  offset: number;
  partialLine: string;
  convId: string;
  pendingCommandIds: string[];
  pendingInvokeCount: number;
};

const RETRYABLE_CODES = new Set(['EBUSY', 'EACCES']);
const ACTIVE_TRANSCRIPT_WINDOW_MS = 10 * 60 * 1000;

function extractConversationId(transcriptPath: string): string {
  const normalized = transcriptPath.replace(/\\/g, '/');
  const match = normalized.match(/\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
  if (match?.[1]) return match[1];
  return path.basename(path.dirname(transcriptPath));
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function readRangeWithRetry(
  filePath: string,
  offset: number,
  length: number,
  retries = 2
): Promise<Buffer> {
  let attempt = 0;
  while (true) {
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(filePath, 'r');
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  }
}

async function readTextWithRetry(filePath: string, retries = 2): Promise<string> {
  let attempt = 0;
  while (true) {
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    }
  }
}

export type TranscriptTailerOptions = {
  brainDir?: string;
  pollIntervalMs?: number;
  rescanIntervalMs?: number;
  getWorkspaceRoot: () => string | null;
  subagentRegistry?: SubagentRegistry;
  commandStore?: CommandStore;
  onEvent: (ev: NormalizedToolEvent) => void;
  onError?: (err: unknown) => void;
};

export class TranscriptTailer {
  private readonly brainDir: string;
  private readonly pollIntervalMs: number;
  private readonly rescanIntervalMs: number;
  private readonly getWorkspaceRoot: () => string | null;
  private readonly subagentRegistry?: SubagentRegistry;
  private readonly commandStore?: CommandStore;
  private readonly onEvent: (ev: NormalizedToolEvent) => void;
  private readonly onError?: (err: unknown) => void;

  private readonly cursors = new Map<string, TailCursor>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private reading = false;
  private stopped = false;

  constructor(options: TranscriptTailerOptions) {
    this.brainDir =
      options.brainDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 2000;
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.subagentRegistry = options.subagentRegistry;
    this.commandStore = options.commandStore;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.discoverActiveTranscripts(true);
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.rescanTimer = setInterval(() => {
      void this.discoverActiveTranscripts(false);
    }, this.rescanIntervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.pollTimer = null;
    this.rescanTimer = null;
  }

  async discoverActiveTranscripts(seekToEnd: boolean): Promise<void> {
    if (this.stopped) return;
    try {
      const entries = await fs.readdir(this.brainDir, { withFileTypes: true });
      const cutoff = Date.now() - ACTIVE_TRANSCRIPT_WINDOW_MS;
      const activeSet = new Set<string>();

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(
          this.brainDir,
          entry.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
        try {
          const stat = await fs.stat(candidate);
          if (stat.mtimeMs >= cutoff) {
            activeSet.add(candidate);
            if (!this.cursors.has(candidate)) {
              this.cursors.set(candidate, {
                offset: seekToEnd ? stat.size : 0,
                partialLine: '',
                convId: entry.name,
                pendingCommandIds: [],
                pendingInvokeCount: 0,
              });
            }
          }
        } catch {
          // Directory may not have logs yet
        }
      }

      for (const existing of Array.from(this.cursors.keys())) {
        if (!activeSet.has(existing)) {
          this.cursors.delete(existing);
        }
      }
    } catch {
      // brainDir may not exist yet
    }
  }

  /**
   * Exposed for deterministic testing and interval polling.
   */
  async poll(): Promise<void> {
    if (this.stopped || this.reading || this.cursors.size === 0) return;
    this.reading = true;
    try {
      for (const [transcriptPath, cursor] of this.cursors.entries()) {
        await this.pollSingleFile(transcriptPath, cursor);
      }
    } finally {
      this.reading = false;
    }
  }

  private async pollSingleFile(transcriptPath: string, cursor: TailCursor): Promise<void> {
    try {
      const stat = await fs.stat(transcriptPath);
      if (stat.size < cursor.offset) {
        cursor.offset = 0;
        cursor.partialLine = '';
      }
      if (stat.size === cursor.offset) return;

      const deltaLen = stat.size - cursor.offset;
      const buf = await readRangeWithRetry(transcriptPath, cursor.offset, deltaLen);
      cursor.offset += buf.length;

      const chunk = cursor.partialLine + buf.toString('utf8');
      const lines = chunk.split('\n');
      cursor.partialLine = lines.pop() ?? '';

      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        await this.processLine(transcriptPath, cursor, trimmed);
      }
    } catch (err) {
      this.onError?.(err);
    }
  }

  private async processLine(
    transcriptPath: string,
    cursor: TailCursor,
    rawJson: string
  ): Promise<void> {
    let parsed: TranscriptLine;
    try {
      parsed = JSON.parse(rawJson) as TranscriptLine;
    } catch {
      return;
    }

    if (
      Array.isArray(parsed.truncated_fields) &&
      parsed.truncated_fields.length > 0 &&
      typeof parsed.step_index === 'number'
    ) {
      const fullEntry = await this.readFullStep(transcriptPath, parsed.step_index);
      if (fullEntry) parsed = fullEntry;
    }

    // Handle GENERIC tool-result step
    if (parsed.type === 'GENERIC' && typeof parsed.content === 'string') {
      if (cursor.pendingInvokeCount > 0) {
        cursor.pendingInvokeCount = Math.max(0, cursor.pendingInvokeCount - 1);
        this.subagentRegistry?.bindFromGenericOutput(cursor.convId, parsed.content);
      }
      if (cursor.pendingCommandIds.length > 0) {
        const cmdId = cursor.pendingCommandIds.shift()!;
        this.commandStore?.completeCommand(cmdId, parsed.content);
      }
      return;
    }

    const hasTelemetry =
      parsed.type === 'PLANNER_RESPONSE' ||
      typeof parsed.input_tokens === 'number' ||
      typeof parsed.cache_read_tokens === 'number' ||
      typeof parsed.output_tokens === 'number' ||
      typeof parsed.thinking === 'string';

    let agent = hasTelemetry
      ? this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
          stepIndex: parsed.step_index,
          model: parsed.model,
          inputTokens: parsed.input_tokens,
          cacheReadTokens: parsed.cache_read_tokens,
          outputTokens: parsed.output_tokens,
          thinking: parsed.thinking,
        })
      : undefined;

    if (!Array.isArray(parsed.tool_calls) || parsed.tool_calls.length === 0) return;

    if (!agent) {
      agent = this.subagentRegistry?.touchAgent(cursor.convId, parsed.model);
    }
    const root = this.getWorkspaceRoot();
    const kind: 'tool_start' | 'tool_end' =
      parsed.status === 'RUNNING' || parsed.status === 'PENDING' ? 'tool_start' : 'tool_end';

    for (const tc of parsed.tool_calls) {
      if (!tc?.name) continue;
      const args =
        tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args)
          ? (tc.args as Record<string, unknown>)
          : {};

      if (tc.name === 'invoke_subagent') {
        const role = unwrapArgString(args.Role) ?? 'Subagent';
        const typeName = unwrapArgString(args.TypeName) ?? 'subagent';
        const modelArg = unwrapArgString(args.Model);
        this.subagentRegistry?.registerPendingInvoke(cursor.convId, role, typeName, modelArg);
        cursor.pendingInvokeCount += 1;
        continue;
      }

      if (tc.name === 'run_command' && this.commandStore && agent) {
        const commandLine = unwrapArgString(args.CommandLine) ?? '';
        const toolSummary = unwrapArgString(args.toolSummary) ?? 'PowerShell command';
        const entry = this.commandStore.startCommand({
          agent,
          commandLine,
          toolSummary,
        });
        this.subagentRegistry?.recordTimelineEvent({
          timestamp: Date.now(),
          agentId: agent.id,
          agentRole: agent.role,
          agentColor: agent.color,
          kind: 'tool',
          title: `Run: ${toolSummary}`,
          ...(commandLine ? { detail: commandLine } : {}),
        });
        cursor.pendingCommandIds.push(entry.id);

        if (root && commandLine) {
          const readPaths = extractWorkspacePathsFromCommand(commandLine, root);
          for (const relPath of readPaths) {
            this.subagentRegistry?.recordFileTouch(cursor.convId, relPath, 'Read', 'reading');
            this.onEvent({
              kind,
              toolName: 'run_command',
              filePath: path.resolve(root, relPath),
              relPath,
              action: 'reading',
              timestamp: Date.now(),
              source: 'transcript',
              agentId: agent.id,
              agentRole: agent.role,
              ...(agent.model ? { agentModel: agent.model } : {}),
              agentColor: agent.color,
            });
          }
        }
        continue;
      }

      if (!root) continue;
      const ev = mapToolCallToEvent(kind, tc.name, tc.args, root, 'transcript');
      if (ev) {
        if (agent) {
          ev.agentId = agent.id;
          ev.agentRole = agent.role;
          if (agent.model) ev.agentModel = agent.model;
          ev.agentColor = agent.color;
          const verb =
            ev.action === 'reading'
              ? 'Read'
              : ev.action === 'creating'
                ? 'Created'
                : 'Modified';
          this.subagentRegistry?.recordFileTouch(cursor.convId, ev.relPath, verb, ev.action);
        }
        this.onEvent(ev);
      }
    }
  }

  private async readFullStep(
    transcriptPath: string,
    stepIndex: number
  ): Promise<TranscriptLine | null> {
    const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
    try {
      const text = await readTextWithRetry(fullPath);
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as TranscriptLine;
          if (obj.step_index === stepIndex) return obj;
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // transcript_full.jsonl may not exist
    }
    return null;
  }

  setActiveFileForTest(filePath: string, initialOffset = 0): void {
    this.cursors.clear();
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: '',
      convId: extractConversationId(filePath),
      pendingCommandIds: [],
      pendingInvokeCount: 0,
    });
  }
}

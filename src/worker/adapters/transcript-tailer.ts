import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { JsonValue } from 'orca/worker';
import type { NormalizedToolEvent } from '../../shared/types.ts';
import type { CommandStore } from '../command-store.ts';
import { normalizeWindowsPath, toWorkspaceRelative } from '../path-utils.ts';
import type { SubagentRegistry } from '../subagent-registry.ts';
import {
  extractWorkspacePathsFromCommand,
  mapToolCallToEvent,
  unwrapArgString,
} from './orca-hook-adapter.ts';

type TranscriptToolCall = {
  name?: string;
  args?: JsonValue;
};

type TranscriptLine = {
  step_index?: number;
  type?: string;
  status?: string;
  exit_code?: number;
  model?: string;
  content?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thinking?: string;
  tool_calls?: TranscriptToolCall[];
  truncated_fields?: string[];
};

type PendingToolEntry =
  | { kind: 'run_command'; commandId: string }
  | { kind: 'invoke_subagent' }
  | { kind: 'other' };

type WorkspaceAffinity = 'unknown' | 'match' | 'other';

type TailCursor = {
  offset: number;
  partialLine: string;
  convId: string;
  pendingTools: PendingToolEntry[];
  workspaceAffinity: WorkspaceAffinity;
};

const RETRYABLE_CODES = new Set(['EBUSY', 'EACCES']);
const ACTIVE_TRANSCRIPT_WINDOW_MS = 10 * 60 * 1000;
const TAIL_HYDRATE_BYTES = 64 * 1024;
const FULL_STEP_TAIL_BYTES = 256 * 1024;
const PATH_ARG_KEYS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'SearchPath',
  'Directory',
  'target_file',
];

function extractConversationId(transcriptPath: string): string {
  const normalized = transcriptPath.replace(/\\/g, '/');
  const match = normalized.match(/\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
  if (match?.[1]) return match[1];
  return path.basename(path.dirname(transcriptPath));
}

function isSharedSystemPath(rawPath: string): boolean {
  const norm = normalizeWindowsPath(rawPath).toLowerCase();
  const tmpNorm = normalizeWindowsPath(os.tmpdir()).toLowerCase();
  return (
    norm.includes('/.gemini/') ||
    norm.includes('/.agents/') ||
    norm.includes('/appdata/') ||
    (tmpNorm.length > 0 && norm.startsWith(tmpNorm))
  );
}

function evaluateToolCallsAffinity(
  toolCalls: TranscriptToolCall[] | undefined,
  workspaceRoot: string | null
): WorkspaceAffinity {
  if (!workspaceRoot || !Array.isArray(toolCalls) || toolCalls.length === 0) {
    return 'unknown';
  }
  const normRootLower = normalizeWindowsPath(workspaceRoot).toLowerCase();
  let sawExternalPath = false;

  for (const tc of toolCalls) {
    if (!tc?.args || typeof tc.args !== 'object' || Array.isArray(tc.args)) continue;
    const args = tc.args as Record<string, unknown>;

    for (const key of PATH_ARG_KEYS) {
      const rawPath = unwrapArgString(args[key]);
      if (!rawPath) continue;
      if (toWorkspaceRelative(rawPath, workspaceRoot)) {
        return 'match';
      }
      if (path.isAbsolute(rawPath) && !isSharedSystemPath(rawPath)) {
        sawExternalPath = true;
      }
    }

    if (tc.name === 'run_command') {
      const cmd = unwrapArgString(args.CommandLine);
      if (cmd) {
        const normCmd = cmd.replace(/\\/g, '/').toLowerCase();
        if (normCmd.includes(normRootLower)) {
          return 'match';
        }
        if (extractWorkspacePathsFromCommand(cmd, workspaceRoot, 1).length > 0) {
          return 'match';
        }
      }
    }
  }

  return sawExternalPath ? 'other' : 'unknown';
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
  private readonly matchedConvIds = new Set<string>();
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
              const preMatched = this.matchedConvIds.has(entry.name);
              this.cursors.set(candidate, {
                offset: seekToEnd ? stat.size : 0,
                partialLine: '',
                convId: entry.name,
                pendingTools: [],
                workspaceAffinity: preMatched ? 'match' : 'unknown',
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
   * Re-evaluate workspace affinity for active transcripts and hydrate latest Context/Cache
   * metrics from the tail of matching transcripts without reading whole files.
   */
  async hydrateForWorkspace(workspaceRoot: string | null): Promise<void> {
    this.matchedConvIds.clear();
    for (const cursor of this.cursors.values()) {
      cursor.workspaceAffinity = 'unknown';
      cursor.pendingTools.length = 0;
    }
    if (!workspaceRoot) return;

    await this.discoverActiveTranscripts(true);

    for (const [transcriptPath, cursor] of this.cursors.entries()) {
      try {
        const stat = await fs.stat(transcriptPath);
        if (stat.size === 0) continue;

        const readLen = Math.min(stat.size, TAIL_HYDRATE_BYTES);
        const startOffset = stat.size - readLen;
        const buf = await readRangeWithRetry(transcriptPath, startOffset, readLen);
        const rawText = buf.toString('utf8');
        const lines = rawText.split('\n');
        // Drop potentially truncated first line if we started mid-file
        if (startOffset > 0 && lines.length > 0) {
          lines.shift();
        }

        let affinity: WorkspaceAffinity = 'unknown';
        let latestPlanner: TranscriptLine | null = null;

        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          let parsed: TranscriptLine;
          try {
            parsed = JSON.parse(trimmed) as TranscriptLine;
          } catch {
            continue;
          }

          const lineAff = evaluateToolCallsAffinity(parsed.tool_calls, workspaceRoot);
          if (lineAff === 'match') {
            affinity = 'match';
          } else if (lineAff === 'other' && affinity === 'unknown') {
            affinity = 'other';
          }

          if (
            parsed.type === 'PLANNER_RESPONSE' &&
            (typeof parsed.input_tokens === 'number' ||
              typeof parsed.cache_read_tokens === 'number' ||
              typeof parsed.output_tokens === 'number')
          ) {
            latestPlanner = parsed;
          }
        }

        cursor.workspaceAffinity = affinity;
        if (affinity === 'match') {
          this.matchedConvIds.add(cursor.convId);
          if (latestPlanner) {
            this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
              stepIndex: latestPlanner.step_index,
              model: latestPlanner.model,
              inputTokens: latestPlanner.input_tokens,
              cacheReadTokens: latestPlanner.cache_read_tokens,
              outputTokens: latestPlanner.output_tokens,
              thinking: latestPlanner.thinking,
            });
          }
        }
      } catch {
        // Ignore transient read errors during hydration
      }
    }
  }

  private hasAnyMatchedCursor(): boolean {
    if (this.matchedConvIds.size > 0) return true;
    for (const c of this.cursors.values()) {
      if (c.workspaceAffinity === 'match') return true;
    }
    return false;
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

  private resolveGenericStep(cursor: TailCursor, parsed: TranscriptLine): void {
    const content = typeof parsed.content === 'string' ? parsed.content : '';
    if (!content && typeof parsed.exit_code !== 'number') return;
    if (cursor.pendingTools.length === 0) return;

    const looksLikeCommand =
      typeof parsed.exit_code === 'number' || /Command exited with code\s+-?\d+/i.test(content);
    if (looksLikeCommand) {
      const cmdIdx = cursor.pendingTools.findIndex((t) => t.kind === 'run_command');
      if (cmdIdx !== -1) {
        const [entry] = cursor.pendingTools.splice(cmdIdx, 1);
        if (entry.kind === 'run_command') {
          this.commandStore?.completeCommand(entry.commandId, content, parsed.exit_code);
        }
        return;
      }
    }

    const looksLikeInvoke = /conversationId|subagent/i.test(content);
    if (looksLikeInvoke) {
      const invIdx = cursor.pendingTools.findIndex((t) => t.kind === 'invoke_subagent');
      if (invIdx !== -1) {
        cursor.pendingTools.splice(invIdx, 1);
        const bound = this.subagentRegistry?.bindFromGenericOutput(cursor.convId, content);
        if (bound && cursor.workspaceAffinity === 'match') {
          this.matchedConvIds.add(bound.id);
        }
        return;
      }
    }

    const head = cursor.pendingTools.shift()!;
    if (head.kind === 'run_command') {
      this.commandStore?.completeCommand(head.commandId, content, parsed.exit_code);
    } else if (head.kind === 'invoke_subagent') {
      const bound = this.subagentRegistry?.bindFromGenericOutput(cursor.convId, content);
      if (bound && cursor.workspaceAffinity === 'match') {
        this.matchedConvIds.add(bound.id);
      }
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

    // Only read transcript_full.jsonl when tool_calls itself was truncated
    if (
      Array.isArray(parsed.truncated_fields) &&
      parsed.truncated_fields.includes('tool_calls') &&
      typeof parsed.step_index === 'number'
    ) {
      const fullEntry = await this.readFullStep(transcriptPath, parsed.step_index);
      if (fullEntry) parsed = fullEntry;
    }

    if (parsed.type === 'USER_INPUT') {
      return;
    }

    if (parsed.type === 'GENERIC') {
      if (cursor.workspaceAffinity !== 'other') {
        this.resolveGenericStep(cursor, parsed);
      }
      return;
    }

    const root = this.getWorkspaceRoot();
    if (this.matchedConvIds.has(cursor.convId) || this.subagentRegistry?.hasAgent(cursor.convId)) {
      cursor.workspaceAffinity = 'match';
    }

    const lineAffinity = evaluateToolCallsAffinity(parsed.tool_calls, root);
    if (lineAffinity === 'match') {
      cursor.workspaceAffinity = 'match';
      this.matchedConvIds.add(cursor.convId);
    } else if (lineAffinity === 'other' && cursor.workspaceAffinity === 'unknown') {
      cursor.workspaceAffinity = 'other';
    }

    // Prevent cross-workspace telemetry/agent bleed
    if (cursor.workspaceAffinity === 'other') {
      return;
    }
    if (cursor.workspaceAffinity === 'unknown' && this.hasAnyMatchedCursor()) {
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
        cursor.pendingTools.push({ kind: 'invoke_subagent' });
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
        cursor.pendingTools.push({ kind: 'run_command', commandId: entry.id });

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

      cursor.pendingTools.push({ kind: 'other' });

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
                : ev.action === 'deleting'
                  ? 'Deleted'
                  : 'Modified';
          this.subagentRegistry?.recordFileTouch(cursor.convId, ev.relPath, verb, ev.action);
        }
        this.onEvent(ev);
      }
    }
  }

  private findStepInLines(text: string, stepIndex: number): TranscriptLine | null {
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as TranscriptLine;
        if (obj.step_index === stepIndex) return obj;
      } catch {
        // ignore malformed or partial boundary line
      }
    }
    return null;
  }

  private async readFullStep(
    transcriptPath: string,
    stepIndex: number
  ): Promise<TranscriptLine | null> {
    const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
    try {
      const stat = await fs.stat(fullPath);
      if (stat.size > FULL_STEP_TAIL_BYTES) {
        const tailBuf = await readRangeWithRetry(
          fullPath,
          stat.size - FULL_STEP_TAIL_BYTES,
          FULL_STEP_TAIL_BYTES
        );
        const foundInTail = this.findStepInLines(tailBuf.toString('utf8'), stepIndex);
        if (foundInTail) return foundInTail;
      }
      const text = await readTextWithRetry(fullPath);
      return this.findStepInLines(text, stepIndex);
    } catch {
      // transcript_full.jsonl may not exist
    }
    return null;
  }

  setActiveFileForTest(filePath: string, initialOffset = 0): void {
    this.cursors.clear();
    this.matchedConvIds.clear();
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: '',
      convId: extractConversationId(filePath),
      pendingTools: [],
      workspaceAffinity: 'unknown',
    });
  }
}

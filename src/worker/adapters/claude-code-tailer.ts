import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { JsonValue } from 'orca/worker';
import type { NormalizedToolEvent } from '../../shared/types.ts';
import type { CommandStore } from '../command-store.ts';
import { toWorkspaceRelative } from '../path-utils.ts';
import type { SubagentRegistry } from '../subagent-registry.ts';
import {
  ACTIVE_TRANSCRIPT_WINDOW_MS,
  isPathInsideWorkspace,
  isSharedSystemPath,
  readRangeWithRetry,
  TAIL_HYDRATE_BYTES,
  type WorkspaceAffinity,
} from './jsonl-utils.ts';
import {
  extractWorkspacePathsFromCommand,
  mapToolCallToEvent,
  unwrapArgString,
} from './orca-hook-adapter.ts';

type ClaudeContentBlock = {
  type?: string;
  id?: string;
  name?: string;
  input?: JsonValue;
  thinking?: string;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
};

type ClaudeUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
};

type ClaudeLine = {
  type?: string;
  sessionId?: string;
  requestId?: string;
  timestamp?: string;
  cwd?: string;
  isSidechain?: boolean;
  uuid?: string;
  message?: {
    id?: string;
    model?: string;
    content?: ClaudeContentBlock[] | string;
    usage?: ClaudeUsage;
  };
};

export type ClaudeUsageTurn = {
  sessionId: string;
  requestId: string;
  messageId: string;
  model: string;
  ts: number;
  tokensIn: number;
  tokensOut: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
};

type ClaudeCursor = {
  offset: number;
  partialLine: string;
  convId: string;
  isSubagentFile: boolean;
  workspaceAffinity: WorkspaceAffinity;
  seenToolUseIds: Set<string>;
  commandByToolUseId: Map<string, string>;
};

export type ClaudeCodeTailerOptions = {
  projectsDir?: string;
  pollIntervalMs?: number;
  rescanIntervalMs?: number;
  isEnabled?: () => boolean;
  getWorkspaceRoot: () => string | null;
  subagentRegistry?: SubagentRegistry;
  commandStore?: CommandStore;
  onEvent: (ev: NormalizedToolEvent) => void;
  onUsageTurn?: (turn: ClaudeUsageTurn) => void;
  onError?: (err: unknown) => void;
};

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'text' in item) {
          const textVal = (item as { text?: unknown }).text;
          return typeof textVal === 'string' ? textVal : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function evaluateClaudeLineAffinity(
  parsed: ClaudeLine,
  workspaceRoot: string | null
): WorkspaceAffinity {
  if (!workspaceRoot) return 'unknown';

  if (typeof parsed.cwd === 'string' && parsed.cwd.trim().length > 0) {
    if (isPathInsideWorkspace(parsed.cwd, workspaceRoot)) {
      return 'match';
    }
    if (!isSharedSystemPath(parsed.cwd)) {
      return 'other';
    }
  }

  const blocks = Array.isArray(parsed.message?.content) ? parsed.message.content : [];
  let sawExternal = false;
  for (const b of blocks) {
    if (b?.type !== 'tool_use' || !b.input || typeof b.input !== 'object' || Array.isArray(b.input)) {
      continue;
    }
    const args = b.input as Record<string, unknown>;
    const candidate =
      unwrapArgString(args.file_path) ??
      unwrapArgString(args.path) ??
      unwrapArgString(args.notebook_path);
    if (candidate) {
      if (toWorkspaceRelative(candidate, workspaceRoot)) {
        return 'match';
      }
      if (path.isAbsolute(candidate) && !isSharedSystemPath(candidate)) {
        sawExternal = true;
      }
    }
  }

  return sawExternal ? 'other' : 'unknown';
}

export class ClaudeCodeTailer {
  private readonly projectsDir: string;
  private readonly pollIntervalMs: number;
  private readonly rescanIntervalMs: number;
  private readonly isEnabled: () => boolean;
  private readonly getWorkspaceRoot: () => string | null;
  private readonly subagentRegistry?: SubagentRegistry;
  private readonly commandStore?: CommandStore;
  private readonly onEvent: (ev: NormalizedToolEvent) => void;
  private readonly onUsageTurn?: (turn: ClaudeUsageTurn) => void;
  private readonly onError?: (err: unknown) => void;

  private readonly cursors = new Map<string, ClaudeCursor>();
  private readonly matchedConvIds = new Set<string>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private reading = false;
  private stopped = false;

  constructor(options: ClaudeCodeTailerOptions) {
    this.projectsDir = options.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 2500;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.subagentRegistry = options.subagentRegistry;
    this.commandStore = options.commandStore;
    this.onEvent = options.onEvent;
    this.onUsageTurn = options.onUsageTurn;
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
    if (this.stopped || !this.isEnabled()) return;
    let projectDirs;
    try {
      projectDirs = await fs.readdir(this.projectsDir, { withFileTypes: true });
    } catch {
      // ~/.claude/projects does not exist on machines without Claude Code
      return;
    }

    const cutoff = Date.now() - ACTIVE_TRANSCRIPT_WINDOW_MS;
    const activeSet = new Set<string>();

    const trackCandidate = async (
      filePath: string,
      isSubagentFile: boolean,
      parentSessionId?: string
    ) => {
      try {
        const stat = await fs.stat(filePath);
        if (stat.mtimeMs < cutoff) return;
        activeSet.add(filePath);
        if (!this.cursors.has(filePath)) {
          const baseId = path.basename(filePath, '.jsonl');
          const convId = `claude:${baseId}`;
          const preMatched = this.matchedConvIds.has(convId);
          if (isSubagentFile && parentSessionId) {
            // <sessionId>/subagents/<agent>.jsonl is structurally a child of that session
            this.subagentRegistry?.registerParent(convId, `claude:${parentSessionId}`);
          }
          this.cursors.set(filePath, {
            offset: seekToEnd ? stat.size : 0,
            partialLine: '',
            convId,
            isSubagentFile,
            workspaceAffinity: preMatched ? 'match' : 'unknown',
            seenToolUseIds: new Set<string>(),
            commandByToolUseId: new Map<string, string>(),
          });
        }
      } catch {
        // File vanished or unreadable
      }
    };

    for (const projEntry of projectDirs) {
      if (!projEntry.isDirectory()) continue;
      const projPath = path.join(this.projectsDir, projEntry.name);
      let entries;
      try {
        entries = await fs.readdir(projPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          await trackCandidate(path.join(projPath, entry.name), false);
        } else if (entry.isDirectory()) {
          const subDir = path.join(projPath, entry.name, 'subagents');
          try {
            const subFiles = await fs.readdir(subDir, { withFileTypes: true });
            for (const sf of subFiles) {
              if (sf.isFile() && sf.name.endsWith('.jsonl')) {
                await trackCandidate(path.join(subDir, sf.name), true, entry.name);
              }
            }
          } catch {
            // No subagents folder
          }
        }
      }
    }

    for (const existing of Array.from(this.cursors.keys())) {
      if (!activeSet.has(existing)) {
        this.cursors.delete(existing);
      }
    }
  }

  async hydrateForWorkspace(workspaceRoot: string | null): Promise<void> {
    this.matchedConvIds.clear();
    for (const cursor of this.cursors.values()) {
      cursor.workspaceAffinity = 'unknown';
      cursor.commandByToolUseId.clear();
    }
    if (!workspaceRoot || !this.isEnabled()) return;

    await this.discoverActiveTranscripts(true);

    for (const [filePath, cursor] of this.cursors.entries()) {
      try {
        const stat = await fs.stat(filePath);
        if (stat.size === 0) continue;

        const readLen = Math.min(stat.size, TAIL_HYDRATE_BYTES);
        const startOffset = stat.size - readLen;
        const buf = await readRangeWithRetry(filePath, startOffset, readLen);
        const lines = buf.toString('utf8').split('\n');
        if (startOffset > 0 && lines.length > 0) lines.shift();

        let affinity: WorkspaceAffinity = 'unknown';
        let latestAssistant: ClaudeLine | null = null;

        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          let parsed: ClaudeLine;
          try {
            parsed = JSON.parse(trimmed) as ClaudeLine;
          } catch {
            continue;
          }
          const lineAff = evaluateClaudeLineAffinity(parsed, workspaceRoot);
          if (lineAff === 'match') affinity = 'match';
          else if (lineAff === 'other' && affinity === 'unknown') affinity = 'other';

          if (parsed.type === 'assistant' && parsed.message?.usage) {
            latestAssistant = parsed;
          }
        }

        cursor.workspaceAffinity = affinity;
        if (affinity === 'match') {
          this.matchedConvIds.add(cursor.convId);
          if (latestAssistant?.message?.usage) {
            this.recordClaudeUsage(cursor, latestAssistant);
          }
        }
      } catch {
        // Ignore transient hydration error
      }
    }
  }

  async poll(): Promise<void> {
    if (this.stopped || !this.isEnabled() || this.reading || this.cursors.size === 0) return;
    this.reading = true;
    try {
      for (const [filePath, cursor] of this.cursors.entries()) {
        await this.pollSingleFile(filePath, cursor);
      }
    } finally {
      this.reading = false;
    }
  }

  private async pollSingleFile(filePath: string, cursor: ClaudeCursor): Promise<void> {
    try {
      const stat = await fs.stat(filePath);
      if (stat.size < cursor.offset) {
        cursor.offset = 0;
        cursor.partialLine = '';
      }
      if (stat.size === cursor.offset) return;

      const buf = await readRangeWithRetry(filePath, cursor.offset, stat.size - cursor.offset);
      cursor.offset += buf.length;

      const chunk = cursor.partialLine + buf.toString('utf8');
      const lines = chunk.split('\n');
      cursor.partialLine = lines.pop() ?? '';

      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        this.processLine(cursor, trimmed);
      }
    } catch (err) {
      this.onError?.(err);
    }
  }

  private recordClaudeUsage(cursor: ClaudeCursor, parsed: ClaudeLine, thinking?: string) {
    const msg = parsed.message;
    const usage = msg?.usage;
    if (!usage) return undefined;

    const input = typeof usage.input_tokens === 'number' && usage.input_tokens >= 0 ? usage.input_tokens : 0;
    const cacheRead =
      typeof usage.cache_read_input_tokens === 'number' && usage.cache_read_input_tokens >= 0
        ? usage.cache_read_input_tokens
        : 0;
    const cacheCreation =
      typeof usage.cache_creation_input_tokens === 'number' && usage.cache_creation_input_tokens >= 0
        ? usage.cache_creation_input_tokens
        : 0;
    const ephemeral5m =
      typeof usage.cache_creation?.ephemeral_5m_input_tokens === 'number' &&
      usage.cache_creation.ephemeral_5m_input_tokens >= 0
        ? usage.cache_creation.ephemeral_5m_input_tokens
        : undefined;
    const ephemeral1h =
      typeof usage.cache_creation?.ephemeral_1h_input_tokens === 'number' &&
      usage.cache_creation.ephemeral_1h_input_tokens >= 0
        ? usage.cache_creation.ephemeral_1h_input_tokens
        : 0;
    // Anthropic API: total context window = uncached input + cache_read + cache_creation
    const totalContext = input + cacheRead + cacheCreation;
    const output =
      typeof usage.output_tokens === 'number' && usage.output_tokens >= 0
        ? usage.output_tokens
        : undefined;

    if (msg?.id && this.onUsageTurn) {
      const parsedTs = typeof parsed.timestamp === 'string' ? Date.parse(parsed.timestamp) : NaN;
      const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();
      this.onUsageTurn({
        sessionId: this.subagentRegistry?.resolveRootConvId(cursor.convId) ?? cursor.convId,
        requestId: typeof parsed.requestId === 'string' && parsed.requestId ? parsed.requestId : msg.id,
        messageId: msg.id,
        model: msg.model || 'claude-sonnet',
        ts,
        tokensIn: input,
        tokensOut: output ?? 0,
        cacheWrite5m: ephemeral5m ?? cacheCreation,
        cacheWrite1h: ephemeral1h,
        cacheRead,
      });
    }

    return this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
      provider: 'claude-code',
      isSubagent: cursor.isSubagentFile,
      stepKey: msg?.id || parsed.uuid,
      model: msg?.model,
      inputTokens: input + cacheCreation,
      cacheReadTokens: cacheRead,
      contextTokens: totalContext,
      outputTokens: output,
      thinking,
    });
  }

  private processLine(cursor: ClaudeCursor, rawJson: string): void {
    let parsed: ClaudeLine;
    try {
      parsed = JSON.parse(rawJson) as ClaudeLine;
    } catch {
      return;
    }

    const root = this.getWorkspaceRoot();
    if (this.matchedConvIds.has(cursor.convId) || this.subagentRegistry?.hasAgent(cursor.convId)) {
      cursor.workspaceAffinity = 'match';
    }

    const lineAff = evaluateClaudeLineAffinity(parsed, root);
    if (lineAff === 'match') {
      cursor.workspaceAffinity = 'match';
      this.matchedConvIds.add(cursor.convId);
    } else if (lineAff === 'other' && cursor.workspaceAffinity === 'unknown') {
      cursor.workspaceAffinity = 'other';
    }

    if (cursor.workspaceAffinity !== 'match') return;

    // Complete pending Bash commands from user tool_result blocks
    if (parsed.type === 'user' && Array.isArray(parsed.message?.content)) {
      for (const block of parsed.message.content) {
        if (block?.type === 'tool_result' && block.tool_use_id) {
          const cmdId = cursor.commandByToolUseId.get(block.tool_use_id);
          if (cmdId) {
            cursor.commandByToolUseId.delete(block.tool_use_id);
            const text = extractToolResultText(block.content);
            this.commandStore?.completeCommand(cmdId, text, block.is_error ? 1 : 0);
          }
        }
      }
      return;
    }

    if (parsed.type !== 'assistant' || !parsed.message) return;

    const blocks = Array.isArray(parsed.message.content) ? parsed.message.content : [];
    let thinkingText: string | undefined;
    for (const b of blocks) {
      if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        thinkingText = b.thinking;
      }
    }

    let agent = parsed.message.usage
      ? this.recordClaudeUsage(cursor, parsed, thinkingText)
      : thinkingText
        ? this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
            provider: 'claude-code',
            isSubagent: cursor.isSubagentFile,
            model: parsed.message.model,
            thinking: thinkingText,
          })
        : undefined;

    for (const block of blocks) {
      if (block?.type !== 'tool_use' || !block.name) continue;
      if (block.id) {
        if (cursor.seenToolUseIds.has(block.id)) continue;
        cursor.seenToolUseIds.add(block.id);
        if (cursor.seenToolUseIds.size > 2000) {
          const oldest = cursor.seenToolUseIds.values().next().value;
          if (oldest !== undefined) cursor.seenToolUseIds.delete(oldest);
        }
      }

      if (!agent) {
        agent = this.subagentRegistry?.touchAgent(
          cursor.convId,
          parsed.message.model,
          'claude-code',
          cursor.isSubagentFile
        );
      }

      const args =
        block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? (block.input as Record<string, unknown>)
          : {};
      const lowerName = block.name.toLowerCase();

      if (lowerName === 'task' || lowerName === 'agent') {
        const role =
          unwrapArgString(args.description) ??
          unwrapArgString(args.subagent_type) ??
          'Claude Subagent';
        const typeName = unwrapArgString(args.subagent_type) ?? 'subagent';
        const modelArg = unwrapArgString(args.model);
        this.subagentRegistry?.registerPendingInvoke(
          cursor.convId,
          role,
          typeName,
          modelArg,
          'claude-code'
        );
        continue;
      }

      if (lowerName === 'bash' && this.commandStore && agent) {
        const commandLine = unwrapArgString(args.command) ?? '';
        const toolSummary = unwrapArgString(args.description) ?? 'Bash command';
        const entry = this.commandStore.startCommand({
          agent,
          commandLine,
          toolSummary,
        });
        if (block.id) {
          cursor.commandByToolUseId.set(block.id, entry.id);
        }
        this.subagentRegistry?.recordTimelineEvent({
          timestamp: Date.now(),
          agentId: agent.id,
          agentRole: agent.role,
          agentColor: agent.color,
          provider: 'claude-code',
          kind: 'tool',
          title: `Bash: ${toolSummary}`,
          ...(commandLine ? { detail: commandLine } : {}),
        });

        if (root && commandLine) {
          const readPaths = extractWorkspacePathsFromCommand(commandLine, root);
          for (const relPath of readPaths) {
            this.subagentRegistry?.recordFileTouch(
              cursor.convId,
              relPath,
              'Read',
              'reading',
              'claude-code',
              cursor.isSubagentFile
            );
            this.onEvent({
              kind: 'tool_end',
              toolName: 'Bash',
              filePath: path.resolve(root, relPath),
              relPath,
              action: 'reading',
              timestamp: Date.now(),
              source: 'transcript',
              agentId: agent.id,
              agentRole: agent.role,
              ...(agent.model ? { agentModel: agent.model } : {}),
              agentColor: agent.color,
              provider: 'claude-code',
            });
          }
        }
        continue;
      }

      if (!root) continue;
      const ev = mapToolCallToEvent('tool_end', block.name, block.input, root, 'transcript');
      if (ev) {
        ev.provider = 'claude-code';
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
          this.subagentRegistry?.recordFileTouch(
            cursor.convId,
            ev.relPath,
            verb,
            ev.action,
            'claude-code',
            cursor.isSubagentFile
          );
        }
        this.onEvent(ev);
      }
    }
  }

  setActiveFileForTest(filePath: string, initialOffset = 0): void {
    this.cursors.clear();
    this.matchedConvIds.clear();
    const baseId = path.basename(filePath, '.jsonl');
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: '',
      convId: `claude:${baseId}`,
      isSubagentFile: false,
      workspaceAffinity: 'unknown',
      seenToolUseIds: new Set<string>(),
      commandByToolUseId: new Map<string, string>(),
    });
  }
}

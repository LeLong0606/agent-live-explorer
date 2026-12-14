import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { JsonValue } from 'orca/worker';
import type { CodexDiagnostics, FileActivityState, NormalizedToolEvent } from '../../shared/types.ts';
import type { CommandStore } from '../command-store.ts';
import { canonicalizePath, clearCanonicalPathCache, toWorkspaceRelative } from '../path-utils.ts';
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
  extractWorkspaceFileActions,
  mapToolCallToEvent,
  unwrapArgString,
} from './orca-hook-adapter.ts';

type CodexTokenUsage = {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
};

type CodexLine = {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    id?: string;
    forked_from_id?: string;
    source?: unknown;
    cwd?: string;
    model?: string;
    name?: string;
    call_id?: string;
    arguments?: string | Record<string, unknown>;
    input?: string | Record<string, unknown>;
    output?: string;
    text?: string;
    info?: {
      last_token_usage?: CodexTokenUsage;
      total_token_usage?: CodexTokenUsage;
    };
  };
};

type CodexCursor = {
  offset: number;
  partialLine: string;
  isZst: boolean;
  lastFileSize: number;
  decompressedOffset: number;
  convId: string;
  sessionUuid?: string;
  model?: string;
  cwd?: string;
  workspaceAffinity: WorkspaceAffinity;
  seenCallIds: Set<string>;
  commandByCallId: Map<string, string>;
};

export type ResolveCodexSessionDirsOptions = {
  customPath?: string;
  codexHomeEnv?: string;
  homeDir?: string;
  appDataDir?: string;
  xdgConfigHome?: string;
  platform?: NodeJS.Platform;
};

function expandHomeDir(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function toSessionsDirCandidate(raw: string, homeDir: string): string {
  const expanded = path.resolve(expandHomeDir(raw, homeDir));
  return path.basename(expanded).toLowerCase() === 'sessions'
    ? expanded
    : path.join(expanded, 'sessions');
}

/**
 * Resolves all candidate Codex CLI `sessions` directories across:
 * 1. Custom user path (Settings)
 * 2. `$CODEX_HOME`
 * 3. Default `~/.codex/sessions`
 * 4. Orca multi-account directories (`codex-accounts/<uuid>/home/sessions`)
 * Results are deduplicated canonically (case-insensitive on Windows).
 */
export async function resolveCodexSessionDirs(
  options: ResolveCodexSessionDirsOptions = {}
): Promise<string[]> {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const codexHomeEnv = options.codexHomeEnv ?? process.env.CODEX_HOME;
  const candidates: string[] = [];

  if (options.customPath && options.customPath.trim()) {
    candidates.push(toSessionsDirCandidate(options.customPath, homeDir));
  }
  if (codexHomeEnv && codexHomeEnv.trim()) {
    candidates.push(toSessionsDirCandidate(codexHomeEnv, homeDir));
  }
  candidates.push(path.join(homeDir, '.codex', 'sessions'));

  let orcaAccountsDir: string;
  if (platform === 'win32') {
    const appData = options.appDataDir ?? process.env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming');
    orcaAccountsDir = path.join(appData, 'orca', 'codex-accounts');
  } else if (platform === 'darwin') {
    orcaAccountsDir = path.join(homeDir, 'Library', 'Application Support', 'orca', 'codex-accounts');
  } else {
    const xdgConfig = options.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config');
    orcaAccountsDir = path.join(xdgConfig, 'orca', 'codex-accounts');
  }

  try {
    const entries = await fs.readdir(orcaAccountsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      candidates.push(path.join(orcaAccountsDir, entry.name, 'home', 'sessions'));
    }
  } catch {
    // No Orca codex-accounts directory
  }

  const deduped = new Map<string, string>();
  for (const candidate of candidates) {
    let canon: string;
    try {
      canon = canonicalizePath(candidate);
    } catch {
      canon = path.resolve(candidate);
    }
    const key = platform === 'win32' ? canon.toLowerCase() : canon;
    if (!deduped.has(key)) {
      deduped.set(key, path.resolve(candidate));
    }
  }
  return Array.from(deduped.values());
}

export type ApplyPatchFileAction = {
  filePath: string;
  action: Exclude<FileActivityState, 'idle' | 'reading' | 'recently_modified'>;
};

/**
 * Pure parser for Codex CLI `apply_patch` payloads:
 *   *** Add File: path/to/new.ts
 *   *** Update File: path/to/existing.ts
 *   *** Delete File: path/to/old.ts
 *   *** Move to: path/to/renamed.ts
 */
export function parseApplyPatchActions(patchText: string): ApplyPatchFileAction[] {
  if (!patchText) return [];
  const results: ApplyPatchFileAction[] = [];
  const lines = patchText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const addMatch = line.match(/^\*\*\*\s+Add File:\s*(.+)$/i);
    if (addMatch?.[1]) {
      results.push({ filePath: addMatch[1].trim(), action: 'creating' });
      continue;
    }
    const updateMatch = line.match(/^\*\*\*\s+Update File:\s*(.+)$/i);
    if (updateMatch?.[1]) {
      results.push({ filePath: updateMatch[1].trim(), action: 'writing' });
      continue;
    }
    const deleteMatch = line.match(/^\*\*\*\s+Delete File:\s*(.+)$/i);
    if (deleteMatch?.[1]) {
      results.push({ filePath: deleteMatch[1].trim(), action: 'deleting' });
      continue;
    }
    const moveMatch = line.match(/^\*\*\*\s+Move to:\s*(.+)$/i);
    if (moveMatch?.[1]) {
      results.push({ filePath: moveMatch[1].trim(), action: 'creating' });
    }
  }

  return results;
}

function getRecentDateFolders(nowMs: number): string[] {
  const keys = new Set<string>();
  for (const deltaDays of [0, -1]) {
    const d = new Date(nowMs + deltaDays * 86_400_000);
    const utcFolder = path.join(
      String(d.getUTCFullYear()),
      String(d.getUTCMonth() + 1).padStart(2, '0'),
      String(d.getUTCDate()).padStart(2, '0')
    );
    const localFolder = path.join(
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0')
    );
    keys.add(utcFolder);
    keys.add(localFolder);
  }
  return Array.from(keys);
}

function parseCallArguments(raw: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Fall through to raw input wrapper
      }
    }
    return { raw };
  }
  return {};
}

function extractCommandString(args: Record<string, unknown>): string {
  const direct =
    unwrapArgString(args.command) ??
    unwrapArgString(args.cmd) ??
    unwrapArgString(args.script);
  if (direct) return direct;
  if (Array.isArray(args.command)) {
    return args.command.map((v) => String(v)).join(' ');
  }
  if (Array.isArray(args.cmd)) {
    return args.cmd.map((v) => String(v)).join(' ');
  }
  return '';
}

function extractExitCodeFromOutput(output: string): number | undefined {
  const m = output.match(/Exit code:\s*(-?\d+)/i) ?? output.match(/exit_code["']?\s*[:=]\s*(-?\d+)/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** Max bytes consumed per file per poll tick so bursts cannot stall the event loop. */
const MAX_POLL_CHUNK_BYTES = 256 * 1024;
const MAX_ZST_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ZST_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

async function decompressZstFile(filePath: string): Promise<Buffer | null> {
  const zstdFn = (zlib as unknown as { zstdDecompressSync?: (buf: Buffer, opts?: { maxOutputLength?: number }) => Buffer }).zstdDecompressSync;
  if (typeof zstdFn !== 'function') return null;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size === 0 || stat.size > MAX_ZST_COMPRESSED_BYTES) return null;
    const raw = await fs.readFile(filePath);
    return zstdFn(raw, { maxOutputLength: MAX_ZST_DECOMPRESSED_BYTES });
  } catch {
    // Ignore transient partial-frame writes on active .jsonl.zst files
    return null;
  }
}

async function readFirstHeadLine(filePath: string, totalSize: number): Promise<string> {
  if (totalSize <= 0) return '';
  const maxRead = Math.min(totalSize, MAX_POLL_CHUNK_BYTES);
  let targetBytes = Math.min(maxRead, TAIL_HYDRATE_BYTES);

  while (true) {
    const buf = await readRangeWithRetry(filePath, 0, targetBytes);
    const nlIdx = buf.indexOf(0x0a);
    if (nlIdx >= 0) {
      return buf.subarray(0, nlIdx).toString('utf8').trim();
    }
    if (targetBytes >= maxRead) {
      return buf.toString('utf8').trim();
    }
    targetBytes = Math.min(maxRead, targetBytes + TAIL_HYDRATE_BYTES);
  }
}

function verbForAction(action: FileActivityState): string {
  return action === 'reading'
    ? 'Read'
    : action === 'creating'
      ? 'Created'
      : action === 'deleting'
        ? 'Deleted'
        : 'Modified';
}

export type CodexTailerOptions = {
  sessionsDir?: string;
  getCustomCodexPath?: () => string | undefined;
  pollIntervalMs?: number;
  rescanIntervalMs?: number;
  isEnabled?: () => boolean;
  getWorkspaceRoot: () => string | null;
  subagentRegistry?: SubagentRegistry;
  commandStore?: CommandStore;
  onEvent: (ev: NormalizedToolEvent) => void;
  onError?: (err: unknown) => void;
};

export class CodexTailer {
  private readonly sessionsDir?: string;
  private readonly getCustomCodexPath?: () => string | undefined;
  private readonly pollIntervalMs: number;
  private readonly rescanIntervalMs: number;
  private readonly isEnabled: () => boolean;
  private readonly getWorkspaceRoot: () => string | null;
  private readonly subagentRegistry?: SubagentRegistry;
  private readonly commandStore?: CommandStore;
  private readonly onEvent: (ev: NormalizedToolEvent) => void;
  private readonly onError?: (err: unknown) => void;

  private readonly cursors = new Map<string, CodexCursor>();
  private readonly matchedConvIds = new Set<string>();
  private lastDiagnostics: CodexDiagnostics = { dirsScanned: 0, activeFiles: 0, matchedFiles: 0 };
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private reading = false;
  private stopped = false;

  constructor(options: CodexTailerOptions) {
    this.sessionsDir = options.sessionsDir;
    this.getCustomCodexPath = options.getCustomCodexPath;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 2500;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.subagentRegistry = options.subagentRegistry;
    this.commandStore = options.commandStore;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
  }

  getDiagnostics(): CodexDiagnostics {
    return {
      dirsScanned: this.lastDiagnostics.dirsScanned,
      activeFiles: this.lastDiagnostics.activeFiles,
      matchedFiles: this.matchedConvIds.size,
    };
  }

  async clearAndRehydrate(workspaceRoot: string | null): Promise<void> {
    this.cursors.clear();
    this.matchedConvIds.clear();
    this.lastDiagnostics = { dirsScanned: 0, activeFiles: 0, matchedFiles: 0 };
    if (workspaceRoot) {
      await this.hydrateForWorkspace(workspaceRoot);
    } else {
      await this.discoverActiveTranscripts(true);
    }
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

    const rootDirs = this.sessionsDir
      ? [this.sessionsDir]
      : await resolveCodexSessionDirs({ customPath: this.getCustomCodexPath?.() });

    const now = Date.now();
    const cutoff = now - ACTIVE_TRANSCRIPT_WINDOW_MS;
    const activeSet = new Set<string>();
    const dateFolders = getRecentDateFolders(now);
    let dirsScanned = 0;

    for (const rootDir of rootDirs) {
      try {
        await fs.access(rootDir);
        dirsScanned += 1;
      } catch {
        continue;
      }

      for (const relDay of dateFolders) {
        const dayDir = path.join(rootDir, relDay);
        let entries;
        try {
          entries = await fs.readdir(dayDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const entry of entries) {
          if (!entry.isFile() && !entry.isSymbolicLink()) continue;
          const isZst = entry.name.endsWith('.jsonl.zst');
          const isJsonl = !isZst && entry.name.endsWith('.jsonl');
          if (!isZst && !isJsonl) continue;

          const filePath = path.join(dayDir, entry.name);
          try {
            const stat = await fs.stat(filePath);
            if (stat.mtimeMs < cutoff) continue;
            activeSet.add(filePath);
            if (!this.cursors.has(filePath)) {
              const baseId = isZst
                ? entry.name.slice(0, -'.jsonl.zst'.length)
                : entry.name.slice(0, -'.jsonl'.length);
              const convId = `codex:${baseId}`;
              const preMatched = this.matchedConvIds.has(convId);
              let decompressedOffset = 0;
              if (isZst && seekToEnd) {
                const decomp = await decompressZstFile(filePath);
                if (decomp) decompressedOffset = decomp.length;
              }
              this.cursors.set(filePath, {
                offset: !isZst && seekToEnd ? stat.size : 0,
                partialLine: '',
                isZst,
                lastFileSize: seekToEnd ? stat.size : 0,
                decompressedOffset,
                convId,
                workspaceAffinity: preMatched ? 'match' : 'unknown',
                seenCallIds: new Set<string>(),
                commandByCallId: new Map<string, string>(),
              });
            }
          } catch {
            // Ignore transient stat errors
          }
        }
      }
    }

    for (const existing of Array.from(this.cursors.keys())) {
      if (!activeSet.has(existing)) {
        this.cursors.delete(existing);
      }
    }

    this.lastDiagnostics = {
      dirsScanned,
      activeFiles: activeSet.size,
      matchedFiles: this.matchedConvIds.size,
    };
  }

  async hydrateForWorkspace(workspaceRoot: string | null): Promise<void> {
    clearCanonicalPathCache();
    this.matchedConvIds.clear();
    for (const cursor of this.cursors.values()) {
      cursor.workspaceAffinity = 'unknown';
      cursor.commandByCallId.clear();
    }
    if (!workspaceRoot || !this.isEnabled()) return;

    await this.discoverActiveTranscripts(true);

    for (const [filePath, cursor] of this.cursors.entries()) {
      try {
        const stat = await fs.stat(filePath);
        if (stat.size === 0) continue;

        let headLine = '';
        let tailLines: string[] = [];

        if (cursor.isZst) {
          const decomp = await decompressZstFile(filePath);
          if (!decomp || decomp.length === 0) continue;
          cursor.decompressedOffset = decomp.length;
          cursor.lastFileSize = stat.size;
          const nlIdx = decomp.indexOf(0x0a);
          headLine = (nlIdx >= 0 ? decomp.subarray(0, nlIdx) : decomp).toString('utf8').trim();
          const tailStart = Math.max(0, decomp.length - TAIL_HYDRATE_BYTES);
          tailLines = decomp.subarray(tailStart).toString('utf8').split('\n');
          if (tailStart > 0 && tailLines.length > 0) tailLines.shift();
        } else {
          // Read complete line 1 (up to 256KB) for session_meta.cwd and tail (64KB) for latest model/tokens
          headLine = await readFirstHeadLine(filePath, stat.size);
          const readLen = Math.min(stat.size, TAIL_HYDRATE_BYTES);
          const startOffset = stat.size - readLen;
          const tailBuf = await readRangeWithRetry(filePath, startOffset, readLen);
          tailLines = tailBuf.toString('utf8').split('\n');
          if (startOffset > 0 && tailLines.length > 0) tailLines.shift();
        }

        let affinity: WorkspaceAffinity = 'unknown';
        if (headLine) {
          try {
            const p = JSON.parse(headLine) as CodexLine;
            if (p.type === 'session_meta' && p.payload?.cwd) {
              this.bindCodexParent(cursor, p.payload);
              cursor.cwd = p.payload.cwd;
              affinity = isPathInsideWorkspace(p.payload.cwd, workspaceRoot)
                ? 'match'
                : isSharedSystemPath(p.payload.cwd)
                  ? 'unknown'
                  : 'other';
            }
          } catch {
            // Incomplete or invalid head line
          }
        }

        let latestTokenLine: CodexLine | null = null;
        for (const raw of tailLines) {
          const t = raw.trim();
          if (!t) continue;
          let p: CodexLine;
          try {
            p = JSON.parse(t) as CodexLine;
          } catch {
            continue;
          }
          if (p.type === 'turn_context') {
            if (p.payload?.model) cursor.model = p.payload.model;
            if (p.payload?.cwd) {
              cursor.cwd = p.payload.cwd;
              if (isPathInsideWorkspace(p.payload.cwd, workspaceRoot)) affinity = 'match';
              else if (affinity === 'unknown' && !isSharedSystemPath(p.payload.cwd)) {
                affinity = 'other';
              }
            }
          }
          if (p.type === 'event_msg' && p.payload?.type === 'token_count' && p.payload.info?.last_token_usage) {
            latestTokenLine = p;
          }
        }

        cursor.workspaceAffinity = affinity;
        if (affinity === 'match') {
          this.matchedConvIds.add(cursor.convId);
          if (latestTokenLine) {
            this.recordCodexUsage(cursor, latestTokenLine);
          }
        }
      } catch {
        // Ignore hydration errors
      }
    }
    this.lastDiagnostics.matchedFiles = this.matchedConvIds.size;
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

  private async pollSingleFile(filePath: string, cursor: CodexCursor): Promise<void> {
    try {
      const stat = await fs.stat(filePath);

      if (cursor.isZst) {
        if (stat.size < cursor.lastFileSize) {
          cursor.decompressedOffset = 0;
          cursor.partialLine = '';
        }
        if (stat.size === cursor.lastFileSize) return;

        const decomp = await decompressZstFile(filePath);
        if (!decomp) return;
        if (decomp.length < cursor.decompressedOffset) {
          cursor.decompressedOffset = 0;
          cursor.partialLine = '';
        }
        if (decomp.length === cursor.decompressedOffset) {
          cursor.lastFileSize = stat.size;
          return;
        }

        const remaining = decomp.length - cursor.decompressedOffset;
        let slice = decomp.subarray(
          cursor.decompressedOffset,
          cursor.decompressedOffset + Math.min(remaining, MAX_POLL_CHUNK_BYTES)
        );
        if (remaining > MAX_POLL_CHUNK_BYTES) {
          const lastNl = slice.lastIndexOf(0x0a);
          if (lastNl >= 0) slice = slice.subarray(0, lastNl + 1);
        }
        cursor.decompressedOffset += slice.length;
        if (cursor.decompressedOffset >= decomp.length) {
          cursor.lastFileSize = stat.size;
        }
        this.consumeUtf8Chunk(cursor, slice);
        return;
      }

      if (stat.size < cursor.offset) {
        cursor.offset = 0;
        cursor.partialLine = '';
      }
      if (stat.size === cursor.offset) return;

      const remaining = stat.size - cursor.offset;
      let buf = await readRangeWithRetry(filePath, cursor.offset, Math.min(remaining, MAX_POLL_CHUNK_BYTES));
      if (remaining > MAX_POLL_CHUNK_BYTES) {
        // Cut at the last full line so multi-byte characters are never split across ticks
        const lastNl = buf.lastIndexOf(0x0a);
        if (lastNl >= 0) buf = buf.subarray(0, lastNl + 1);
      }
      cursor.offset += buf.length;
      this.consumeUtf8Chunk(cursor, buf);
    } catch (err) {
      this.onError?.(err);
    }
  }

  private consumeUtf8Chunk(cursor: CodexCursor, buf: Buffer): void {
    const chunk = cursor.partialLine + buf.toString('utf8');
    const lines = chunk.split('\n');
    cursor.partialLine = lines.pop() ?? '';

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      this.processLine(cursor, trimmed);
    }
  }

  /**
   * Codex subagent sessions reference their parent thread id in session_meta.
   * Map that uuid to the parent's convId (rollout-<ts>-<uuid>) when it is known.
   */
  private bindCodexParent(cursor: CodexCursor, payload: CodexLine['payload']): void {
    if (!payload) return;
    if (typeof payload.id === 'string' && payload.id) cursor.sessionUuid = payload.id;
    const src = payload.source as
      | { subagent?: { thread_spawn?: { parent_thread_id?: string } } }
      | undefined;
    const parentUuid =
      src?.subagent?.thread_spawn?.parent_thread_id ??
      (typeof payload.forked_from_id === 'string' ? payload.forked_from_id : undefined);
    if (!parentUuid) return;
    for (const other of this.cursors.values()) {
      if (
        other !== cursor &&
        (other.sessionUuid === parentUuid || other.convId.endsWith(`-${parentUuid}`))
      ) {
        this.subagentRegistry?.registerParent(cursor.convId, other.convId);
        return;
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

  private recordCodexUsage(cursor: CodexCursor, parsed: CodexLine): void {
    const usage = parsed.payload?.info?.last_token_usage;
    if (!usage) return;

    const inputTotal =
      typeof usage.input_tokens === 'number' && usage.input_tokens >= 0 ? usage.input_tokens : 0;
    const cached =
      typeof usage.cached_input_tokens === 'number' && usage.cached_input_tokens >= 0
        ? Math.min(usage.cached_input_tokens, inputTotal)
        : 0;
    const output =
      typeof usage.output_tokens === 'number' && usage.output_tokens >= 0
        ? usage.output_tokens
        : undefined;

    // OpenAI / Codex API: cached_input_tokens is a SUBSET of input_tokens (do NOT add them together)
    this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
      provider: 'codex',
      stepKey: parsed.timestamp ? `tok:${parsed.timestamp}` : undefined,
      model: cursor.model,
      inputTokens: Math.max(0, inputTotal - cached),
      cacheReadTokens: cached,
      contextTokens: inputTotal,
      outputTokens: output,
    });
  }

  private processLine(cursor: CodexCursor, rawJson: string): void {
    let parsed: CodexLine;
    try {
      parsed = JSON.parse(rawJson) as CodexLine;
    } catch {
      return;
    }

    const root = this.getWorkspaceRoot();
    if (parsed.type === 'session_meta') {
      this.bindCodexParent(cursor, parsed.payload);
      if (parsed.payload?.cwd) {
        cursor.cwd = parsed.payload.cwd;
        if (root) {
          if (isPathInsideWorkspace(parsed.payload.cwd, root)) {
            cursor.workspaceAffinity = 'match';
            this.matchedConvIds.add(cursor.convId);
          } else if (!isSharedSystemPath(parsed.payload.cwd)) {
            cursor.workspaceAffinity = 'other';
          }
        }
      }
      return;
    }

    if (parsed.type === 'turn_context') {
      if (parsed.payload?.model) cursor.model = parsed.payload.model;
      if (parsed.payload?.cwd) {
        cursor.cwd = parsed.payload.cwd;
        if (root) {
          if (isPathInsideWorkspace(parsed.payload.cwd, root)) {
            cursor.workspaceAffinity = 'match';
            this.matchedConvIds.add(cursor.convId);
          } else if (cursor.workspaceAffinity === 'unknown' && !isSharedSystemPath(parsed.payload.cwd)) {
            cursor.workspaceAffinity = 'other';
          }
        }
      }
      return;
    }

    if (this.matchedConvIds.has(cursor.convId) || this.subagentRegistry?.hasAgent(cursor.convId)) {
      cursor.workspaceAffinity = 'match';
    }

    // Per-call workdir (Codex shell/exec_command): rescue sessions whose session cwd is elsewhere
    // (e.g. user home) and isolate commands that run in a sibling worktree.
    let callWorkdir: string | undefined;
    let skipCall = false;
    if (
      root &&
      parsed.type === 'response_item' &&
      parsed.payload &&
      (parsed.payload.type === 'function_call' || parsed.payload.type === 'custom_tool_call') &&
      parsed.payload.name
    ) {
      const callArgs = parseCallArguments(parsed.payload.arguments ?? parsed.payload.input);
      const rawWorkdir = unwrapArgString(callArgs.workdir) ?? unwrapArgString(callArgs.cwd);
      if (rawWorkdir) {
        const base = cursor.cwd && isPathInsideWorkspace(cursor.cwd, root) ? cursor.cwd : root;
        callWorkdir = /^[A-Za-z]:[\\\\/]/.test(rawWorkdir) || path.isAbsolute(rawWorkdir)
          ? rawWorkdir
          : /^[A-Za-z]:/.test(base)
            ? path.win32.resolve(base, rawWorkdir)
            : path.resolve(base, rawWorkdir);
        if (isPathInsideWorkspace(callWorkdir, root)) {
          if (cursor.workspaceAffinity !== 'match') {
            cursor.workspaceAffinity = 'match';
            this.matchedConvIds.add(cursor.convId);
          }
        } else {
          skipCall = true;
        }
      }
    }
    if (skipCall) return;
    if (cursor.workspaceAffinity === 'other') return;
    if (cursor.workspaceAffinity === 'unknown' && this.hasAnyMatchedCursor()) return;

    if (parsed.type === 'event_msg' && parsed.payload) {
      if (parsed.payload.type === 'token_count') {
        this.recordCodexUsage(cursor, parsed);
      } else if (parsed.payload.type === 'agent_reasoning' && typeof parsed.payload.text === 'string') {
        this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
          provider: 'codex',
          model: cursor.model,
          thinking: parsed.payload.text,
        });
      }
      return;
    }

    if (parsed.type !== 'response_item' || !parsed.payload) return;
    const payload = parsed.payload;

    if (
      (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') &&
      payload.call_id
    ) {
      const cmdId = cursor.commandByCallId.get(payload.call_id);
      if (cmdId) {
        cursor.commandByCallId.delete(payload.call_id);
        const output = typeof payload.output === 'string' ? payload.output : '';
        this.commandStore?.completeCommand(cmdId, output, extractExitCodeFromOutput(output));
      }
      return;
    }

    if (payload.type !== 'function_call' && payload.type !== 'custom_tool_call') return;
    if (!payload.name) return;

    if (payload.call_id) {
      if (cursor.seenCallIds.has(payload.call_id)) return;
      cursor.seenCallIds.add(payload.call_id);
      if (cursor.seenCallIds.size > 2000) {
        const oldest = cursor.seenCallIds.values().next().value;
        if (oldest !== undefined) cursor.seenCallIds.delete(oldest);
      }
    }

    const agent = this.subagentRegistry?.touchAgent(cursor.convId, cursor.model, 'codex');
    const lowerName = payload.name.toLowerCase();
    // Effective directory: per-call workdir -> session cwd -> workspace root (each must be inside the workspace)
    const effectiveCwd =
      root && callWorkdir && isPathInsideWorkspace(callWorkdir, root)
        ? callWorkdir
        : root && cursor.cwd && isPathInsideWorkspace(cursor.cwd, root)
          ? cursor.cwd
          : (root ?? '');
    const rawArgs = payload.arguments ?? payload.input;
    const args = parseCallArguments(rawArgs);

    if (lowerName === 'apply_patch') {
      if (!root) return;
      const patchText =
        typeof rawArgs === 'string'
          ? (unwrapArgString(args.patch) ?? unwrapArgString(args.input) ?? rawArgs)
          : (unwrapArgString(args.patch) ?? unwrapArgString(args.input) ?? '');
      const actions = parseApplyPatchActions(patchText);
      const baseCwd = effectiveCwd || root;

      for (const item of actions) {
        const isWinBase = /^[A-Za-z]:[\\/]/.test(baseCwd);
        const absPath =
          isWinBase
            ? path.win32.isAbsolute(item.filePath)
              ? item.filePath
              : path.win32.resolve(baseCwd, item.filePath)
            : path.isAbsolute(item.filePath)
              ? item.filePath
              : path.resolve(baseCwd, item.filePath);
        const relPath = toWorkspaceRelative(absPath, root);
        if (!relPath) continue;

        cursor.workspaceAffinity = 'match';
        this.matchedConvIds.add(cursor.convId);

        const verb =
          item.action === 'creating'
            ? 'Created'
            : item.action === 'deleting'
              ? 'Deleted'
              : 'Modified';
        this.subagentRegistry?.recordFileTouch(cursor.convId, relPath, verb, item.action, 'codex');
        this.onEvent({
          kind: 'tool_end',
          toolName: 'apply_patch',
          filePath: absPath,
          relPath,
          action: item.action,
          timestamp: Date.now(),
          source: 'transcript',
          ...(agent
            ? {
                agentId: agent.id,
                agentRole: agent.role,
                ...(agent.model ? { agentModel: agent.model } : {}),
                agentColor: agent.color,
              }
            : {}),
          provider: 'codex',
        });
      }
      return;
    }

    if (
      (lowerName === 'shell' ||
        lowerName === 'shell_command' ||
        lowerName === 'exec_command' ||
        lowerName === 'container.exec') &&
      this.commandStore &&
      agent
    ) {
      const commandLine = extractCommandString(args);
      const toolSummary = commandLine ? commandLine.slice(0, 48) : 'Codex shell command';
      const entry = this.commandStore.startCommand({
        agent,
        commandLine,
        toolSummary,
      });
      if (payload.call_id) {
        cursor.commandByCallId.set(payload.call_id, entry.id);
      }
      this.subagentRegistry?.recordTimelineEvent({
        timestamp: Date.now(),
        agentId: agent.id,
        agentRole: agent.role,
        agentColor: agent.color,
        provider: 'codex',
        kind: 'tool',
        title: `Shell: ${toolSummary}`,
        ...(commandLine ? { detail: commandLine } : {}),
      });

      if (root && commandLine) {
        const fileActions = extractWorkspaceFileActions(commandLine, root, { workdir: effectiveCwd });
        for (const { relPath, action: fileAction } of fileActions) {
          this.subagentRegistry?.recordFileTouch(
            cursor.convId,
            relPath,
            verbForAction(fileAction),
            fileAction,
            'codex'
          );
          this.onEvent({
            kind: 'tool_end',
            toolName: payload.name,
            filePath: path.resolve(root, relPath),
            relPath,
            action: fileAction,
            timestamp: Date.now(),
            source: 'transcript',
            agentId: agent.id,
            agentRole: agent.role,
            ...(agent.model ? { agentModel: agent.model } : {}),
            agentColor: agent.color,
            provider: 'codex',
          });
        }
      }
      return;
    }

    if (!root) return;
    const ev = mapToolCallToEvent(
      'tool_end',
      payload.name,
      args as unknown as JsonValue,
      root,
      'transcript'
    );
    if (ev) {
      ev.provider = 'codex';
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
        this.subagentRegistry?.recordFileTouch(cursor.convId, ev.relPath, verb, ev.action, 'codex');
      }
      this.onEvent(ev);
    }
  }

  setActiveFileForTest(filePath: string, initialOffset = 0): void {
    this.cursors.clear();
    this.matchedConvIds.clear();
    const isZst = filePath.endsWith('.jsonl.zst');
    const baseId = isZst
      ? path.basename(filePath, '.jsonl.zst')
      : path.basename(filePath, '.jsonl');
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: '',
      isZst,
      lastFileSize: 0,
      decompressedOffset: initialOffset,
      convId: `codex:${baseId}`,
      workspaceAffinity: 'unknown',
      seenCallIds: new Set<string>(),
      commandByCallId: new Map<string, string>(),
    });
  }
}

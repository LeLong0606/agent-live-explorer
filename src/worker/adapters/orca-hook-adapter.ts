import fs from 'node:fs';
import path from 'node:path';
import type { JsonValue, OrcaWorkerApi } from 'orca/worker';
import type { AgentProvider, NormalizedToolEvent } from '../../shared/types.ts';
import { detectLanguage } from '../../shared/languages.ts';
import { toWorkspaceRelative } from '../path-utils.ts';

const READ_TOOLS = new Set([
  'read_file',
  'read',
  'read_many_files',
  'view_file',
  'grep_search',
  'grep_files',
  'find_by_name',
  'list_dir',
  'glob',
  'grep',
]);

export function detectProviderFromAgentName(agentName?: string): AgentProvider | undefined {
  if (!agentName) return undefined;
  const lower = agentName.toLowerCase();
  if (lower.includes('claude')) return 'claude-code';
  if (lower.includes('codex') || lower.includes('openai')) return 'codex';
  if (lower.includes('antigravity') || lower.includes('gemini')) return 'antigravity';
  return undefined;
}

const WRITE_TOOLS = new Set(['edit_file', 'edit', 'multi_edit']);
const CREATE_TOOLS = new Set(['write_file', 'write', 'create_file']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'unlink']);

export function unwrapArgString(val: unknown): string | undefined {
  if (typeof val !== 'string' || val.length === 0) return undefined;
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === 'string' && parsed.length > 0) return parsed;
    } catch {
      // Not a JSON-encoded string, return raw value
    }
  }
  return val;
}

function extractStringField(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = unwrapArgString(obj[key]);
    if (val) return val;
  }
  return undefined;
}

export function mapToolCallToEvent(
  kind: 'tool_start' | 'tool_end',
  toolName: string,
  input: JsonValue | undefined,
  workspaceRoot: string,
  source: 'orca-hook' | 'transcript'
): NormalizedToolEvent | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const args = input as Record<string, unknown>;
  const rawPath = extractStringField(args, [
    'Path',
    'path',
    'file_path',
    'filePath',
    'notebook_path',
    'NotebookPath',
    'SearchPath',
    'Directory',
    'target_file',
  ]);
  if (!rawPath) return null;

  const relPath = toWorkspaceRelative(rawPath, workspaceRoot);
  if (!relPath) return null;

  const lower = toolName.toLowerCase();
  let action: NormalizedToolEvent['action'] | null = null;
  if (READ_TOOLS.has(lower)) action = 'reading';
  else if (WRITE_TOOLS.has(lower)) action = 'writing';
  else if (CREATE_TOOLS.has(lower)) action = 'creating';
  else if (DELETE_TOOLS.has(lower)) action = 'deleting';
  if (!action) return null;

  return {
    kind,
    toolName,
    filePath: rawPath,
    relPath,
    action,
    timestamp: Date.now(),
    source,
    previewTarget: extractStringField(args, ['Target', 'old_string']),
    previewReplacement: extractStringField(args, ['Replacement', 'new_string']),
    previewContent: extractStringField(args, ['Content', 'content']),
  };
}

export type WorkspaceFileAction = {
  relPath: string;
  action: 'reading' | 'writing' | 'creating' | 'deleting';
};

export type ExtractFileActionsOptions = {
  /** Directory relative paths are resolved against (Codex `workdir`). Defaults to the workspace root. */
  workdir?: string;
  maxPaths?: number;
};

const MAX_COMMAND_CHARS = 4096;
const MAX_TOKEN_CHARS = 260;
const MAX_STAT_CALLS = 16;
const MAX_UNWRAP_DEPTH = 2;

type ShellToken = { text: string; redirect?: boolean };
type ShellSegment = ShellToken[];

const READ_CMDS = new Set([
  'get-content', 'gc', 'cat', 'type', 'select-string', 'sls', 'rg', 'grep', 'egrep', 'findstr',
  'head', 'tail', 'more', 'less', 'bat', 'nl', 'wc', 'get-filehash',
]);
const WRITE_CMDS = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'tee', 'tee-object']);
const CREATE_CMDS = new Set(['new-item', 'ni', 'touch']);
const DELETE_CMDS = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd']);
const PATTERN_CMDS = new Set(['select-string', 'sls', 'rg', 'grep', 'egrep', 'findstr']);
const CD_CMDS = new Set(['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location']);
const WRAPPER_CMDS = new Set(['pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh']);
const PATH_FLAGS = new Set(['path', 'literalpath', 'filepath', 'lp', 'pspath']);
const FIRST_POSITIONAL_ONLY = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni']);
const VALUE_FLAGS = new Set([
  'encoding', 'filter', 'include', 'exclude', 'value', 'itemtype', 'name', 'depth', 'tail', 'totalcount',
  'first', 'last', 'stream', 'delimiter', 'width', 'context', 'pattern', 'e', 'g', 'm',
  'glob', 'type', 'regexp', 'max-count',
]);
const IGNORED_TARGETS = new Set(['$null', 'nul', '/dev/null', 'null']);

function commandBaseName(text: string): string {
  const base = text.replace(/\\/g, '/').split('/').pop() ?? text;
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

/** Single linear pass: quotes, PowerShell backtick escapes, command separators and redirections. */
function tokenizeShell(input: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let tokens: ShellToken[] = [];
  let cur = '';
  let has = false;
  let redirectNext = false;

  const pushToken = () => {
    if (has) {
      tokens.push({ text: cur, ...(redirectNext ? { redirect: true } : {}) });
      redirectNext = false;
    }
    cur = '';
    has = false;
  };
  const endSegment = () => {
    pushToken();
    redirectNext = false;
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };

  const n = input.length;
  let i = 0;
  while (i < n) {
    const ch = input[i];
    if (ch === "'") {
      has = true;
      i += 1;
      while (i < n) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            cur += "'";
            i += 2;
            continue;
          }
          break;
        }
        cur += input[i];
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      has = true;
      i += 1;
      while (i < n && input[i] !== '"') {
        if (input[i] === '`' && i + 1 < n) {
          cur += input[i + 1];
          i += 2;
          continue;
        }
        cur += input[i];
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '`' && i + 1 < n) {
      has = true;
      cur += input[i + 1];
      i += 2;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      endSegment();
      i += 1;
      continue;
    }
    if (ch === '&') {
      if (input[i + 1] === '&') {
        endSegment();
        i += 2;
        continue;
      }
      i += 1; // call operator `& "path"`
      continue;
    }
    if (ch === '>') {
      // `2>&1`, `2>$null`: drop a lone leading file-descriptor digit
      if (has && /^\d$/.test(cur)) {
        cur = '';
        has = false;
      } else {
        pushToken();
      }
      i += input[i + 1] === '>' ? 2 : 1;
      if (input[i] === '&') {
        i += 1;
        while (i < n && /\d/.test(input[i])) i += 1;
        continue;
      }
      redirectNext = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === ',') {
      pushToken();
      i += 1;
      continue;
    }
    has = true;
    cur += ch;
    i += 1;
  }
  endSegment();
  return segments;
}

/** Unwraps `pwsh -Command "..."`, `cmd /c ...`, `bash -lc "..."` into the inner command text. */
function unwrapShellCommand(commandLine: string, depth = 0): string {
  if (depth >= MAX_UNWRAP_DEPTH) return commandLine;
  const first = tokenizeShell(commandLine)[0];
  if (!first || first.length < 2) return commandLine;
  const name = commandBaseName(first[0].text);
  if (!WRAPPER_CMDS.has(name)) return commandLine;
  for (let idx = 1; idx < first.length; idx += 1) {
    const flag = first[idx].text.toLowerCase();
    const isCmdFlag =
      name === 'cmd'
        ? flag === '/c' || flag === '/k'
        : name === 'pwsh' || name === 'powershell'
          ? flag === '-command' || flag === '-c' || flag === '-commandwithargs'
          : flag === '-c' || flag === '-lc' || flag === '-ic';
    if (isCmdFlag && idx + 1 < first.length) {
      const inner = first
        .slice(idx + 1)
        .map((tk) => tk.text)
        .join(' ');
      return unwrapShellCommand(inner, depth + 1);
    }
  }
  return commandLine;
}

function looksLikeFileName(rel: string): boolean {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  return detectLanguage(rel) !== 'text' || /\.[A-Za-z0-9]{1,8}$/.test(base);
}

/**
 * Pure, non-executing extraction of workspace file activity from a shell command line.
 * Understands PowerShell/cmd/bash one-liners (incl. `pwsh -Command`), `workdir`, `cd`, and `>` redirects.
 * Recognized cmdlets map to reading / writing / creating / deleting; unknown commands only yield
 * `reading` for arguments that are existing files, so no extension allow-list is needed.
 */
export function extractWorkspaceFileActions(
  commandLine: string,
  workspaceRoot: string,
  options: ExtractFileActionsOptions = {}
): WorkspaceFileAction[] {
  if (!commandLine || !workspaceRoot) return [];
  const maxPaths = options.maxPaths ?? 12;
  const text = unwrapShellCommand(commandLine.slice(0, MAX_COMMAND_CHARS));
  let cwd = options.workdir || workspaceRoot;

  const out: WorkspaceFileAction[] = [];
  const seen = new Set<string>();
  let statCalls = 0;

  const resolveAbs = (raw: string): string => {
    const cleaned = raw.replace(/\\+/g, '/');
    if (/^[A-Za-z]:\//.test(cleaned) || path.isAbsolute(cleaned)) return cleaned;
    return /^[A-Za-z]:/.test(cwd) ? path.win32.resolve(cwd, cleaned) : path.resolve(cwd, cleaned);
  };

  const consider = (rawToken: string, action: WorkspaceFileAction['action'], strict: boolean): void => {
    if (out.length >= maxPaths) return;
    const raw = rawToken.trim().replace(/[;,)\]]+$/g, '');
    if (!raw || raw.length > MAX_TOKEN_CHARS) return;
    if (/[*?$|<>]/.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return;
    if (IGNORED_TARGETS.has(raw.toLowerCase())) return;

    const abs = resolveAbs(raw);
    const rel = toWorkspaceRelative(abs, workspaceRoot);
    if (!rel) return;

    let exists = false;
    let isFile = false;
    let isDir = false;
    if (statCalls < MAX_STAT_CALLS) {
      statCalls += 1;
      try {
        const st = fs.statSync(abs);
        exists = true;
        isFile = st.isFile();
        isDir = st.isDirectory();
      } catch {
        // missing path
      }
    }
    if (isDir) return;
    if (strict) {
      if (!isFile) return;
    } else if (!isFile && !(action !== 'reading' && looksLikeFileName(rel))) {
      return;
    }
    const effective: WorkspaceFileAction['action'] =
      !exists && action === 'writing' ? 'creating' : action;
    const key = `${effective}|${rel}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ relPath: rel, action: effective });
  };

  for (const segment of tokenizeShell(text)) {
    // Redirect targets: `> file`, `>> file`
    for (const tk of segment) {
      if (tk.redirect) consider(tk.text, 'writing', false);
    }
    const args = segment.filter((tk) => !tk.redirect);
    if (args.length === 0) continue;
    const cmd = commandBaseName(args[0].text);
    const rest = args.slice(1);

    if (CD_CMDS.has(cmd)) {
      const target = rest.find((tk) => !/^[-/]/.test(tk.text));
      if (target) cwd = resolveAbs(target.text);
      continue;
    }

    const action: WorkspaceFileAction['action'] | null = READ_CMDS.has(cmd)
      ? 'reading'
      : WRITE_CMDS.has(cmd)
        ? 'writing'
        : CREATE_CMDS.has(cmd)
          ? 'creating'
          : DELETE_CMDS.has(cmd)
            ? 'deleting'
            : null;

    if (action === null) {
      // Unknown command (node/python/dotnet/...): only existing files count as reads.
      if (/[\\/]/.test(args[0].text)) consider(args[0].text, 'reading', true);
      for (const tk of rest) {
        if (/^-/.test(tk.text)) continue;
        consider(tk.text, 'reading', true);
      }
      continue;
    }

    let patternPending = PATTERN_CMDS.has(cmd);
    let positionalsTaken = 0;
    let inPathList = false;
    for (let idx = 0; idx < rest.length; idx += 1) {
      const text1 = rest[idx].text;
      const flagMatch = text1.match(/^--?([A-Za-z][\w-]*)(?:[:=](.*))?$/);
      if (flagMatch) {
        const flag = flagMatch[1].toLowerCase();
        inPathList = false;
        if (PATH_FLAGS.has(flag)) {
          if (flagMatch[2]) {
            consider(flagMatch[2], action, false);
          } else {
            inPathList = true;
          }
        } else if (flag === 'pattern' || flag === 'e' || flag === 'regexp') {
          patternPending = false;
          if (!flagMatch[2]) idx += 1;
        } else if (VALUE_FLAGS.has(flag) && !flagMatch[2]) {
          idx += 1;
        }
        continue;
      }
      if (/^\/[A-Za-z0-9]{1,2}$/.test(text1)) continue; // cmd.exe style switches (/q /s /f)
      if (inPathList) {
        consider(text1, action, false);
        continue;
      }
      if (patternPending) {
        patternPending = false;
        continue;
      }
      if (FIRST_POSITIONAL_ONLY.has(cmd) && positionalsTaken >= 1) continue;
      positionalsTaken += 1;
      consider(text1, action, action === 'reading');
    }
  }
  return out;
}

export function extractWorkspacePathsFromCommand(
  commandLine: string,
  workspaceRoot: string,
  maxPaths = 12
): string[] {
  const rels = new Set<string>();
  for (const item of extractWorkspaceFileActions(commandLine, workspaceRoot, { maxPaths })) {
    rels.add(item.relPath);
  }
  return Array.from(rels);
}
export class OrcaHookAdapter {
  private disposables: Array<{ dispose(): void }> = [];

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly getWorkspaceRoot: () => string | null,
    private readonly onEvent: (ev: NormalizedToolEvent) => void,
    private readonly isProviderEnabled: (provider?: AgentProvider) => boolean = () => true
  ) {}

  start(): void {
    try {
      const d1 = this.orca.hooks.on('agent.tool.before', (event, next) => {
        const root = this.getWorkspaceRoot();
        const provider = detectProviderFromAgentName(event.agent);
        if (root && this.isProviderEnabled(provider)) {
          const mapped = mapToolCallToEvent('tool_start', event.tool, event.input, root, 'orca-hook');
          if (mapped) {
            if (provider) mapped.provider = provider;
            this.onEvent(mapped);
          }
        }
        return next(event);
      });
      this.disposables.push(d1);

      const d2 = this.orca.hooks.on('agent.tool.after', (event) => {
        const root = this.getWorkspaceRoot();
        const provider = detectProviderFromAgentName(event.agent);
        if (root && this.isProviderEnabled(provider)) {
          const mapped = mapToolCallToEvent('tool_end', event.tool, event.input, root, 'orca-hook');
          if (mapped) {
            if (provider) mapped.provider = provider;
            this.onEvent(mapped);
          }
        }
      });
      this.disposables.push(d2);
    } catch (err) {
      this.orca.log(`[agent-live-explorer] OrcaHookAdapter unavailable: ${String(err)}`);
    }
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
}

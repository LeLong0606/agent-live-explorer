import fs from 'node:fs';
import path from 'node:path';
import type { JsonValue, OrcaWorkerApi } from 'orca/worker';
import type { AgentProvider, NormalizedToolEvent } from '../../shared/types.ts';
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

const FILE_TOKEN_REGEX =
  /"([^"]+)"|'([^']+)'|([A-Za-z0-9_.\-\\/:~]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|css|scss|html|htm|md|py|rpy|txt|yml|yaml|toml|sql|sh|ps1))/gi;

export function extractWorkspacePathsFromCommand(
  commandLine: string,
  workspaceRoot: string,
  maxPaths = 12
): string[] {
  if (!commandLine || !workspaceRoot) return [];

  const found = new Set<string>();
  const matches = commandLine.matchAll(FILE_TOKEN_REGEX);

  for (const m of matches) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!raw || raw.includes('*') || raw.includes('?')) continue;
    if (/^https?:\/\//i.test(raw)) continue;

    const cleaned = raw
      .replace(/^["']+|["']+$/g, '')
      .replace(/[;,)\]:]+$/g, '')
      .replace(/\\+/g, '/');
    if (!cleaned || (!cleaned.includes('/') && !/\.[a-z0-9]{1,5}$/i.test(cleaned))) {
      continue;
    }

    const isWinAbs = /^[A-Za-z]:\//.test(cleaned);
    const abs =
      isWinAbs || path.isAbsolute(cleaned) ? cleaned : path.resolve(workspaceRoot, cleaned);
    const rel = toWorkspaceRelative(abs, workspaceRoot);
    if (!rel) continue;

    try {
      const stat = fs.statSync(abs);
      if (stat.isFile()) {
        found.add(rel);
        if (found.size >= maxPaths) break;
      }
    } catch {
      // Ignore non-existent paths
    }
  }

  return Array.from(found);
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

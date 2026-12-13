import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitFileChange } from '../shared/types.ts';
import { toWorkspaceRelative } from './path-utils.ts';

const execFileAsync = promisify(execFile);

function normalizeGitPath(rawPath: string, workspaceRoot?: string): string | null {
  let cleaned = rawPath.trim();
  if (cleaned.includes(' -> ')) {
    cleaned = cleaned.split(' -> ').pop()?.trim() ?? cleaned;
  }
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  cleaned = cleaned.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned) return null;
  if (workspaceRoot) {
    return toWorkspaceRelative(path.resolve(workspaceRoot, cleaned), workspaceRoot);
  }
  return cleaned;
}

function parseNumstatInto(
  raw: string,
  statsMap: Map<string, { added: number; removed: number }>,
  workspaceRoot?: string
): void {
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const removed = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const relPath = normalizeGitPath(parts.slice(2).join('\t'), workspaceRoot);
    if (!relPath) continue;
    const prev = statsMap.get(relPath);
    if (prev) {
      prev.added += added;
      prev.removed += removed;
    } else {
      statsMap.set(relPath, { added, removed });
    }
  }
}

export function parsePorcelainAndNumstat(
  porcelainOut: string,
  unstagedNumstat: string,
  stagedNumstat: string,
  workspaceRoot?: string
): Record<string, GitFileChange> {
  const statsMap = new Map<string, { added: number; removed: number }>();
  parseNumstatInto(unstagedNumstat, statsMap, workspaceRoot);
  parseNumstatInto(stagedNumstat, statsMap, workspaceRoot);

  const result: Record<string, GitFileChange> = {};

  for (const line of porcelainOut.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    const rawPath = line.slice(3);
    const relPath = normalizeGitPath(rawPath, workspaceRoot);
    if (!relPath) continue;

    let status: GitFileChange['status'] = 'M';
    if (xy === '??') {
      status = '?';
    } else if (xy.includes('D')) {
      status = 'D';
    } else if (xy.includes('A')) {
      status = 'A';
    } else {
      status = 'M';
    }

    const stat = statsMap.get(relPath);
    result[relPath] = {
      relPath,
      status,
      added: stat?.added ?? 0,
      removed: stat?.removed ?? 0,
    };
  }

  return result;
}

async function runGitCommand(workspaceRoot: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'core.quotepath=false', ...args],
    {
      cwd: workspaceRoot,
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 2 * 1024 * 1024,
    }
  );
  return stdout;
}

export async function readGitChanges(
  workspaceRoot: string | null
): Promise<Record<string, GitFileChange>> {
  if (!workspaceRoot) return {};
  try {
    const [porcelain, unstaged, staged] = await Promise.all([
      runGitCommand(workspaceRoot, ['status', '--porcelain', '-uall']),
      runGitCommand(workspaceRoot, ['diff', '--numstat']).catch(() => ''),
      runGitCommand(workspaceRoot, ['diff', '--cached', '--numstat']).catch(() => ''),
    ]);
    return parsePorcelainAndNumstat(porcelain, unstaged, staged, workspaceRoot);
  } catch {
    // Non-git workspace or git unavailable
    return {};
  }
}

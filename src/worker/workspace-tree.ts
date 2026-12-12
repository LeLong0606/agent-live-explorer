import fs from 'node:fs/promises';
import path from 'node:path';
import type { TreeNode } from '../shared/types.ts';

const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  '.orca',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
]);
const MAX_SCAN_DEPTH = 12;

async function scanDir(dirPath: string, relBase: string, depth: number): Promise<TreeNode[]> {
  if (depth > MAX_SCAN_DEPTH) return [];
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const dirs: TreeNode[] = [];
  const files: TreeNode[] = [];

  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const children = await scanDir(path.join(dirPath, entry.name), relPath, depth + 1);
      dirs.push({
        name: entry.name,
        relPath,
        kind: 'dir',
        depth,
        children,
      });
    } else if (entry.isFile()) {
      files.push({
        name: entry.name,
        relPath,
        kind: 'file',
        depth,
      });
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return [...dirs, ...files];
}

export async function buildWorkspaceTree(workspaceRoot: string | null): Promise<TreeNode[]> {
  if (!workspaceRoot) return [];
  return scanDir(workspaceRoot, '', 0);
}

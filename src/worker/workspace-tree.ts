import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TreeNode, TreeScanMeta } from '../shared/types.ts';

export const IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  '.orca',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  'vendor',
  'Pods',
  '.gradle',
  '.dart_tool',
  '.nuxt',
  '.svelte-kit',
  '.angular',
  '.cache',
  'coverage',
  'Library',
  'Temp',
  'Intermediate',
  'DerivedData',
  '.terraform',
  '.idea',
  '.vs',
  '.turbo',
  '.parcel-cache',
  '.yarn',
]);

export const DEFAULT_MAX_TREE_NODES = 4000;
export const DEFAULT_MAX_SCAN_DEPTH = 10;
export const DEFAULT_MAX_SCAN_MS = 1500;
const MAX_GITIGNORE_BYTES = 64 * 1024;

export type TreeScanOptions = {
  maxNodes?: number;
  maxDepth?: number;
  maxMs?: number;
};

export type TreeScanResult = {
  nodes: TreeNode[];
  meta: TreeScanMeta;
};

/**
 * Safely parses simple directory/name entries from root `.gitignore` without regex backtracking.
 */
export async function loadRootGitignoreDirs(workspaceRoot: string): Promise<Set<string>> {
  const ignored = new Set<string>();
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  try {
    const stat = await fs.stat(gitignorePath);
    if (!stat.isFile() || stat.size > MAX_GITIGNORE_BYTES) return ignored;
    const raw = await fs.readFile(gitignorePath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      // Strip leading slash and trailing slash for simple top-level/directory names
      const cleaned = line.replace(/^\/+/, '').replace(/\/+$/, '');
      if (!cleaned) continue;
      // Skip complex globs or nested multi-segment patterns to avoid false positives
      if (/[*?[\]{}]/.test(cleaned) || cleaned.includes('/')) continue;
      ignored.add(cleaned);
    }
  } catch {
    // Missing or unreadable .gitignore is fine
  }
  return ignored;
}

function compareTreeNodes(a: TreeNode, b: TreeNode): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

function getFsErrorInfo(err: unknown): { code?: string; message?: string } {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown };
    return {
      code: typeof e.code === 'string' ? e.code : undefined,
      message: typeof e.message === 'string' ? e.message : String(err),
    };
  }
  return { message: String(err) };
}

/**
 * Breadth-first workspace scanner with hard node, depth, and time budgets.
 * Preserves shallow directories first so large build/media subtrees never starve the root view.
 */
export async function buildWorkspaceTreeDetailed(
  workspaceRoot: string | null,
  opts: TreeScanOptions = {}
): Promise<TreeScanResult> {
  if (!workspaceRoot) {
    return {
      nodes: [],
      meta: { truncated: false, scannedCount: 0 },
    };
  }

  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_TREE_NODES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_SCAN_DEPTH;
  const maxMs = opts.maxMs ?? DEFAULT_MAX_SCAN_MS;
  const startedAt = Date.now();

  let rootEntries: Dirent[];
  try {
    rootEntries = await fs.readdir(workspaceRoot, { withFileTypes: true });
  } catch (err) {
    const info = getFsErrorInfo(err);
    return {
      nodes: [],
      meta: {
        truncated: false,
        scannedCount: 0,
        errorCode: info.code ?? 'ERR_READ_DIR',
        errorMessage: info.message,
      },
    };
  }

  const gitignoreDirs = await loadRootGitignoreDirs(workspaceRoot);
  const rootNodes: TreeNode[] = [];
  let scannedCount = 0;
  let truncated = false;

  type QueueItem = {
    absPath: string;
    relBase: string;
    depth: number;
    targetList: TreeNode[];
    prefetchedEntries?: Dirent[];
  };

  const queue: QueueItem[] = [
    {
      absPath: workspaceRoot,
      relBase: '',
      depth: 0,
      targetList: rootNodes,
      prefetchedEntries: rootEntries,
    },
  ];

  let head = 0;
  while (head < queue.length) {
    if (scannedCount >= maxNodes) {
      truncated = true;
      break;
    }
    if (head > 0 && Date.now() - startedAt >= maxMs) {
      truncated = true;
      break;
    }

    const item = queue[head++];
    if (item.depth > maxDepth) continue;

    let entries: Dirent[];
    if (item.prefetchedEntries) {
      entries = item.prefetchedEntries;
    } else {
      try {
        entries = await fs.readdir(item.absPath, { withFileTypes: true });
      } catch {
        continue;
      }
    }

    const dirs: TreeNode[] = [];
    const files: TreeNode[] = [];

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (IGNORED_DIR_NAMES.has(entry.name)) continue;
      if (entry.isDirectory() && gitignoreDirs.has(entry.name)) continue;

      const relPath = item.relBase ? `${item.relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        dirs.push({
          name: entry.name,
          relPath,
          kind: 'dir',
          depth: item.depth,
          children: [],
        });
      } else if (entry.isFile()) {
        files.push({
          name: entry.name,
          relPath,
          kind: 'file',
          depth: item.depth,
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));

    const combined = [...dirs, ...files];
    for (const node of combined) {
      if (scannedCount >= maxNodes) {
        truncated = true;
        break;
      }
      item.targetList.push(node);
      scannedCount += 1;
      if (node.kind === 'dir' && item.depth < maxDepth && node.children) {
        queue.push({
          absPath: path.join(item.absPath, node.name),
          relBase: node.relPath,
          depth: item.depth + 1,
          targetList: node.children,
        });
      }
    }
  }

  return {
    nodes: rootNodes,
    meta: {
      truncated,
      scannedCount,
    },
  };
}

export async function buildWorkspaceTree(workspaceRoot: string | null): Promise<TreeNode[]> {
  const result = await buildWorkspaceTreeDetailed(workspaceRoot);
  return result.nodes;
}

/**
 * Ensures active or Git-changed file paths (and their ancestor directories) exist in the tree,
 * even when a large workspace hit the scan budget.
 */
export function injectPathsIntoTree(
  nodes: TreeNode[],
  extraRelPaths: Iterable<string>
): TreeNode[] {
  const pathsToInject: string[] = [];
  for (const raw of extraRelPaths) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalized || normalized.includes('..')) continue;
    pathsToInject.push(normalized);
  }
  if (pathsToInject.length === 0) return nodes;

  const cloneTree = (list: TreeNode[]): TreeNode[] =>
    list.map((n) => (n.children ? { ...n, children: cloneTree(n.children) } : { ...n }));

  const root = cloneTree(nodes);

  for (const relPath of pathsToInject) {
    const parts = relPath.split('/').filter(Boolean);
    if (parts.length === 0) continue;

    let currentLevel = root;
    let prefix = '';

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      prefix = prefix ? `${prefix}/${part}` : part;
      const isFile = i === parts.length - 1;

      let existing = currentLevel.find((n) => n.name === part);
      if (!existing) {
        existing = isFile
          ? {
              name: part,
              relPath: prefix,
              kind: 'file',
              depth: i,
            }
          : {
              name: part,
              relPath: prefix,
              kind: 'dir',
              depth: i,
              children: [],
            };
        currentLevel.push(existing);
        currentLevel.sort(compareTreeNodes);
      }

      if (!isFile) {
        if (!existing.children) existing.children = [];
        currentLevel = existing.children;
      }
    }
  }

  return root;
}

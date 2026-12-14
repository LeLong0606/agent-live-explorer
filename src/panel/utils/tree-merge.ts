import type { TreeNode } from '../../shared/types.ts';

function compareNodes(a: TreeNode, b: TreeNode): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

function unionChildren(primary: TreeNode[], extra: TreeNode[]): TreeNode[] {
  const seen = new Set(primary.map((n) => n.relPath));
  const out = [...primary];
  for (const n of extra) {
    if (!seen.has(n.relPath)) out.push(n);
  }
  return out.sort(compareNodes);
}

/**
 * The worker only sends the root level (plus injected active/Git paths). When a fresh
 * shallow tree arrives, keep the children of directories the user already loaded.
 */
export function preserveLoadedChildren(next: TreeNode[], prev: TreeNode[]): TreeNode[] {
  const prevMap = new Map(prev.map((n) => [n.relPath, n]));
  return next.map((n) => {
    if (n.kind !== 'dir') return n;
    const p = prevMap.get(n.relPath);
    if (!p || p.kind !== 'dir') return n;
    const merged = p.loaded ? unionChildren(n.children ?? [], p.children ?? []) : (n.children ?? []);
    return {
      ...n,
      loaded: p.loaded ? true : n.loaded,
      children: preserveLoadedChildren(merged, p.children ?? []),
    };
  });
}

/** Paths of every directory whose children were already fetched. */
export function collectLoadedDirs(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.kind !== 'dir') continue;
    if (n.loaded) out.push(n.relPath);
    if (n.children?.length) collectLoadedDirs(n.children, out);
  }
  return out;
}

/**
 * Applies freshly read children to the directory at `relPath` and marks it loaded.
 * Existing nested nodes (injected active/Git paths) and pinned leftovers are kept.
 */
export function applyDirChildren(
  nodes: TreeNode[],
  relPath: string,
  fetched: TreeNode[],
  pinnedPaths: ReadonlySet<string>
): TreeNode[] {
  const isPinned = (p: string): boolean => {
    if (pinnedPaths.has(p)) return true;
    const prefix = `${p}/`;
    for (const x of pinnedPaths) if (x.startsWith(prefix)) return true;
    return false;
  };

  return nodes.map((n) => {
    if (n.kind !== 'dir') return n;
    if (n.relPath === relPath) {
      const old = n.children ?? [];
      const oldMap = new Map(old.map((c) => [c.relPath, c]));
      const next = fetched.map((f) => {
        const existing = oldMap.get(f.relPath);
        return existing && existing.kind === 'dir' && f.kind === 'dir' ? existing : f;
      });
      const fetchedPaths = new Set(fetched.map((f) => f.relPath));
      const leftovers = old.filter((c) => !fetchedPaths.has(c.relPath) && isPinned(c.relPath));
      return { ...n, loaded: true, children: [...next, ...leftovers].sort(compareNodes) };
    }
    if (n.children?.length && relPath.startsWith(`${n.relPath}/`)) {
      return { ...n, children: applyDirChildren(n.children, relPath, fetched, pinnedPaths) };
    }
    return n;
  });
}

import { describe, expect, it } from 'vitest';
import type { TreeNode } from '../../src/shared/types.ts';
import {
  applyDirChildren,
  collectLoadedDirs,
  preserveLoadedChildren,
} from '../../src/panel/utils/tree-merge.ts';

const file = (relPath: string, depth: number): TreeNode => ({
  name: relPath.split('/').pop()!,
  relPath,
  kind: 'file',
  depth,
});
const dir = (relPath: string, depth: number, loaded: boolean, children: TreeNode[] = []): TreeNode => ({
  name: relPath.split('/').pop()!,
  relPath,
  kind: 'dir',
  depth,
  loaded,
  children,
});

describe('tree-merge', () => {
  it('applyDirChildren loads a nested dir and keeps pinned leftovers', () => {
    const tree = [dir('src', 0, true, [dir('src/deep', 1, false, [file('src/deep/x.ts', 2)])])];
    const out = applyDirChildren(
      tree,
      'src/deep',
      [file('src/deep/a.ts', 2)],
      new Set(['src/deep/x.ts'])
    );
    const deep = out[0].children![0];
    expect(deep.loaded).toBe(true);
    expect(deep.children!.map((c) => c.relPath)).toEqual(['src/deep/a.ts', 'src/deep/x.ts']);
  });

  it('applyDirChildren drops stale unpinned children', () => {
    const tree = [dir('src', 0, true, [file('src/old.ts', 1)])];
    const out = applyDirChildren(tree, 'src', [file('src/new.ts', 1)], new Set());
    expect(out[0].children!.map((c) => c.relPath)).toEqual(['src/new.ts']);
  });

  it('preserveLoadedChildren keeps previously loaded subtrees', () => {
    const prev = [dir('src', 0, true, [file('src/a.ts', 1)])];
    const next = [dir('src', 0, false, [])];
    const out = preserveLoadedChildren(next, prev);
    expect(out[0].loaded).toBe(true);
    expect(out[0].children!.map((c) => c.relPath)).toEqual(['src/a.ts']);
    expect(collectLoadedDirs(out)).toEqual(['src']);
  });
});

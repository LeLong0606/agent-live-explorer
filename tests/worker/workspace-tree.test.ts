import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWorkspaceTreeDetailed,
  injectPathsIntoTree,
  readDirectoryChildren,
} from '../../src/worker/workspace-tree.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-tree-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('workspace-tree', () => {
  it('scans dirs-first alphabetically and ignores common build/artifact folders', async () => {
    const root = await makeTempDir();
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'build', 'output'), { recursive: true });
    await fs.mkdir(path.join(root, 'target', 'debug'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(root, 'README.md'), '# hi');
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export {};');
    await fs.writeFile(path.join(root, 'build', 'output', 'bundle.js'), '// ignored');
    await fs.writeFile(path.join(root, 'target', 'debug', 'app.exe'), 'bin');

    const res = await buildWorkspaceTreeDetailed(root);
    expect(res.meta.truncated).toBe(false);
    expect(res.meta.errorCode).toBeUndefined();
    expect(res.nodes.map((n) => n.name)).toEqual(['src', 'README.md']);
    expect(res.nodes[0].children).toEqual([]);
    expect(res.nodes[0].loaded).toBe(false);
    const srcChildren = await readDirectoryChildren(root, 'src');
    expect(srcChildren.map((n) => n.relPath)).toEqual(['src/index.ts']);
  });

  it('respects simple directory entries in root .gitignore', async () => {
    const root = await makeTempDir();
    await fs.writeFile(path.join(root, '.gitignore'), '# comment\nraw-assets/\n!keep/\n*.log\n');
    await fs.mkdir(path.join(root, 'raw-assets'), { recursive: true });
    await fs.writeFile(path.join(root, 'raw-assets', 'huge.png'), 'png');
    await fs.mkdir(path.join(root, 'app'), { recursive: true });
    await fs.writeFile(path.join(root, 'app', 'main.ts'), 'export const x = 1;');

    const res = await buildWorkspaceTreeDetailed(root);
    const topNames = res.nodes.map((n) => n.name);
    expect(topNames).toContain('app');
    expect(topNames).not.toContain('raw-assets');
  });

  it('scans only the root level and never truncates', async () => {
    const root = await makeTempDir();
    await fs.mkdir(path.join(root, 'aaa-media'), { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      await fs.writeFile(path.join(root, 'aaa-media', `img-${i}.png`), 'x');
    }
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), '{}');

    const res = await buildWorkspaceTreeDetailed(root);
    expect(res.meta.truncated).toBe(false);
    expect(res.meta.scannedCount).toBe(3);
    expect(res.nodes.map((n) => n.name)).toEqual(['aaa-media', 'src', 'package.json']);
    expect(res.nodes[0].children).toEqual([]);
  });

  it('readDirectoryChildren reads one level and filters ignored dirs', async () => {
    const root = await makeTempDir();
    await fs.mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
    await fs.mkdir(path.join(root, 'lib', 'sub'), { recursive: true });
    await fs.writeFile(path.join(root, 'lib', 'a.ts'), '');
    await fs.writeFile(path.join(root, 'lib', 'sub', 'b.ts'), '');

    const top = await readDirectoryChildren(root, '');
    expect(top.map((n) => n.name)).toEqual(['lib']);
    const lib = await readDirectoryChildren(root, 'lib');
    expect(lib.map((n) => n.relPath)).toEqual(['lib/sub', 'lib/a.ts']);
    expect(lib[0].loaded).toBe(false);
    expect(lib[0].depth).toBe(1);
  });

  it('readDirectoryChildren rejects paths outside the workspace', async () => {
    const root = await makeTempDir();
    await expect(readDirectoryChildren(root, '../')).rejects.toThrow('outside workspace');
  });

  it('readDirectoryChildren can walk a 12-level deep tree', async () => {
    const root = await makeTempDir();
    const segs = Array.from({ length: 12 }, (_, i) => `d${i}`);
    await fs.mkdir(path.join(root, ...segs), { recursive: true });
    await fs.writeFile(path.join(root, ...segs, 'leaf.ts'), '');
    const deep = await readDirectoryChildren(root, segs.join('/'));
    expect(deep.map((n) => n.relPath)).toEqual([`${segs.join('/')}/leaf.ts`]);
  });

  it('reports ENOENT errorCode instead of silently returning empty when root does not exist', async () => {
    const missing = path.join(os.tmpdir(), 'ale-definitely-missing-dir-999999');
    const res = await buildWorkspaceTreeDetailed(missing);
    expect(res.nodes).toEqual([]);
    expect(res.meta.errorCode).toBe('ENOENT');
    expect(res.meta.scannedCount).toBe(0);
  });

  it('injectPathsIntoTree merges active/git paths into a truncated tree without duplicates', () => {
    const base = [
      {
        name: 'src',
        relPath: 'src',
        kind: 'dir' as const,
        depth: 0,
        children: [
          {
            name: 'index.ts',
            relPath: 'src/index.ts',
            kind: 'file' as const,
            depth: 1,
          },
        ],
      },
    ];

    const merged = injectPathsIntoTree(base, [
      'src/index.ts',
      'src/deep/nested/edited.ts',
      'docs/guide.md',
    ]);

    expect(merged.map((n) => n.name)).toEqual(['docs', 'src']);
    const docsDir = merged.find((n) => n.name === 'docs');
    expect(docsDir?.children?.[0]).toEqual({
      name: 'guide.md',
      relPath: 'docs/guide.md',
      kind: 'file',
      depth: 1,
    });

    const srcDir = merged.find((n) => n.name === 'src');
    expect(srcDir?.children?.map((n) => n.name)).toEqual(['deep', 'index.ts']);
    const deepDir = srcDir?.children?.find((n) => n.name === 'deep');
    expect(deepDir?.children?.[0].children?.[0]).toEqual({
      name: 'edited.ts',
      relPath: 'src/deep/nested/edited.ts',
      kind: 'file',
      depth: 3,
    });
  });
});

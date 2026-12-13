import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWorkspaceTreeDetailed,
  injectPathsIntoTree,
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
    expect(res.nodes[0].children?.map((n) => n.relPath)).toEqual(['src/index.ts']);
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

  it('uses BFS and truncates cleanly when exceeding maxNodes while preserving root entries', async () => {
    const root = await makeTempDir();
    // Create a heavy directory alphabetically first ("aaa-media") plus root source dirs
    await fs.mkdir(path.join(root, 'aaa-media'), { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      await fs.writeFile(path.join(root, 'aaa-media', `img-${String(i).padStart(2, '0')}.png`), 'x');
    }
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'app.ts'), 'export {};');
    await fs.writeFile(path.join(root, 'package.json'), '{}');

    const res = await buildWorkspaceTreeDetailed(root, { maxNodes: 15 });
    expect(res.meta.truncated).toBe(true);
    expect(res.meta.scannedCount).toBe(15);
    // BFS guarantees all root-level entries appear before descending into aaa-media
    expect(res.nodes.map((n) => n.name)).toEqual(['aaa-media', 'src', 'package.json']);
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

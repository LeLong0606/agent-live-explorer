import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FsFallbackAdapter, isIgnoredPath } from '../../src/worker/adapters/fs-fallback-adapter.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-fs-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('fs-fallback-adapter', () => {
  it('isIgnoredPath matches segment names in IGNORED_DIR_NAMES on both Windows and POSIX paths', () => {
    expect(isIgnoredPath('C:\\repo\\node_modules\\pkg\\index.js')).toBe(true);
    expect(isIgnoredPath('/repo/.git/objects/aa/bb')).toBe(true);
    expect(isIgnoredPath('/repo/target/release/ale-core')).toBe(true);
    expect(isIgnoredPath('/repo/src/index.ts')).toBe(false);
    expect(isIgnoredPath('/repo/src/node_modules_helper.ts')).toBe(false);
  });

  it('ignores node_modules file writes while emitting events for src files', async () => {
    const root = await makeTempDir();
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(root, 'src'), { recursive: true });

    const seen: string[] = [];
    const adapter = new FsFallbackAdapter(root, (ev) => {
      seen.push(ev.relPath);
    });
    adapter.start();

    try {
      // Allow chokidar initial readiness to settle on Windows
      await new Promise((r) => setTimeout(r, 350));
      await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'a.js'), 'ignored');
      await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export const x = 1;');
      const deadline = Date.now() + 2000;
      while (!seen.includes('src/a.ts') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(seen).toContain('src/a.ts');
      expect(seen.some((p) => p.includes('node_modules'))).toBe(false);
    } finally {
      adapter.stop();
    }
  });
});

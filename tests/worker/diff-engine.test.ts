import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeFocusedDiff,
  DiffEngine,
  isBinaryBuffer,
  MAX_DIFF_FILE_BYTES,
} from '../../src/worker/diff-engine.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-diff-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('DiffEngine', () => {
  it('computes focused hunks with ±10 context lines and accurate +/- counts', () => {
    const oldLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const newLines = [...oldLines];
    newLines[19] = 'line 20 MODIFIED';
    newLines.splice(20, 0, 'line 20.5 ADDED');

    const res = computeFocusedDiff(oldLines.join('\n'), newLines.join('\n'), 10);
    expect(res.added).toBe(2);
    expect(res.removed).toBe(1);
    expect(res.hunks).toHaveLength(1);
    expect(res.hunks[0].lines.length).toBeLessThan(30);
  });

  it('detects binary buffers by null bytes', () => {
    expect(isBinaryBuffer(Buffer.from('hello world\n'))).toBe(false);
    expect(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBe(true);
  });

  it('masks .env* secrets by default and allows explicit reveal', async () => {
    const dir = await makeTempDir();
    await fs.writeFile(path.join(dir, '.env.local'), 'API_KEY=supersecret\n', 'utf8');

    const engine = new DiffEngine();
    const masked = await engine.getDiff(dir, '.env.local', 'full', 'writing', ['.env*']);
    expect(masked.isMasked).toBe(true);
    expect(masked.isGuarded).toBe(true);
    expect(masked.hunks).toHaveLength(0);
    expect(masked.fullContent).toBeUndefined();

    engine.revealPath('.env.local');
    const revealed = await engine.getDiff(dir, '.env.local', 'full', 'writing', ['.env*']);
    expect(revealed.isMasked).toBe(false);
    expect(revealed.fullContent).toContain('API_KEY=supersecret');
  });

  it('guards against files larger than 500KB', async () => {
    const dir = await makeTempDir();
    const bigBuf = Buffer.alloc(MAX_DIFF_FILE_BYTES + 1024, 'a');
    await fs.writeFile(path.join(dir, 'huge.txt'), bigBuf);

    const engine = new DiffEngine();
    const res = await engine.getDiff(dir, 'huge.txt', 'focused', 'writing', []);
    expect(res.isTooLarge).toBe(true);
    expect(res.hunks).toHaveLength(0);
  });

  it('omits undefined properties in focused mode for strict Orca JSON IPC', async () => {
    const dir = await makeTempDir();
    await fs.writeFile(path.join(dir, 'sample.ts'), 'const x = 1;\n', 'utf8');

    const engine = new DiffEngine();
    const res = await engine.getDiff(dir, 'sample.ts', 'focused', 'reading', []);
    expect('fullContent' in res).toBe(false);
    expect(Object.values(res).every((v) => v !== undefined)).toBe(true);
  });
});

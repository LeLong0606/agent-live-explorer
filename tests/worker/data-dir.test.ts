import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectSyncFolderWarning,
  getDefaultDataDir,
  readDataDirPointer,
  resolveInitialDataDir,
  writeDataDirPointer,
} from '../../src/worker/data-dir.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-datadir-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('data-dir', () => {
  it('resolves reinstall-safe ~/.orca/plugin-data/agent-live-explorer path', () => {
    expect(getDefaultDataDir('/Users/a')).toBe(
      path.join('/Users/a', '.orca', 'plugin-data', 'agent-live-explorer')
    );
  });

  it('persists and resolves custom dataDir pointer across storage resets', async () => {
    const base = await makeTempDir();
    const defDir = path.join(base, 'default');
    const customDir = path.join(base, 'custom');
    const legacyDir = path.join(base, 'legacy');

    expect(readDataDirPointer(defDir)).toBeNull();
    writeDataDirPointer(customDir, defDir);
    expect(readDataDirPointer(defDir)).toBe(customDir);
    expect(resolveInitialDataDir(undefined, defDir, legacyDir)).toBe(customDir);
  });

  it('migrates legacy AppData ale.db to new default when pointer is absent', async () => {
    const base = await makeTempDir();
    const defDir = path.join(base, 'default');
    const legacyDir = path.join(base, 'legacy');
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, 'ale.db'), 'sqlite-bytes');

    const resolved = resolveInitialDataDir(undefined, defDir, legacyDir);
    expect(resolved).toBe(defDir);
    const copied = await fs.readFile(path.join(defDir, 'ale.db'), 'utf8');
    expect(copied).toBe('sqlite-bytes');
  });

  it('warns on cloud-synced folders and allows normal local paths', () => {
    expect(detectSyncFolderWarning('C:\\Users\\A\\OneDrive\\ale-data')).toContain('onedrive');
    expect(detectSyncFolderWarning('/Users/a/Dropbox/ale')).toContain('dropbox');
    expect(detectSyncFolderWarning('D:\\ale-data')).toBeNull();
  });
});

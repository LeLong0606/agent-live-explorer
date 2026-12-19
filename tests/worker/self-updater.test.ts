import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSavedAccessKey,
  getAccessKeyStatus,
  loadSavedAccessKey,
  maskAccessKey,
  runSelfUpdate,
  saveAccessKey,
} from '../../src/worker/self-updater.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('self-updater & access key store', () => {
  it('masks keys without leaking the middle characters', () => {
    expect(maskAccessKey('ALE-M4SE-E9PD-CNVL')).toBe('ALE-****-CNVL');
    expect(maskAccessKey('shortkey')).toBe('****tkey');
    expect(maskAccessKey('abc')).toBe('****');
    expect(maskAccessKey('')).toBe('');
  });

  it('persists, masks, and clears access keys on disk', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-key-store-'));
    const keyFile = path.join(tmpDir, 'access-key.json');
    try {
      expect(await getAccessKeyStatus(keyFile)).toEqual({ hasKey: false, maskedKey: null });
      await saveAccessKey('ALE-8K2P-9X4M-7Q2R', keyFile);
      expect(await loadSavedAccessKey(keyFile)).toBe('ALE-8K2P-9X4M-7Q2R');
      expect(await getAccessKeyStatus(keyFile)).toEqual({
        hasKey: true,
        maskedKey: 'ALE-****-7Q2R',
      });
      await clearSavedAccessKey(keyFile);
      expect(await getAccessKeyStatus(keyFile)).toEqual({ hasKey: false, maskedKey: null });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns needKey: true when no key is available', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-upd-nokey-'));
    const keyFile = path.join(tmpDir, 'access-key.json');
    try {
      const res = await runSelfUpdate({
        version: '0.12.6',
        keyFilePath: keyFile,
      });
      expect(res.ok).toBe(false);
      expect(res.needKey).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('clears saved key and requests a new key on 401/403 from release gate', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-upd-401-'));
    const keyFile = path.join(tmpDir, 'access-key.json');
    try {
      await saveAccessKey('ALE-OLD0-KEY0-0001', keyFile);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 403,
        })
      );

      const res = await runSelfUpdate({
        version: '0.12.6',
        keyFilePath: keyFile,
        platform: 'win32',
        arch: 'x64',
      });
      expect(res.ok).toBe(false);
      expect(res.needKey).toBe(true);
      expect(await loadSavedAccessKey(keyFile)).toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects SHA-256 mismatch without saving key or spawning installer', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-upd-sha-'));
    const keyFile = path.join(tmpDir, 'access-key.json');
    const spawnSpy = vi.fn();
    try {
      const expectedSha = 'b'.repeat(64);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string) => {
          if (url.endsWith('SHA256SUMS.txt')) {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () =>
                Buffer.from(`${expectedSha}  agent-live-explorer-v0.12.6-windows-x64.zip\n`),
            };
          }
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Buffer.from('corrupted-zip'),
          };
        })
      );

      const res = await runSelfUpdate({
        version: '0.12.6',
        key: 'ALE-NEW1-KEY2-3456',
        keyFilePath: keyFile,
        platform: 'win32',
        arch: 'x64',
        spawnInstaller: spawnSpy,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/SHA-256 mismatch/);
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(await loadSavedAccessKey(keyFile)).toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies SHA-256, saves verified key, extracts archive, and spawns detached installer', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-upd-ok-'));
    const keyFile = path.join(tmpDir, 'access-key.json');
    const logFile = path.join(tmpDir, 'last-update.log');
    const fakeZip = Buffer.from('valid-zip-bytes');
    const digest = crypto.createHash('sha256').update(fakeZip).digest('hex');
    const extractSpy = vi.fn((_zipPath: string, extractDir: string) => {
      void extractDir;
    });
    const spawnSpy = vi.fn().mockResolvedValue(undefined);
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string) => {
          if (url.endsWith('SHA256SUMS.txt')) {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () =>
                Buffer.from(`${digest}  agent-live-explorer-v0.12.6-windows-x64.zip\n`),
            };
          }
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => fakeZip,
          };
        })
      );

      const res = await runSelfUpdate({
        version: '0.12.6',
        key: 'ALE-GOOD-KEY9-9999',
        keyFilePath: keyFile,
        logFilePath: logFile,
        platform: 'win32',
        arch: 'x64',
        extractArchive: extractSpy,
        spawnInstaller: async (bundleRoot, dir, log) => {
          await spawnSpy(bundleRoot, dir, log);
          await fs.rm(dir, { recursive: true, force: true });
        },
      });
      expect(res).toEqual({
        ok: true,
        installing: true,
        version: '0.12.6',
        maskedKey: 'ALE-****-9999',
      });
      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(await loadSavedAccessKey(keyFile)).toBe('ALE-GOOD-KEY9-9999');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

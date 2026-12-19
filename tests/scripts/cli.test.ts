import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  clearSavedAccessKey,
  downloadBuffer,
  formatUsage,
  loadSavedAccessKey,
  parseCliArgs,
  parseSha256Sums,
  resolveDownloadBaseUrl,
  resolvePlatformAsset,
  saveAccessKey,
  verifySha256,
  // @ts-expect-error - plain ESM CLI script without .d.ts
} from '../../scripts/cli.mjs';
import {
  generateAccessCode,
  // @ts-expect-error - plain ESM admin script without .d.ts
} from '../../scripts/access-key.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'cli.mjs');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('npx CLI installer (scripts/cli.mjs)', () => {
  it('resolves all 4 supported release targets', () => {
    expect(resolvePlatformAsset('win32', 'x64', 'v0.12.0')).toEqual({
      suffix: 'windows-x64',
      version: '0.12.0',
      bundleName: 'agent-live-explorer-v0.12.0-windows-x64',
      assetName: 'agent-live-explorer-v0.12.0-windows-x64.zip',
    });
    expect(resolvePlatformAsset('darwin', 'arm64', '0.12.0').assetName).toBe(
      'agent-live-explorer-v0.12.0-macos-arm64.zip'
    );
    expect(resolvePlatformAsset('darwin', 'x64', '0.12.0').assetName).toBe(
      'agent-live-explorer-v0.12.0-macos-x64.zip'
    );
    expect(resolvePlatformAsset('linux', 'x64', '0.12.0').assetName).toBe(
      'agent-live-explorer-v0.12.0-linux-x64.zip'
    );
  });

  it('rejects unsupported platform or architecture combinations', () => {
    expect(() => resolvePlatformAsset('win32', 'arm64', '0.12.0')).toThrow(
      /Unsupported platform\/architecture/
    );
    expect(() => resolvePlatformAsset('freebsd', 'x64', '0.12.0')).toThrow(
      /Unsupported platform\/architecture/
    );
  });

  it('parses CLI flags including --key, --reset-key, --gate-url, --version, --check-only, and --orca-path', () => {
    expect(parseCliArgs([], '0.12.0')).toEqual({
      help: false,
      checkOnly: false,
      uninstall: false,
      resetKey: false,
      version: '0.12.0',
      orcaPath: null,
      key: null,
      gateUrl: null,
    });

    expect(
      parseCliArgs(
        [
          '--version',
          'v0.12.1',
          '--check-only',
          '--reset-key',
          '--key',
          'ALE-8K2P-9X4M-7Q2R',
          '--gate-url=https://ale-release-gate.example.workers.dev/',
          '--orca-path',
          'C:\\Program Files\\Orca',
        ],
        '0.12.0'
      )
    ).toEqual({
      help: false,
      checkOnly: true,
      uninstall: false,
      resetKey: true,
      version: '0.12.1',
      orcaPath: 'C:\\Program Files\\Orca',
      key: 'ALE-8K2P-9X4M-7Q2R',
      gateUrl: 'https://ale-release-gate.example.workers.dev/',
    });

    expect(parseCliArgs(['--uninstall', '-h', '--key=ALE-TEST-1234'], '0.12.0')).toEqual({
      help: true,
      checkOnly: false,
      uninstall: true,
      resetKey: false,
      version: '0.12.0',
      orcaPath: null,
      key: 'ALE-TEST-1234',
      gateUrl: null,
    });
  });

  it('resolves gate base URL vs GitHub Releases URL and sends Bearer auth', async () => {
    expect(resolveDownloadBaseUrl('0.12.1', '')).toBe(
      'https://github.com/LeLong0606/agent-live-explorer/releases/download/v0.12.1'
    );
    expect(resolveDownloadBaseUrl('0.12.1', 'https://ale-gate.workers.dev/')).toBe(
      'https://ale-gate.workers.dev/v/0.12.1'
    );

    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      downloadBuffer('https://ale-gate.workers.dev/v/0.12.1/SHA256SUMS.txt', 'ALE-BAD-KEY')
    ).rejects.toThrow(/Access denied: invalid, expired, or revoked access code/);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://ale-gate.workers.dev/v/0.12.1/SHA256SUMS.txt',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer ALE-BAD-KEY',
        }),
      })
    );
  });

  it('generates valid ALE-XXXX-XXXX-XXXX access codes', () => {
    const code = generateAccessCode();
    expect(code).toMatch(/^ALE-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
  });

  it('parses SHA256SUMS.txt and verifies matching/mismatching buffers', () => {
    const payload = Buffer.from('fake-release-zip-bytes');
    const digest = crypto.createHash('sha256').update(payload).digest('hex');
    const sums = [
      `${'a'.repeat(64)}  agent-live-explorer-v0.12.0-linux-x64.zip`,
      `${digest}  agent-live-explorer-v0.12.0-windows-x64.zip`,
    ].join('\n');

    const found = parseSha256Sums(sums, 'agent-live-explorer-v0.12.0-windows-x64.zip');
    expect(found).toBe(digest);
    expect(verifySha256(payload, found!)).toBe(digest);
    expect(() => verifySha256(Buffer.from('tampered'), found!)).toThrow(/SHA-256 mismatch/);
    expect(parseSha256Sums(sums, 'missing.zip')).toBeNull();
  });

  it('prints usage cleanly with --help and exits 0', () => {
    const out = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
    expect(out).toContain('npx agent-live-explorer');
    expect(out).toContain('--key');
    expect(out).toContain('--reset-key');
    expect(out).toContain('--check-only');
    expect(out).toContain('--orca-path');
    expect(formatUsage('0.12.0')).toContain('v0.12.0');
  });

  it('saves, loads, and clears local access key file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-cli-key-'));
    const keyFile = path.join(tmpDir, 'access-key.json');
    try {
      expect(await loadSavedAccessKey(keyFile)).toBeNull();
      await saveAccessKey('ALE-8K2P-9X4M-7Q2R', keyFile);
      expect(await loadSavedAccessKey(keyFile)).toBe('ALE-8K2P-9X4M-7Q2R');
      await clearSavedAccessKey(keyFile);
      expect(await loadSavedAccessKey(keyFile)).toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

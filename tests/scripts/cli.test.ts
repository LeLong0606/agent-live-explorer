import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  formatUsage,
  parseCliArgs,
  parseSha256Sums,
  resolvePlatformAsset,
  verifySha256,
  // @ts-expect-error - plain ESM CLI script without .d.ts
} from '../../scripts/cli.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'cli.mjs');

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

  it('parses CLI flags including --version, --check-only, --uninstall, and --orca-path', () => {
    expect(parseCliArgs([], '0.12.0')).toEqual({
      help: false,
      checkOnly: false,
      uninstall: false,
      version: '0.12.0',
      orcaPath: null,
    });

    expect(
      parseCliArgs(
        ['--version', 'v0.12.1', '--check-only', '--orca-path', 'C:\\Program Files\\Orca'],
        '0.12.0'
      )
    ).toEqual({
      help: false,
      checkOnly: true,
      uninstall: false,
      version: '0.12.1',
      orcaPath: 'C:\\Program Files\\Orca',
    });

    expect(parseCliArgs(['--uninstall', '-h'], '0.12.0')).toEqual({
      help: true,
      checkOnly: false,
      uninstall: true,
      version: '0.12.0',
      orcaPath: null,
    });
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
    expect(out).toContain('--check-only');
    expect(out).toContain('--orca-path');
    expect(formatUsage('0.12.0')).toContain('v0.12.0');
  });
});

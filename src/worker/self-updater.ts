import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AccessKeyStatus, InstallUpdateResult } from '../shared/types.ts';

export const DEFAULT_GATE_URL = 'https://ale-release-gate.lelong-06062002.workers.dev';

const PLATFORM_MAP: Record<string, string> = {
  'win32:x64': 'windows-x64',
  'darwin:arm64': 'macos-arm64',
  'darwin:x64': 'macos-x64',
  'linux:x64': 'linux-x64',
};

export function getAccessKeyFilePath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.orca', 'plugin-data', 'agent-live-explorer', 'access-key.json');
}

export function getUpdateLogPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.orca', 'plugin-data', 'agent-live-explorer', 'last-update.log');
}

export function maskAccessKey(key: string): string {
  const clean = key.trim();
  if (!clean) return '';
  if (clean.length <= 4) return '****';
  const tail = clean.slice(-4);
  const dash = clean.indexOf('-');
  if (dash > 0 && dash < clean.length - 4) {
    return `${clean.slice(0, dash)}-****-${tail}`;
  }
  return `****${tail}`;
}

export async function loadSavedAccessKey(filePath = getAccessKeyFilePath()): Promise<string | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { key?: unknown };
    const key = typeof parsed?.key === 'string' ? parsed.key.trim() : '';
    return key || null;
  } catch {
    return null;
  }
}

export async function getAccessKeyStatus(filePath = getAccessKeyFilePath()): Promise<AccessKeyStatus> {
  const key = await loadSavedAccessKey(filePath);
  return {
    hasKey: Boolean(key),
    maskedKey: key ? maskAccessKey(key) : null,
  };
}

export async function saveAccessKey(key: string, filePath = getAccessKeyFilePath()): Promise<void> {
  const clean = key.trim();
  if (!clean) {
    throw new Error('Access key cannot be empty.');
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify({ key: clean, savedAt: Date.now() }, null, 2)}\n`;
  await fs.writeFile(filePath, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => {});
  }
}

export async function clearSavedAccessKey(filePath = getAccessKeyFilePath()): Promise<void> {
  try {
    await fs.rm(filePath, { force: true });
  } catch {
    // Ignore missing key file
  }
}

export function resolvePlatformAsset(
  platform: string,
  arch: string,
  version: string
): { suffix: string; version: string; bundleName: string; assetName: string } {
  const platKey = `${platform}:${arch}`;
  const suffix = PLATFORM_MAP[platKey];
  if (!suffix) {
    throw new Error(
      `Unsupported platform/architecture "${platKey}". Supported: ${Object.keys(PLATFORM_MAP).join(', ')}.`
    );
  }
  const cleanVer = String(version).replace(/^v/i, '').trim();
  if (!cleanVer || !/^[0-9A-Za-z._-]+$/.test(cleanVer)) {
    throw new Error('Invalid target version string.');
  }
  const bundleName = `agent-live-explorer-v${cleanVer}-${suffix}`;
  return {
    suffix,
    version: cleanVer,
    bundleName,
    assetName: `${bundleName}.zip`,
  };
}

export function parseSha256Sums(text: string, fileName: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const [, hash, name] = match;
    if (name.trim() === fileName || path.basename(name.trim()) === fileName) {
      return hash.toLowerCase();
    }
  }
  return null;
}

export function verifySha256(buffer: Buffer | Uint8Array, expectedHex: string): string {
  const actual = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
  const expected = expectedHex.toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch: expected ${expected}, got ${actual}`);
  }
  return actual;
}

class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessDeniedError';
  }
}

async function downloadBuffer(url: string, accessKey: string): Promise<Buffer> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'agent-live-explorer-updater',
      Authorization: `Bearer ${accessKey}`,
    },
    redirect: 'follow',
  });
  if (res.status === 401 || res.status === 403) {
    throw new AccessDeniedError('Access key is invalid, expired, or revoked.');
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function cleanWindowsPsEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.PSModulePath;
  return env;
}

function extractZipArchive(zipPath: string, extractDir: string): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('tar.exe', ['-xf', zipPath, '-C', extractDir], { stdio: 'ignore' });
      return;
    } catch {
      // Fallback to 2-arg .NET ZipFile (works on both PS 5.1 and PS 7)
    }
    const zipEsc = zipPath.replace(/'/g, "''");
    const dirEsc = extractDir.replace(/'/g, "''");
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipEsc}', '${dirEsc}')`,
      ],
      { stdio: 'ignore', env: cleanWindowsPsEnv() }
    );
    return;
  }
  execFileSync('unzip', ['-q', zipPath, '-d', extractDir], { stdio: 'ignore' });
}

async function resolveExtractedRoot(extractDir: string, bundleName: string): Promise<string> {
  const nested = path.join(extractDir, bundleName);
  try {
    await fs.access(path.join(nested, 'orca-plugin.json'));
    return nested;
  } catch {
    return extractDir;
  }
}

function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function spawnDetachedInstaller(
  bundleRoot: string,
  tmpDir: string,
  logFilePath: string
): Promise<void> {
  await fs.mkdir(path.dirname(logFilePath), { recursive: true });
  if (process.platform === 'win32') {
    const runnerPath = path.join(tmpDir, 'run-update.ps1');
    const installScript = path.join(bundleRoot, 'scripts', 'install.ps1');
    const scriptBody = [
      'Start-Sleep -Milliseconds 600',
      'try {',
      `  "Y" | & '${psSingleQuote(installScript)}' --no-pause *> '${psSingleQuote(logFilePath)}'`,
      '} finally {',
      `  Remove-Item -LiteralPath '${psSingleQuote(tmpDir)}' -Recurse -Force -ErrorAction SilentlyContinue`,
      '}',
      '',
    ].join('\r\n');
    await fs.writeFile(runnerPath, scriptBody, 'utf8');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runnerPath],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: cleanWindowsPsEnv(),
      }
    );
    child.unref();
    return;
  }

  const runnerPath = path.join(tmpDir, 'run-update.sh');
  const installScript = path.join(bundleRoot, 'install.sh');
  await fs.chmod(installScript, 0o755);
  const scriptBody = [
    '#!/bin/sh',
    'sleep 1',
    `cleanup() { rm -rf ${shSingleQuote(tmpDir)}; }`,
    'trap cleanup EXIT',
    `sh ${shSingleQuote(installScript)} > ${shSingleQuote(logFilePath)} 2>&1`,
    '',
  ].join('\n');
  await fs.writeFile(runnerPath, scriptBody, { encoding: 'utf8', mode: 0o755 });
  const child = spawn('sh', [runnerPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

export type SelfUpdateOptions = {
  version: string;
  key?: string;
  gateUrl?: string;
  keyFilePath?: string;
  logFilePath?: string;
  platform?: string;
  arch?: string;
  extractArchive?: (zipPath: string, extractDir: string) => void;
  spawnInstaller?: (bundleRoot: string, tmpDir: string, logFilePath: string) => Promise<void>;
};

export async function runSelfUpdate(opts: SelfUpdateOptions): Promise<InstallUpdateResult> {
  const keyFilePath = opts.keyFilePath ?? getAccessKeyFilePath();
  const logFilePath = opts.logFilePath ?? getUpdateLogPath();
  const gateBase = (opts.gateUrl ?? DEFAULT_GATE_URL).trim().replace(/\/+$/, '');
  const resolvedKey = (opts.key?.trim() || (await loadSavedAccessKey(keyFilePath)) || '').trim();

  if (!resolvedKey) {
    return {
      ok: false,
      needKey: true,
      error: 'Enter your release access key to install updates.',
    };
  }

  let assetInfo: ReturnType<typeof resolvePlatformAsset>;
  try {
    assetInfo = resolvePlatformAsset(
      opts.platform ?? process.platform,
      opts.arch ?? process.arch,
      opts.version
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const baseUrl = `${gateBase}/v/${assetInfo.version}`;
  const sumsUrl = `${baseUrl}/SHA256SUMS.txt`;
  const zipUrl = `${baseUrl}/${assetInfo.assetName}`;

  let sumsBuf: Buffer;
  let zipBuf: Buffer;
  try {
    [sumsBuf, zipBuf] = await Promise.all([
      downloadBuffer(sumsUrl, resolvedKey),
      downloadBuffer(zipUrl, resolvedKey),
    ]);
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      await clearSavedAccessKey(keyFilePath);
      return {
        ok: false,
        needKey: true,
        error: err.message,
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const expectedHash = parseSha256Sums(sumsBuf.toString('utf8'), assetInfo.assetName);
  if (!expectedHash) {
    return {
      ok: false,
      error: `Checksum for ${assetInfo.assetName} missing in SHA256SUMS.txt`,
    };
  }

  try {
    verifySha256(zipBuf, expectedHash);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Persist key only after Gate returns 200 OK and SHA-256 verification succeeds.
  await saveAccessKey(resolvedKey, keyFilePath).catch(() => {});

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-self-update-'));
  try {
    const zipPath = path.join(tmpDir, assetInfo.assetName);
    const extractDir = path.join(tmpDir, 'extracted');
    await fs.mkdir(extractDir, { recursive: true });
    await fs.writeFile(zipPath, zipBuf);

    const doExtract = opts.extractArchive ?? extractZipArchive;
    doExtract(zipPath, extractDir);

    const bundleRoot = await resolveExtractedRoot(extractDir, assetInfo.bundleName);
    const doSpawn = opts.spawnInstaller ?? spawnDetachedInstaller;
    await doSpawn(bundleRoot, tmpDir, logFilePath);

    return {
      ok: true,
      installing: true,
      version: assetInfo.version,
      maskedKey: maskAccessKey(resolvedKey),
    };
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

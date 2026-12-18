#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const REPO_SLUG = 'LeLong0606/agent-live-explorer';
const DEFAULT_GATE_URL = 'https://ale-release-gate.lelong-06062002.workers.dev';

const PLATFORM_MAP = {
  'win32:x64': 'windows-x64',
  'darwin:arm64': 'macos-arm64',
  'darwin:x64': 'macos-x64',
  'linux:x64': 'linux-x64',
};

/**
 * Resolve the GitHub Release bundle name and `.zip` asset filename for the given OS/arch.
 * @param {string} platform
 * @param {string} arch
 * @param {string} version
 */
export function resolvePlatformAsset(platform, arch, version) {
  const key = `${platform}:${arch}`;
  const suffix = PLATFORM_MAP[key];
  if (!suffix) {
    throw new Error(
      `Unsupported platform/architecture "${key}". Supported: ${Object.keys(PLATFORM_MAP).join(', ')}.`
    );
  }
  const cleanVer = String(version).replace(/^v/i, '').trim();
  if (!cleanVer) {
    throw new Error('Version must be a non-empty semver string.');
  }
  const bundleName = `agent-live-explorer-v${cleanVer}-${suffix}`;
  return {
    suffix,
    version: cleanVer,
    bundleName,
    assetName: `${bundleName}.zip`,
  };
}

/**
 * Parse CLI flags for `npx agent-live-explorer`.
 * @param {string[]} argv
 * @param {string} defaultVersion
 */
export function parseCliArgs(argv, defaultVersion) {
  let help = false;
  let checkOnly = false;
  let uninstall = false;
  let version = String(defaultVersion).replace(/^v/i, '').trim();
  let orcaPath = null;
  let key = null;
  let gateUrl = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--check-only') {
      checkOnly = true;
    } else if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--version' || arg === '-v') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${arg}`);
      }
      version = next.replace(/^v/i, '').trim();
      i += 1;
    } else if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length).replace(/^v/i, '').trim();
    } else if (arg === '--orca-path') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --orca-path');
      }
      orcaPath = next;
      i += 1;
    } else if (arg.startsWith('--orca-path=')) {
      orcaPath = arg.slice('--orca-path='.length);
    } else if (arg === '--key') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --key');
      }
      key = next.trim();
      i += 1;
    } else if (arg.startsWith('--key=')) {
      key = arg.slice('--key='.length).trim();
    } else if (arg === '--gate-url') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --gate-url');
      }
      gateUrl = next.trim();
      i += 1;
    } else if (arg.startsWith('--gate-url=')) {
      gateUrl = arg.slice('--gate-url='.length).trim();
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  return { help, checkOnly, uninstall, version, orcaPath, key, gateUrl };
}

/**
 * Extract the expected SHA-256 hex digest for `fileName` from `SHA256SUMS.txt`.
 * @param {string} text
 * @param {string} fileName
 */
export function parseSha256Sums(text, fileName) {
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

/**
 * Verify a downloaded buffer against an expected SHA-256 hex digest.
 * @param {Buffer | Uint8Array} buffer
 * @param {string} expectedHex
 */
export function verifySha256(buffer, expectedHex) {
  const actual = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
  const expected = expectedHex.toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch: expected ${expected}, got ${actual}`);
  }
  return actual;
}

/**
 * Format CLI help output.
 * @param {string} version
 */
export function formatUsage(version) {
  return [
    `Agent Live Explorer v${version} — One-Click Orca IDE Installer`,
    '',
    'Usage:',
    '  npx agent-live-explorer [options]',
    '',
    'Options:',
    '  --key <code>         Access code for private release gate (or set ALE_ACCESS_KEY)',
    '  --gate-url <url>     Custom release gate Worker URL (or set ALE_GATE_URL)',
    '  --check-only         Check Orca IDE environment without installing',
    '  --orca-path <path>   Explicit Orca IDE directory or CLI binary path',
    '  --uninstall          Remove Agent Live Explorer from Orca IDE',
    '  --version <ver>      Install a specific release version (default: package version)',
    '  -h, --help           Show this help message',
  ].join('\n');
}

async function readPackageVersion() {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  return pkg.version;
}

async function resolveExtractedRoot(extractDir, bundleName) {
  const nested = path.join(extractDir, bundleName);
  try {
    await fs.access(path.join(nested, 'orca-plugin.json'));
    return nested;
  } catch {
    return extractDir;
  }
}

export function resolveDownloadBaseUrl(version, gateUrl = '') {
  const cleanGate = String(gateUrl || '').trim().replace(/\/+$/, '');
  if (cleanGate) {
    return `${cleanGate}/v/${version}`;
  }
  return `https://github.com/${REPO_SLUG}/releases/download/v${version}`;
}

async function resolveAccessKey(cliKey) {
  const direct = (cliKey || process.env.ALE_ACCESS_KEY || '').trim();
  if (direct) return direct;
  if (!process.stdin.isTTY) {
    throw new Error('Missing access code. Pass --key <code> or set ALE_ACCESS_KEY.');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('  Enter access code: ')).trim();
    if (!answer) {
      throw new Error('Access code cannot be empty.');
    }
    return answer;
  } finally {
    rl.close();
  }
}

export async function downloadBuffer(url, accessKey = null) {
  const headers = { 'User-Agent': 'agent-live-explorer-cli' };
  if (accessKey) {
    headers.Authorization = `Bearer ${accessKey}`;
  }
  const res = await fetch(url, {
    headers,
    redirect: 'follow',
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error('Access denied: invalid, expired, or revoked access code.');
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function cleanWindowsPsEnv() {
  const env = { ...process.env };
  delete env.PSModulePath;
  return env;
}

function extractZipWindows(zipPath, extractDir) {
  try {
    execFileSync('tar.exe', ['-xf', zipPath, '-C', extractDir], { stdio: 'inherit' });
    return;
  } catch {
    // Fallback to .NET ZipFile (2-arg overload works on both PS 5.1 and PS 7)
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
    { stdio: 'inherit', env: cleanWindowsPsEnv() }
  );
}

export async function main(argv = process.argv.slice(2)) {
  const pkgVersion = await readPackageVersion();
  const opts = parseCliArgs(argv, pkgVersion);

  if (opts.help) {
    console.log(formatUsage(pkgVersion));
    return;
  }

  const { suffix, version, bundleName, assetName } = resolvePlatformAsset(
    process.platform,
    process.arch,
    opts.version
  );

  const effectiveGateUrl = opts.gateUrl || process.env.ALE_GATE_URL || DEFAULT_GATE_URL;
  const baseUrl = resolveDownloadBaseUrl(version, effectiveGateUrl);
  const zipUrl = `${baseUrl}/${assetName}`;
  const sumsUrl = `${baseUrl}/SHA256SUMS.txt`;

  console.log(`Agent Live Explorer v${version} — One-Click Installer`);
  console.log(`  Platform : ${process.platform} (${process.arch} -> ${suffix})`);

  const accessKey = effectiveGateUrl ? await resolveAccessKey(opts.key) : opts.key;
  console.log(`  Fetching : ${zipUrl}`);

  const [sumsBuf, zipBuf] = await Promise.all([
    downloadBuffer(sumsUrl, accessKey),
    downloadBuffer(zipUrl, accessKey),
  ]);

  const expectedHash = parseSha256Sums(sumsBuf.toString('utf8'), assetName);
  if (!expectedHash) {
    throw new Error(`Could not find checksum for ${assetName} in SHA256SUMS.txt`);
  }
  verifySha256(zipBuf, expectedHash);
  console.log(`  Verified : SHA-256 (${expectedHash.slice(0, 12)}...)`);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-npx-'));
  try {
    const zipPath = path.join(tmpDir, assetName);
    const extractDir = path.join(tmpDir, 'extracted');
    await fs.mkdir(extractDir, { recursive: true });
    await fs.writeFile(zipPath, zipBuf);

    if (process.platform === 'win32') {
      extractZipWindows(zipPath, extractDir);
    } else {
      execFileSync('unzip', ['-q', zipPath, '-d', extractDir], { stdio: 'inherit' });
    }

    const bundleRoot = await resolveExtractedRoot(extractDir, bundleName);
    const forwarded = [];
    if (opts.checkOnly) forwarded.push('--check-only');
    if (opts.uninstall) forwarded.push('--uninstall');
    if (opts.orcaPath) forwarded.push('--orca-path', opts.orcaPath);

    let result;
    if (process.platform === 'win32') {
      const ps1Path = path.join(bundleRoot, 'scripts', 'install.ps1');
      result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path, '--no-pause', ...forwarded],
        { stdio: 'inherit', env: cleanWindowsPsEnv() }
      );
    } else {
      const shPath = path.join(bundleRoot, 'install.sh');
      await fs.chmod(shPath, 0o755);
      result = spawnSync('sh', [shPath, ...forwarded], { stdio: 'inherit' });
    }

    if (result.error) {
      throw result.error;
    }
    if (typeof result.status === 'number' && result.status !== 0) {
      process.exitCode = result.status;
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[agent-live-explorer] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

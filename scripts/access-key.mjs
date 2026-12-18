#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const WRANGLER_CONFIG = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'workers',
  'release-gate',
  'wrangler.toml'
);

/**
 * Generate a high-entropy access code formatted as `ALE-XXXX-XXXX-XXXX`.
 */
export function generateAccessCode() {
  const bytes = crypto.randomBytes(12);
  let chars = '';
  for (let i = 0; i < 12; i += 1) {
    chars += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `ALE-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function runWranglerKv(args) {
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  return execFileSync(
    npxBin,
    ['wrangler', 'kv', ...args, '--config', WRANGLER_CONFIG, '--binding', 'ACCESS_KEYS', '--remote'],
    { encoding: 'utf8', shell: process.platform === 'win32' }
  );
}

function putKvJson(code, record) {
  const tmpFile = path.join(os.tmpdir(), `ale-kv-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(record), 'utf8');
    runWranglerKv(['key', 'put', code, '--path', tmpFile]);
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup errors
    }
  }
}

function printHelp() {
  console.log(
    [
      'Agent Live Explorer — Cloudflare KV Access Key Manager',
      '',
      'Usage:',
      '  node scripts/access-key.mjs create --owner <email-or-name> [--days <n>]',
      '  node scripts/access-key.mjs revoke <code>',
      '  node scripts/access-key.mjs list',
    ].join('\n')
  );
}

function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'create') {
    let owner = '';
    let days = null;
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--owner' && argv[i + 1]) owner = argv[++i];
      else if (argv[i] === '--days' && argv[i + 1]) days = Number(argv[++i]);
    }
    if (!owner) {
      throw new Error('Missing --owner <email-or-name>');
    }
    const code = generateAccessCode();
    const now = Date.now();
    const record = {
      owner,
      createdAt: now,
      expiresAt: days && Number.isFinite(days) ? now + days * 86_400_000 : null,
      revoked: false,
    };
    putKvJson(code, record);
    console.log(`Created access code for ${owner}:`);
    console.log(`  ${code}`);
    if (record.expiresAt) {
      console.log(`  Expires: ${new Date(record.expiresAt).toISOString()}`);
    }
    return;
  }

  if (cmd === 'revoke') {
    const code = argv[1];
    if (!code) throw new Error('Missing <code>');
    let record = { owner: 'unknown', createdAt: Date.now(), expiresAt: null, revoked: true };
    try {
      const existing = runWranglerKv(['key', 'get', code]);
      if (existing.trim()) {
        record = { ...JSON.parse(existing), revoked: true };
      }
    } catch {
      // Key may not exist yet; still write revoked marker
    }
    putKvJson(code, record);
    console.log(`Revoked access code: ${code}`);
    return;
  }

  if (cmd === 'list') {
    process.stdout.write(runWranglerKv(['key', 'list']));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`[access-key] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

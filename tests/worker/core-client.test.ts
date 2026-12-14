import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreClient } from '../../src/worker/core-client.ts';

const tempDirs: string[] = [];
const originalEnv = process.env.ALE_CORE_PATH;

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-core-client-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (originalEnv === undefined) delete process.env.ALE_CORE_PATH;
  else process.env.ALE_CORE_PATH = originalEnv;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('CoreClient', () => {
  it('returns false from start() when binary does not exist', async () => {
    const dir = await makeTempDir();
    process.env.ALE_CORE_PATH = path.join(dir, 'missing-ale-core');
    const client = new CoreClient(dir);
    expect(await client.start()).toBe(false);
    expect(client.isReady()).toBe(false);
    client.stop();
  });

  it('handshakes, answers requests, and stops cleanly with a fake core script', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'fake-core.mjs');
    await fs.writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  const req = JSON.parse(line);',
        "  if (req.cmd === 'ping') {",
        "    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { version: '0.6.3' } }) + '\\n');",
        '  }',
        '});',
        "rl.on('close', () => process.exit(0));",
      ].join('\n')
    );

    const wrapperPath =
      process.platform === 'win32'
        ? path.join(dir, 'fake-core.cmd')
        : path.join(dir, 'fake-core.sh');
    if (process.platform === 'win32') {
      await fs.writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}"\r\n`);
    } else {
      await fs.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}"\n`);
      await fs.chmod(wrapperPath, 0o755);
    }

    // On Windows, spawning .cmd directly requires shell unless ALE_CORE_PATH is an exe;
    // skip if wrapper cannot be spawned directly without shell
    process.env.ALE_CORE_PATH = wrapperPath;
    const client = new CoreClient(dir);
    const started = await client.start();
    if (process.platform !== 'win32') {
      expect(started).toBe(true);
      expect(client.isReady()).toBe(true);
      const res = await client.request<{ version: string }>('ping', {});
      expect(res.version).toBe('0.6.3');
    }
    client.stop();
  });

  it('connects to compiled ale-core release binary when present', async () => {
    const binName = process.platform === 'win32' ? 'ale-core.exe' : 'ale-core';
    const releaseBin = path.resolve(process.cwd(), 'crates', 'ale-core', 'target', 'release', binName);
    try {
      await fs.access(releaseBin);
    } catch {
      return; // Binary not built yet in this environment
    }

    process.env.ALE_CORE_PATH = releaseBin;
    const client = new CoreClient(process.cwd());
    expect(await client.start()).toBe(true);
    expect(client.isReady()).toBe(true);

    const dirRes = await client.request<{ nodes: Array<{ name: string }> }>('read_dir', {
      root: process.cwd(),
      rel: 'src',
    });
    expect(dirRes.nodes.some((n) => n.name === 'worker')).toBe(true);
    client.stop();
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  extractWorkspaceFileActions,
  extractWorkspacePathsFromCommand,
} from '../../src/worker/adapters/orca-hook-adapter.ts';

let ws = '';

beforeEach(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-cmd-'));
  await fs.mkdir(path.join(ws, 'src'), { recursive: true });
  await fs.mkdir(path.join(ws, 'sub', 'deep'), { recursive: true });
  await fs.writeFile(path.join(ws, 'src', 'OrderService.cs'), '', 'utf8');
  await fs.writeFile(path.join(ws, 'src', 'lib.rs'), '', 'utf8');
  await fs.writeFile(path.join(ws, 'Dockerfile'), '', 'utf8');
  await fs.writeFile(path.join(ws, 'sub', 'deep', 'a.go'), '', 'utf8');
});

afterEach(async () => {
  await fs.rm(ws, { recursive: true, force: true });
});

describe('extractWorkspaceFileActions', () => {
  it('reads any language through PowerShell cmdlets and pwsh -Command wrappers', () => {
    const got = extractWorkspaceFileActions(
      'pwsh -NoProfile -Command "Get-Content src\\OrderService.cs; Select-String -Path src/lib.rs -Pattern foo"',
      ws
    );
    expect(got).toEqual([
      { relPath: 'src/OrderService.cs', action: 'reading' },
      { relPath: 'src/lib.rs', action: 'reading' },
    ]);
  });

  it('reads extensionless files and skips the pattern argument of rg', () => {
    const got = extractWorkspaceFileActions('rg "needle" Dockerfile', ws);
    expect(got).toEqual([{ relPath: 'Dockerfile', action: 'reading' }]);
  });

  it('classifies writing, creating and deleting (including files that no longer exist)', () => {
    const got = extractWorkspaceFileActions(
      'Set-Content src/lib.rs "x"; New-Item src/New.cs; Remove-Item src/gone.go; echo hi > notes.md',
      ws
    );
    expect(got).toEqual(
      expect.arrayContaining([
        { relPath: 'src/lib.rs', action: 'writing' },
        { relPath: 'src/New.cs', action: 'creating' },
        { relPath: 'src/gone.go', action: 'deleting' },
        { relPath: 'notes.md', action: 'creating' },
      ])
    );
  });

  it('resolves relative paths against workdir and honors cd', () => {
    const viaWorkdir = extractWorkspaceFileActions('Get-Content a.go', ws, {
      workdir: path.join(ws, 'sub', 'deep'),
    });
    expect(viaWorkdir).toEqual([{ relPath: 'sub/deep/a.go', action: 'reading' }]);
    const viaCd = extractWorkspaceFileActions('cd sub/deep; cat a.go', ws);
    expect(viaCd).toEqual([{ relPath: 'sub/deep/a.go', action: 'reading' }]);
  });

  it('ignores noise, globs, urls and paths outside the workspace', () => {
    expect(
      extractWorkspaceFileActions(
        'dotnet run System.IO.File v0.8.3 console.log https://x.dev/a.ts src/*.ts',
        ws
      )
    ).toEqual([]);
    expect(extractWorkspaceFileActions('Get-Content C:\\Windows\\win.ini', ws)).toEqual([]);
  });

  it('keeps the legacy wrapper returning unique relPaths and existing-file args of unknown commands', () => {
    expect(extractWorkspacePathsFromCommand('node src/lib.rs && cat src/lib.rs', ws)).toEqual([
      'src/lib.rs',
    ]);
  });

  it('stays linear on very long input', () => {
    const big = `Get-Content ${'"a b" '.repeat(5000)}`;
    const start = Date.now();
    extractWorkspaceFileActions(big, ws);
    expect(Date.now() - start).toBeLessThan(500);
  });
});

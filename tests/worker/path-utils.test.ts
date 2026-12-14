import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalizePath,
  clearCanonicalPathCache,
  isGuardedPath,
  isInsideWorkspace,
  isSecretPath,
  matchGlobPattern,
  normalizeWindowsPath,
  toWorkspaceRelative,
} from '../../src/worker/path-utils.ts';

describe('path-utils', () => {
  it('normalizes drive letter and slashes', () => {
    expect(normalizeWindowsPath('d:\\Workspaces\\sample-app\\src\\app.ts')).toBe(
      'D:/Workspaces/sample-app/src/app.ts'
    );
  });

  it('allows files strictly inside workspace (case-insensitive on Windows)', () => {
    expect(
      isInsideWorkspace('d:\\workspaces\\sample-app\\src\\index.ts', 'D:/Workspaces/sample-app')
    ).toBe(true);
    expect(
      toWorkspaceRelative('d:\\workspaces\\sample-app\\src\\index.ts', 'D:/Workspaces/sample-app')
    ).toBe('src/index.ts');
  });

  it('blocks traversal, sibling prefix collisions, and cross-drive paths', () => {
    expect(
      isInsideWorkspace(
        'D:\\Workspaces\\sample-app\\..\\OtherRepo\\a.ts',
        'D:/Workspaces/sample-app'
      )
    ).toBe(false);
    expect(
      isInsideWorkspace('D:\\Workspaces\\sample-app_2\\src\\a.ts', 'D:/Workspaces/sample-app')
    ).toBe(false);
    expect(isInsideWorkspace('C:\\Users\\dev\\.env', 'D:/Workspaces/sample-app')).toBe(false);
    expect(isInsideWorkspace('D:\\Workspaces\\sample-app', 'D:/Workspaces/sample-app')).toBe(false);
  });

  it('matches guarded and secret glob patterns', () => {
    expect(matchGlobPattern('.env.local', '.env*')).toBe(true);
    expect(matchGlobPattern('src/.env', '.env*')).toBe(true);
    expect(matchGlobPattern('db/migrations/001.sql', 'migrations/**')).toBe(false);
    expect(matchGlobPattern('migrations/001_init.sql', 'migrations/**')).toBe(true);
    expect(isGuardedPath('package.json', ['.env*', 'package.json'])).toBe(true);
    expect(isSecretPath('.env.production')).toBe(true);
    expect(isSecretPath('certs/server.key')).toBe(true);
    expect(isSecretPath('src/App.tsx')).toBe(false);
  });
});

describe('path-utils Windows canonicalization', () => {
  it('strips extended-length prefixes and converts Git-Bash drive paths', () => {
    expect(normalizeWindowsPath('\\\\?\\C:\\Users\\dev\\app\\a.ts')).toBe('C:/Users/dev/app/a.ts');
    expect(normalizeWindowsPath('//?/C:/Users/dev/app/a.ts')).toBe('C:/Users/dev/app/a.ts');
    expect(normalizeWindowsPath('/c/Users/dev/app/a.ts')).toBe('C:/Users/dev/app/a.ts');
    expect(normalizeWindowsPath('\\\\?\\UNC\\server\\share\\a.ts')).toBe('//server/share/a.ts');
  });

  it('matches a workspace through extended-length and Git-Bash spellings', () => {
    expect(toWorkspaceRelative('\\\\?\\C:\\Users\\dev\\app\\src\\a.ts', 'C:/Users/dev/app')).toBe(
      'src/a.ts'
    );
    expect(isInsideWorkspace('/c/Users/dev/app/src/a.ts', 'C:/Users/dev/app')).toBe(true);
  });

  it('canonicalizes existing and not-yet-existing paths and keeps sibling dirs apart', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-canon-'));
    try {
      const a = path.join(base, 'wt-a');
      const b = path.join(base, 'wt-b');
      await fs.mkdir(path.join(a, 'src'), { recursive: true });
      await fs.mkdir(b, { recursive: true });
      clearCanonicalPathCache();
      const existing = canonicalizePath(path.join(a, 'src'));
      expect(existing.toLowerCase()).toContain('wt-a/src');
      const missing = canonicalizePath(path.join(a, 'src', 'new', 'file.rs'));
      expect(missing.toLowerCase().endsWith('wt-a/src/new/file.rs')).toBe(true);
      expect(isInsideWorkspace(path.join(b, 'x.ts'), a)).toBe(false);
      expect(isInsideWorkspace(path.join(a, 'src', 'x.ts'), a)).toBe(true);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('resolves a directory junction to its real worktree', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-junction-'));
    try {
      const real = path.join(base, 'real-wt');
      const link = path.join(base, 'link-wt');
      await fs.mkdir(path.join(real, 'src'), { recursive: true });
      await fs.writeFile(path.join(real, 'src', 'a.ts'), '', 'utf8');
      try {
        await fs.symlink(real, link, 'junction');
      } catch {
        return; // junction creation not permitted in this environment
      }
      clearCanonicalPathCache();
      expect(toWorkspaceRelative(path.join(link, 'src', 'a.ts'), real)).toBe('src/a.ts');
      expect(isInsideWorkspace(path.join(real, 'src', 'a.ts'), link)).toBe(true);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});

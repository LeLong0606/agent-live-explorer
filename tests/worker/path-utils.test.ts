import { describe, expect, it } from 'vitest';
import {
  isGuardedPath,
  isInsideWorkspace,
  isSecretPath,
  matchGlobPattern,
  normalizeWindowsPath,
  toWorkspaceRelative,
} from '../../src/worker/path-utils.ts';

describe('path-utils', () => {
  it('normalizes drive letter and slashes', () => {
    expect(normalizeWindowsPath('f:\\Mod_antigravity\\src\\app.ts')).toBe(
      'F:/Mod_antigravity/src/app.ts'
    );
  });

  it('allows files strictly inside workspace (case-insensitive on Windows)', () => {
    expect(isInsideWorkspace('f:\\mod_antigravity\\src\\index.ts', 'F:/Mod_antigravity')).toBe(
      true
    );
    expect(toWorkspaceRelative('f:\\mod_antigravity\\src\\index.ts', 'F:/Mod_antigravity')).toBe(
      'src/index.ts'
    );
  });

  it('blocks traversal, sibling prefix collisions, and cross-drive paths', () => {
    expect(isInsideWorkspace('F:\\Mod_antigravity\\..\\OtherRepo\\a.ts', 'F:/Mod_antigravity')).toBe(
      false
    );
    expect(isInsideWorkspace('F:\\Mod_antigravity_2\\src\\a.ts', 'F:/Mod_antigravity')).toBe(false);
    expect(isInsideWorkspace('C:\\Users\\LONG\\.env', 'F:/Mod_antigravity')).toBe(false);
    expect(isInsideWorkspace('F:\\Mod_antigravity', 'F:/Mod_antigravity')).toBe(false);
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

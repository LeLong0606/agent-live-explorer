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

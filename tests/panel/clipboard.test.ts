import { describe, expect, it } from 'vitest';
import { formatAbsolutePath } from '../../src/panel/utils/clipboard.ts';

describe('formatAbsolutePath', () => {
  it('joins Windows workspaceRoot and POSIX relPath with backslashes', () => {
    expect(formatAbsolutePath('D:\\Workspaces\\sample-app\\', 'src/panel/App.tsx')).toBe(
      'D:\\Workspaces\\sample-app\\src\\panel\\App.tsx'
    );
    expect(formatAbsolutePath('C:/Users/dev/proj', 'web/src/index.ts')).toBe(
      'C:\\Users\\dev\\proj\\web\\src\\index.ts'
    );
  });

  it('joins POSIX workspaceRoot with forward slashes and falls back when null', () => {
    expect(formatAbsolutePath('/home/dev/repo/', 'src/index.ts')).toBe(
      '/home/dev/repo/src/index.ts'
    );
    expect(formatAbsolutePath(null, 'src/index.ts')).toBe('src/index.ts');
  });
});

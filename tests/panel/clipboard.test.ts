import { describe, expect, it } from 'vitest';
import { formatAbsolutePath } from '../../src/panel/utils/clipboard.ts';

describe('formatAbsolutePath', () => {
  it('joins Windows workspaceRoot and POSIX relPath with backslashes', () => {
    expect(formatAbsolutePath('F:\\Mod_antigravity\\', 'src/panel/App.tsx')).toBe(
      'F:\\Mod_antigravity\\src\\panel\\App.tsx'
    );
    expect(formatAbsolutePath('C:/Users/LONG/proj', 'web/src/index.ts')).toBe(
      'C:\\Users\\LONG\\proj\\web\\src\\index.ts'
    );
  });

  it('joins POSIX workspaceRoot with forward slashes and falls back when null', () => {
    expect(formatAbsolutePath('/home/dev/repo/', 'src/index.ts')).toBe(
      '/home/dev/repo/src/index.ts'
    );
    expect(formatAbsolutePath(null, 'src/index.ts')).toBe('src/index.ts');
  });
});

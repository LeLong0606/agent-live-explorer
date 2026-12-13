import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { parsePorcelainAndNumstat, readGitChanges } from '../../src/worker/git-changes.ts';

const execFileAsync = promisify(execFile);

describe('git-changes', () => {
  it('parses porcelain status and merges unstaged + staged numstat counts', () => {
    const porcelain = [
      ' M src/panel/App.tsx',
      'A  src/panel/utils/sound.ts',
      '?? src/new-file.ts',
      ' D src/old.ts',
    ].join('\n');
    const unstaged = '12\t3\tsrc/panel/App.tsx\n';
    const staged = '2\t1\tsrc/panel/App.tsx\n40\t0\tsrc/panel/utils/sound.ts\n';

    const changes = parsePorcelainAndNumstat(porcelain, unstaged, staged);
    expect(changes['src/panel/App.tsx']).toEqual({
      relPath: 'src/panel/App.tsx',
      status: 'M',
      added: 14,
      removed: 4,
    });
    expect(changes['src/panel/utils/sound.ts']).toEqual({
      relPath: 'src/panel/utils/sound.ts',
      status: 'A',
      added: 40,
      removed: 0,
    });
    expect(changes['src/new-file.ts']).toEqual({
      relPath: 'src/new-file.ts',
      status: '?',
      added: 0,
      removed: 0,
    });
    expect(changes['src/old.ts']?.status).toBe('D');
  });

  it('returns empty object for non-git directory and detects changes in a real git repo', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-gitc-'));
    try {
      expect(await readGitChanges(tmp)).toEqual({});

      await execFileAsync('git', ['init'], { cwd: tmp });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
      await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: tmp });

      const f1 = path.join(tmp, 'a.ts');
      await fs.writeFile(f1, 'const x = 1;\n', 'utf8');
      await execFileAsync('git', ['add', 'a.ts'], { cwd: tmp });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tmp });

      await fs.writeFile(f1, 'const x = 1;\nconst y = 2;\nconst z = 3;\n', 'utf8');
      await fs.writeFile(path.join(tmp, 'b.ts'), 'export {};\n', 'utf8');

      const changes = await readGitChanges(tmp);
      expect(changes['a.ts']).toEqual({
        relPath: 'a.ts',
        status: 'M',
        added: 2,
        removed: 0,
      });
      expect(changes['b.ts']?.status).toBe('?');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

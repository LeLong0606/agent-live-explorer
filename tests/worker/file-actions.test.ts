import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OrcaWorkerApi } from 'orca/worker';
import { describe, expect, it, vi } from 'vitest';
import { openFileInOrca, revertWorkspaceFile } from '../../src/worker/file-actions.ts';

const execFileAsync = promisify(execFile);

describe('file-actions', () => {
  it('blocks path traversal outside workspace for openFileInOrca and revertWorkspaceFile', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-fa-'));
    try {
      const mockOrca = {
        host: { call: vi.fn() },
      } as unknown as OrcaWorkerApi;

      const openRes = await openFileInOrca(mockOrca, 'ws-1', tmpRoot, '../outside.txt');
      expect(openRes.opened).toBe(false);
      expect(openRes.error).toContain('outside');

      const revRes = await revertWorkspaceFile(tmpRoot, '../outside.txt');
      expect(revRes.reverted).toBe(false);
      expect(revRes.error).toContain('outside');

      const gitRes = await revertWorkspaceFile(tmpRoot, '.git/config');
      expect(gitRes.reverted).toBe(false);
      expect(gitRes.error).toContain('Protected');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('calls orca editor.open for valid workspace paths', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-open-'));
    try {
      const callSpy = vi.fn().mockResolvedValue({ opened: true });
      const mockOrca = {
        host: { call: callSpy },
      } as unknown as OrcaWorkerApi;

      const res = await openFileInOrca(mockOrca, 'ws-1', tmpRoot, 'src/index.ts');
      expect(res.opened).toBe(true);
      expect(callSpy).toHaveBeenCalledWith('editor.open', {
        workspaceId: 'ws-1',
        path: path.resolve(tmpRoot, 'src/index.ts'),
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reverts a modified git-tracked file', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ale-git-'));
    try {
      await execFileAsync('git', ['init'], { cwd: tmpRoot });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRoot });
      await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: tmpRoot });

      const target = path.join(tmpRoot, 'hello.txt');
      await fs.writeFile(target, 'v1\n', 'utf8');
      await execFileAsync('git', ['add', 'hello.txt'], { cwd: tmpRoot });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tmpRoot });

      await fs.writeFile(target, 'v2-dirty\n', 'utf8');
      const res = await revertWorkspaceFile(tmpRoot, 'hello.txt');
      expect(res.reverted).toBe(true);

      const content = await fs.readFile(target, 'utf8');
      expect(content.trim()).toBe('v1');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

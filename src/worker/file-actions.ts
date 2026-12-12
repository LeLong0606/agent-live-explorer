import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OrcaWorkerApi } from 'orca/worker';
import { isInsideWorkspace, toWorkspaceRelative } from './path-utils.ts';

const execFileAsync = promisify(execFile);

export type FileOpenResult = {
  opened: boolean;
  error?: string;
};

export type FileRevertResult = {
  reverted: boolean;
  error?: string;
};

export async function openFileInOrca(
  orca: OrcaWorkerApi,
  workspaceId: string | null,
  workspaceRoot: string | null,
  relPath: string
): Promise<FileOpenResult> {
  if (!workspaceId || !workspaceRoot) {
    return { opened: false, error: 'No active workspace' };
  }

  const absPath = path.resolve(workspaceRoot, relPath);
  if (!isInsideWorkspace(absPath, workspaceRoot)) {
    return { opened: false, error: 'Path outside workspace' };
  }

  try {
    await orca.host.call('editor.open', {
      workspaceId,
      path: absPath,
    });
    return { opened: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { opened: false, error: message };
  }
}

export async function revertWorkspaceFile(
  workspaceRoot: string | null,
  relPath: string
): Promise<FileRevertResult> {
  if (!workspaceRoot) {
    return { reverted: false, error: 'No active workspace' };
  }

  const absPath = path.resolve(workspaceRoot, relPath);
  if (!isInsideWorkspace(absPath, workspaceRoot)) {
    return { reverted: false, error: 'Path outside workspace' };
  }

  const posixRel = toWorkspaceRelative(absPath, workspaceRoot);
  if (!posixRel || posixRel === '.git' || posixRel.startsWith('.git/')) {
    return { reverted: false, error: 'Protected git path' };
  }

  try {
    await execFileAsync('git', ['checkout', '--', posixRel], {
      cwd: workspaceRoot,
      windowsHide: true,
    });
    return { reverted: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { reverted: false, error: message };
  }
}

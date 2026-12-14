import fs from 'node:fs/promises';
import os from 'node:os';
import { canonicalizePath, normalizeWindowsPath } from '../path-utils.ts';

export const RETRYABLE_CODES = new Set(['EBUSY', 'EACCES']);
export const ACTIVE_TRANSCRIPT_WINDOW_MS = 10 * 60 * 1000;
export const TAIL_HYDRATE_BYTES = 64 * 1024;

export type WorkspaceAffinity = 'unknown' | 'match' | 'other';

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readRangeWithRetry(
  filePath: string,
  offset: number,
  length: number,
  retries = 2
): Promise<Buffer> {
  let attempt = 0;
  while (true) {
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(filePath, 'r');
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  }
}

export async function readTextWithRetry(filePath: string, retries = 2): Promise<string> {
  let attempt = 0;
  while (true) {
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    }
  }
}

export function isSharedSystemPath(rawPath: string): boolean {
  const norm = normalizeWindowsPath(rawPath).toLowerCase();
  const tmpNorm = normalizeWindowsPath(os.tmpdir()).toLowerCase();
  return (
    norm.includes('/.gemini/') ||
    norm.includes('/.agents/') ||
    norm.includes('/.claude/') ||
    norm.includes('/.codex/') ||
    norm.includes('/appdata/') ||
    (tmpNorm.length > 0 && norm.startsWith(tmpNorm))
  );
}

/**
 * Returns true if `candidatePath` equals `workspaceRoot` or lies strictly inside it.
 */
export function isPathInsideWorkspace(
  candidatePath: string | undefined,
  workspaceRoot: string | null
): boolean {
  if (!candidatePath || !workspaceRoot) return false;
  const normCand = canonicalizePath(candidatePath).replace(/\/+$/, '').toLowerCase();
  const normRoot = canonicalizePath(workspaceRoot).replace(/\/+$/, '').toLowerCase();
  if (!normCand || !normRoot) return false;
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

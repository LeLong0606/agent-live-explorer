import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { diffLines } from 'diff';
import type { DiffHunk, DiffPayload, FileActivityState, HunkLine } from '../shared/types.ts';
import type { CoreClient } from './core-client.ts';
import { detectLanguage } from '../shared/languages.ts';
import { isGuardedPath, isSecretPath } from './path-utils.ts';

const execFileAsync = promisify(execFile);

export const MAX_DIFF_FILE_BYTES = 500 * 1024; // 500 KB
const MAX_CACHE_ENTRIES = 30;

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export { detectLanguage };

export function computeFocusedDiff(
  oldText: string,
  newText: string,
  contextLines = 10
): { hunks: DiffHunk[]; added: number; removed: number } {
  const changes = diffLines(oldText, newText);
  const rawLines: Array<{
    type: 'context' | 'added' | 'removed';
    content: string;
    oldLineNumber: number | null;
    newLineNumber: number | null;
  }> = [];

  let oldLine = 1;
  let newLine = 1;
  let added = 0;
  let removed = 0;

  for (const part of changes) {
    const split = part.value.split(/\r?\n/);
    if (split.length > 0 && split[split.length - 1] === '') {
      split.pop();
    }
    for (const lineText of split) {
      if (part.added) {
        added += 1;
        rawLines.push({
          type: 'added',
          content: lineText,
          oldLineNumber: null,
          newLineNumber: newLine,
        });
        newLine += 1;
      } else if (part.removed) {
        removed += 1;
        rawLines.push({
          type: 'removed',
          content: lineText,
          oldLineNumber: oldLine,
          newLineNumber: null,
        });
        oldLine += 1;
      } else {
        rawLines.push({
          type: 'context',
          content: lineText,
          oldLineNumber: oldLine,
          newLineNumber: newLine,
        });
        oldLine += 1;
        newLine += 1;
      }
    }
  }

  // Find changed indices and merge overlapping context windows
  const windows: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (rawLines[i].type === 'context') continue;
    const start = Math.max(0, i - contextLines);
    const end = Math.min(rawLines.length - 1, i + contextLines);
    const prev = windows[windows.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      windows.push({ start, end });
    }
  }

  const hunks: DiffHunk[] = windows.map((w) => {
    const slice: HunkLine[] = rawLines.slice(w.start, w.end + 1);
    const firstOld = slice.find((l) => l.oldLineNumber !== null)?.oldLineNumber ?? 1;
    const firstNew = slice.find((l) => l.newLineNumber !== null)?.newLineNumber ?? 1;
    const oldCount = slice.filter((l) => l.oldLineNumber !== null).length;
    const newCount = slice.filter((l) => l.newLineNumber !== null).length;
    return {
      oldStart: firstOld,
      oldLines: oldCount,
      newStart: firstNew,
      newLines: newCount,
      lines: slice,
    };
  });

  return { hunks, added, removed };
}

export class DiffEngine {
  private readonly cache = new Map<string, string>();
  private readonly revealedPaths = new Set<string>();
  private coreClient: CoreClient | null = null;

  setCoreClient(client: CoreClient | null): void {
    this.coreClient = client;
  }

  revealPath(relPath: string): void {
    this.revealedPaths.add(relPath);
  }

  clearRevealed(): void {
    this.revealedPaths.clear();
  }

  async captureBaseline(workspaceRoot: string, relPath: string): Promise<void> {
    if (isSecretPath(relPath) && !this.revealedPaths.has(relPath)) return;
    if (this.cache.has(relPath)) return;

    const absPath = path.join(workspaceRoot, relPath);
    try {
      const stat = await fs.stat(absPath);
      if (stat.size > MAX_DIFF_FILE_BYTES) return;
      const buf = await fs.readFile(absPath);
      if (isBinaryBuffer(buf)) return;
      this.setCache(relPath, buf.toString('utf8'));
    } catch {
      // File may not exist yet (creating)
    }
  }

  private setCache(relPath: string, content: string): void {
    if (this.cache.has(relPath)) {
      this.cache.delete(relPath);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(relPath, content);
  }

  private async readGitHead(workspaceRoot: string, relPath: string): Promise<string | null> {
    const posixRel = relPath.replace(/\\/g, '/');
    try {
      const { stdout } = await execFileAsync('git', ['show', `HEAD:${posixRel}`], {
        cwd: workspaceRoot,
        maxBuffer: MAX_DIFF_FILE_BYTES,
        encoding: 'utf8',
      });
      return stdout;
    } catch {
      return null;
    }
  }

  async getDiff(
    workspaceRoot: string,
    relPath: string,
    mode: 'focused' | 'full',
    state: FileActivityState,
    guardedPatterns: string[]
  ): Promise<DiffPayload> {
    const isGuarded = isGuardedPath(relPath, guardedPatterns);
    const isSecret = isSecretPath(relPath);
    const language = detectLanguage(relPath);

    if (isSecret && !this.revealedPaths.has(relPath)) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: false,
        isTooLarge: false,
        isMasked: true,
        isGuarded: true,
        language,
      };
    }

    const absPath = path.join(workspaceRoot, relPath);
    let buf: Buffer;
    try {
      const stat = await fs.stat(absPath);
      if (stat.size > MAX_DIFF_FILE_BYTES) {
        return {
          relPath,
          state,
          added: 0,
          removed: 0,
          hunks: [],
          isBinary: false,
          isTooLarge: true,
          sizeBytes: stat.size,
          isMasked: false,
          isGuarded,
          language,
        };
      }
      buf = await fs.readFile(absPath);
    } catch (err) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: false,
        isTooLarge: false,
        isMasked: false,
        isGuarded,
        language,
        error: String(err),
      };
    }

    if (isBinaryBuffer(buf)) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: true,
        isTooLarge: false,
        sizeBytes: buf.length,
        isMasked: false,
        isGuarded,
        language: 'text',
      };
    }

    const newText = buf.toString('utf8');

    // Try Rust ale-core diff when ready (unless baseline is already cached in TS)
    if (this.coreClient?.isReady() && mode === 'focused' && !this.cache.has(relPath)) {
      try {
        const res = await this.coreClient.request<{
          tooLarge: boolean;
          isBinary: boolean;
          added: number;
          removed: number;
          hunks: DiffHunk[];
        }>('file_diff', { root: workspaceRoot, rel: relPath, newText });
        if (res && Array.isArray(res.hunks)) {
          return {
            relPath,
            state,
            added: res.added ?? 0,
            removed: res.removed ?? 0,
            hunks: res.hunks,
            isBinary: Boolean(res.isBinary),
            isTooLarge: Boolean(res.tooLarge),
            sizeBytes: buf.length,
            isMasked: false,
            isGuarded,
            language,
          };
        }
      } catch {
        // Fallback to JS diff below
      }
    }

    let oldText = this.cache.get(relPath);
    if (oldText === undefined) {
      const headText = await this.readGitHead(workspaceRoot, relPath);
      oldText = headText ?? '';
      if (headText !== null) {
        this.setCache(relPath, headText);
      }
    }

    const { hunks, added, removed } = computeFocusedDiff(oldText, newText, 10);

    return {
      relPath,
      state,
      added,
      removed,
      hunks,
      ...(mode === 'full' ? { fullContent: newText } : {}),
      isBinary: false,
      isTooLarge: false,
      sizeBytes: buf.length,
      isMasked: false,
      isGuarded,
      language,
    };
  }
}

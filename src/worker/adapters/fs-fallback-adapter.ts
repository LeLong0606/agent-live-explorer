import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import type { NormalizedToolEvent } from '../../shared/types.ts';
import { toWorkspaceRelative } from '../path-utils.ts';
import { IGNORED_DIR_NAMES } from '../workspace-tree.ts';

const IGNORED_DIRS = Array.from(IGNORED_DIR_NAMES, (dir) => `**/${dir}/**`);
const WATCH_MAX_DEPTH = 8;

export type TreeChangeCallback = (kind: 'add' | 'unlink' | 'addDir' | 'unlinkDir', relPath: string) => void;

export class FsFallbackAdapter {
  private watcher: FSWatcher | null = null;
  private gitMetaWatcher: FSWatcher | null = null;

  constructor(
    private workspaceRoot: string | null,
    private readonly onEvent: (ev: NormalizedToolEvent) => void,
    private readonly onTreeChange?: TreeChangeCallback,
    private readonly onGitMetaChange?: () => void
  ) {}

  start(): void {
    if (!this.workspaceRoot) return;
    this.stop();
    const root = this.workspaceRoot;

    this.watcher = chokidar.watch(root, {
      ignored: IGNORED_DIRS,
      ignoreInitial: true,
      persistent: true,
      depth: WATCH_MAX_DEPTH,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 30,
      },
    });
    this.watcher.on('error', () => {
      // Ignore EMFILE/EPERM/ENOSPC watcher errors so the worker stays healthy
    });

    const emitChange = (
      filePath: string,
      action: 'creating' | 'deleting' | 'recently_modified'
    ) => {
      const relPath = toWorkspaceRelative(filePath, root);
      if (!relPath) return;
      this.onEvent({
        kind: 'fs_change',
        toolName: 'fs_watch',
        filePath,
        relPath,
        action,
        timestamp: Date.now(),
        source: 'fs-watch',
      });
    };

    this.watcher.on('add', (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.('add', rel);
      emitChange(p, 'creating');
    });
    this.watcher.on('change', (p) => {
      emitChange(p, 'recently_modified');
    });
    this.watcher.on('unlink', (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.('unlink', rel);
      emitChange(p, 'deleting');
    });
    this.watcher.on('addDir', (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.('addDir', rel);
    });
    this.watcher.on('unlinkDir', (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.('unlinkDir', rel);
    });

    if (this.onGitMetaChange) {
      const gitTargets = [
        path.join(root, '.git', 'HEAD'),
        path.join(root, '.git', 'index'),
      ];
      this.gitMetaWatcher = chokidar.watch(gitTargets, {
        ignoreInitial: true,
        persistent: true,
        awaitWriteFinish: {
          stabilityThreshold: 120,
          pollInterval: 40,
        },
      });
      this.gitMetaWatcher.on('change', () => this.onGitMetaChange?.());
      this.gitMetaWatcher.on('add', () => this.onGitMetaChange?.());
      this.gitMetaWatcher.on('error', () => {
        // Non-git workspace — ignore silently
      });
    }
  }

  setWorkspaceRoot(nextRoot: string | null): void {
    if (nextRoot === this.workspaceRoot) return;
    this.stop();
    this.workspaceRoot = nextRoot;
    this.start();
  }

  stop(): void {
    if (this.watcher) {
      void this.watcher.close();
      this.watcher = null;
    }
    if (this.gitMetaWatcher) {
      void this.gitMetaWatcher.close();
      this.gitMetaWatcher = null;
    }
  }
}

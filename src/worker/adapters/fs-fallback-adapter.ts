import chokidar, { type FSWatcher } from 'chokidar';
import type { NormalizedToolEvent } from '../../shared/types.ts';
import { toWorkspaceRelative } from '../path-utils.ts';

const IGNORED_DIRS = [
  '**/.git/**',
  '**/node_modules/**',
  '**/dist/**',
  '**/.next/**',
  '**/.orca/**',
  '**/.venv/**',
  '**/venv/**',
  '**/__pycache__/**',
  '**/.pytest_cache/**',
];

export type TreeChangeCallback = (kind: 'add' | 'unlink' | 'addDir' | 'unlinkDir', relPath: string) => void;

export class FsFallbackAdapter {
  private watcher: FSWatcher | null = null;

  constructor(
    private workspaceRoot: string | null,
    private readonly onEvent: (ev: NormalizedToolEvent) => void,
    private readonly onTreeChange?: TreeChangeCallback
  ) {}

  start(): void {
    if (!this.workspaceRoot) return;
    this.stop();
    const root = this.workspaceRoot;

    this.watcher = chokidar.watch(root, {
      ignored: IGNORED_DIRS,
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 30,
      },
    });

    const emitChange = (filePath: string, action: 'creating' | 'recently_modified') => {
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
    });
    this.watcher.on('addDir', (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.('addDir', rel);
    });
    this.watcher.on('unlinkDir', (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.('unlinkDir', rel);
    });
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
  }
}

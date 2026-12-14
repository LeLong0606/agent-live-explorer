import type { OrcaWorkerApi } from 'orca/worker';
import type {
  ActivityLogsPage,
  AgentInfo,
  CodexDiagnostics,
  CommandWindowEntry,
  DeltaPanelEvent,
  DiffPayload,
  GitFileChange,
  PluginSettings,
  TimelineEvent,
  TokenMetrics,
  TreeNode,
  TreeScanMeta,
  UsageSummaryPayload,
  WorkspaceSnapshot,
} from '../shared/types.ts';
import type { DiffEngine } from './diff-engine.ts';
import type { FileStateMachine } from './state-machine.ts';

export type IpcBridgeDeps = {
  orca: OrcaWorkerApi;
  stateMachine: FileStateMachine;
  diffEngine: DiffEngine;
  getWorkspaceInfo: () => {
    workspaceRoot: string | null;
    workspaceName: string | null;
    branch: string | null;
    tree: TreeNode[];
    treeMeta?: TreeScanMeta;
  };
  refreshTree?: () => Promise<{ tree: TreeNode[]; treeMeta: TreeScanMeta }>;
  expandDir?: (
    relPath: string
  ) => Promise<{ relPath: string; children: TreeNode[]; error?: string }>;
  getSettings: () => PluginSettings;
  saveSettings: (next: Partial<PluginSettings>) => Promise<PluginSettings>;
  getAgents: () => AgentInfo[];
  getCommands: () => CommandWindowEntry[];
  getGitChanges?: () => Record<string, GitFileChange>;
  getTokenMetrics?: () => TokenMetrics;
  getTimeline?: () => TimelineEvent[];
  getCodexDiagnostics?: () => CodexDiagnostics;
  clearCompletedCommands: () => void;
  openInEditor?: (relPath: string) => Promise<{ opened: boolean; error?: string }>;
  revertFile?: (relPath: string) => Promise<{ reverted: boolean; error?: string }>;
  getUsageSummary?: () => Promise<UsageSummaryPayload | null>;
  queryActivityLogs?: (input: {
    project?: string;
    sessionId?: string;
    query?: string;
    cursorTs?: number;
    cursorId?: number;
    limit?: number;
  }) => Promise<ActivityLogsPage>;
  switchDataDir?: (input: {
    dataDir: string;
    migrate: boolean;
  }) => Promise<{ ok: boolean; dataDir: string; warning?: string | null; error?: string }>;
  coalesceMs?: number;
};

export class IpcBridge {
  private readonly coalesceMs: number;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTreeChanged = false;
  private disposables: Array<{ dispose(): void }> = [];

  constructor(private readonly deps: IpcBridgeDeps) {
    this.coalesceMs = deps.coalesceMs ?? 80;
  }

  registerHandlers(): void {
    const { orca, stateMachine, diffEngine, getWorkspaceInfo, getSettings, saveSettings } =
      this.deps;

    this.disposables.push(
      orca.panels.handle('ping', () => ({
        ok: true,
        workspaceRoot: getWorkspaceInfo().workspaceRoot,
      }))
    );

    this.disposables.push(
      orca.panels.handle('getSnapshot', (): WorkspaceSnapshot => {
        const info = getWorkspaceInfo();
        return {
          workspaceRoot: info.workspaceRoot,
          workspaceName: info.workspaceName,
          branch: info.branch,
          tree: info.tree,
          treeMeta: info.treeMeta,
          statuses: stateMachine.getStatuses(),
          fileStatuses: stateMachine.getStatusEntries(),
          gitChanges: this.deps.getGitChanges?.() ?? {},
          pinnedFiles: stateMachine.getPinnedFiles(),
          lastModifiedFile: stateMachine.getLastModifiedFile(),
          agents: this.deps.getAgents(),
          commands: this.deps.getCommands(),
          tokenMetrics: this.deps.getTokenMetrics?.() ?? {
            contextTokens: 0,
            latestCacheReadTokens: 0,
            cacheHitPct: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTurns: 0,
          },
          timeline: this.deps.getTimeline?.() ?? [],
          settings: getSettings(),
          codexDiagnostics: this.deps.getCodexDiagnostics?.(),
        };
      })
    );

    this.disposables.push(
      orca.panels.handle('refreshTree', async () => {
        if (this.deps.refreshTree) {
          return this.deps.refreshTree();
        }
        const info = getWorkspaceInfo();
        return {
          tree: info.tree,
          treeMeta: info.treeMeta ?? { truncated: false, scannedCount: info.tree.length },
        };
      })
    );

    this.disposables.push(
      orca.panels.handle('expandDir', async (input) => {
        if (!this.deps.expandDir) {
          return { relPath: input.relPath, children: [], error: 'Not supported' };
        }
        return this.deps.expandDir(input.relPath);
      })
    );

    this.disposables.push(
      orca.panels.handle('getFileDiff', async (input): Promise<DiffPayload> => {
        const info = getWorkspaceInfo();
        const root = info.workspaceRoot;
        if (!root) {
          return {
            relPath: input.relPath,
            state: 'idle',
            added: 0,
            removed: 0,
            hunks: [],
            isBinary: false,
            isTooLarge: false,
            isMasked: false,
            isGuarded: false,
            language: 'text',
            error: 'No active workspace',
          };
        }
        const entry = stateMachine.getStatuses()[input.relPath];
        return diffEngine.getDiff(
          root,
          input.relPath,
          input.mode,
          entry?.state ?? 'idle',
          getSettings().guardedPaths
        );
      })
    );

    this.disposables.push(
      orca.panels.handle('revealMaskedFile', (input) => {
        diffEngine.revealPath(input.relPath);
        return { ok: true };
      })
    );

    this.disposables.push(
      orca.panels.handle('updateSettings', async (input) => {
        const updated = await saveSettings(input);
        stateMachine.updateSettings(updated);
        this.scheduleDelta(false);
        return updated;
      })
    );

    this.disposables.push(
      orca.panels.handle('clearCompletedCommands', () => {
        this.deps.clearCompletedCommands();
        this.scheduleDelta(false);
        return { ok: true };
      })
    );

    this.disposables.push(
      orca.panels.handle('openInEditor', async (input) => {
        if (!this.deps.openInEditor) {
          return { opened: false, error: 'Not supported' };
        }
        return this.deps.openInEditor(input.path);
      })
    );

    this.disposables.push(
      orca.panels.handle('revertFile', async (input) => {
        if (!this.deps.revertFile) {
          return { reverted: false, error: 'Not supported' };
        }
        const res = await this.deps.revertFile(input.path);
        if (res.reverted) {
          this.scheduleDelta(true);
        }
        return res;
      })
    );

    this.disposables.push(
      orca.panels.handle('getUsageSummary', async () => {
        if (!this.deps.getUsageSummary) return null;
        return this.deps.getUsageSummary();
      })
    );

    this.disposables.push(
      orca.panels.handle('queryActivityLogs', async (input) => {
        if (!this.deps.queryActivityLogs) {
          return { rows: [], nextCursor: null };
        }
        return this.deps.queryActivityLogs(input ?? {});
      })
    );

    this.disposables.push(
      orca.panels.handle('switchDataDir', async (input) => {
        if (!this.deps.switchDataDir) {
          return { ok: false, dataDir: input.dataDir, error: 'Not supported' };
        }
        return this.deps.switchDataDir(input);
      })
    );
  }

  scheduleDelta(treeChanged = false): void {
    if (treeChanged) this.pendingTreeChanged = true;
    if (this.flushTimer) return;

    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, this.coalesceMs);
  }

  flushNow(): void {
    const { orca, stateMachine } = this.deps;
    const payload: DeltaPanelEvent = {
      statuses: stateMachine.getStatuses(),
          fileStatuses: stateMachine.getStatusEntries(),
      gitChanges: this.deps.getGitChanges?.() ?? {},
      pinnedFiles: stateMachine.getPinnedFiles(),
      lastModifiedFile: stateMachine.getLastModifiedFile(),
      agents: this.deps.getAgents(),
      commands: this.deps.getCommands(),
      tokenMetrics: this.deps.getTokenMetrics?.() ?? {
        contextTokens: 0,
        latestCacheReadTokens: 0,
        cacheHitPct: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTurns: 0,
      },
      timeline: this.deps.getTimeline?.() ?? [],
      codexDiagnostics: this.deps.getCodexDiagnostics?.(),
    };
    if (this.pendingTreeChanged) {
      payload.treeChanged = true;
      payload.treeMeta = this.deps.getWorkspaceInfo().treeMeta;
      this.pendingTreeChanged = false;
    }
    orca.panels.post('state:delta', payload);
  }

  notifyWorkspaceSwitched(): void {
    const { orca, stateMachine, getWorkspaceInfo, getSettings } = this.deps;
    const info = getWorkspaceInfo();
    const snapshot: WorkspaceSnapshot = {
      workspaceRoot: info.workspaceRoot,
      workspaceName: info.workspaceName,
      branch: info.branch,
      tree: [],
      treeMeta: info.treeMeta,
      statuses: stateMachine.getStatuses(),
          fileStatuses: stateMachine.getStatusEntries(),
      gitChanges: this.deps.getGitChanges?.() ?? {},
      pinnedFiles: stateMachine.getPinnedFiles(),
      lastModifiedFile: stateMachine.getLastModifiedFile(),
      agents: this.deps.getAgents(),
      commands: this.deps.getCommands(),
      tokenMetrics: this.deps.getTokenMetrics?.() ?? {
        contextTokens: 0,
        latestCacheReadTokens: 0,
        cacheHitPct: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTurns: 0,
      },
      timeline: this.deps.getTimeline?.() ?? [],
      settings: getSettings(),
      codexDiagnostics: this.deps.getCodexDiagnostics?.(),
    };
    orca.panels.post('workspace:switched', snapshot);
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
}

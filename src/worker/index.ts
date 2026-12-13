import type { OrcaWorkerApi } from 'orca/worker';
import type { JsonValue } from 'orca/host';
import {
  LEGACY_DEFAULT_CONTEXT_WARN_TOKENS,
  sanitizeCustomContextMax,
} from '../shared/model-context.ts';
import {
  DEFAULT_PLUGIN_SETTINGS,
  type GitFileChange,
  type NormalizedToolEvent,
  type PluginSettings,
  type TreeNode,
} from '../shared/types.ts';
import { FsFallbackAdapter } from './adapters/fs-fallback-adapter.ts';
import { OrcaHookAdapter } from './adapters/orca-hook-adapter.ts';
import { TranscriptTailer } from './adapters/transcript-tailer.ts';
import { CommandStore } from './command-store.ts';
import { DiffEngine } from './diff-engine.ts';
import { openFileInOrca, revertWorkspaceFile } from './file-actions.ts';
import { readGitChanges } from './git-changes.ts';
import { IpcBridge } from './ipc-bridge.ts';
import { isGuardedPath, normalizeWindowsPath } from './path-utils.ts';
import { FileStateMachine } from './state-machine.ts';
import { SmartNotifier, StatusBarUpdater } from './status-notifier.ts';
import { SubagentRegistry } from './subagent-registry.ts';
import { buildWorkspaceTree } from './workspace-tree.ts';

const SETTINGS_STORAGE_KEY = 'antigravity-live-explorer.settings';

let cleanupFn: (() => void) | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let workspaceId: string | null = null;
  let workspaceRoot: string | null = null;
  let workspaceName: string | null = null;
  let branch: string | null = null;
  let tree: TreeNode[] = [];
  let gitChanges: Record<string, GitFileChange> = {};
  let settings: PluginSettings = { ...DEFAULT_PLUGIN_SETTINGS };
  let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let gitRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let gitRefreshInFlight = false;

  try {
    const saved = await orca.storage.get(SETTINGS_STORAGE_KEY);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      const obj = saved as Record<string, unknown>;
      if (Array.isArray(obj.guardedPaths)) {
        settings.guardedPaths = obj.guardedPaths.filter(
          (x): x is string => typeof x === 'string'
        );
      }
      if (typeof obj.autoExpandActiveFolders === 'boolean') {
        settings.autoExpandActiveFolders = obj.autoExpandActiveFolders;
      }
      if (typeof obj.notificationsEnabled === 'boolean') {
        settings.notificationsEnabled = obj.notificationsEnabled;
      }
      if (typeof obj.soundEnabled === 'boolean') {
        settings.soundEnabled = obj.soundEnabled;
      }
      if (typeof obj.longRunThresholdSec === 'number' && Number.isFinite(obj.longRunThresholdSec)) {
        settings.longRunThresholdSec = obj.longRunThresholdSec;
      }
      if (obj.contextWarnMode === 'auto' || obj.contextWarnMode === 'manual') {
        settings.contextWarnMode = obj.contextWarnMode;
        if (typeof obj.contextWarnTokens === 'number' && Number.isFinite(obj.contextWarnTokens)) {
          settings.contextWarnTokens = obj.contextWarnTokens;
        }
      } else if (
        typeof obj.contextWarnTokens === 'number' &&
        Number.isFinite(obj.contextWarnTokens)
      ) {
        // Migrate legacy v0.4.1/v0.4.2 storage: untouched 160k default upgrades to Auto; custom picks stay Manual
        if (obj.contextWarnTokens === LEGACY_DEFAULT_CONTEXT_WARN_TOKENS) {
          settings.contextWarnMode = 'auto';
          settings.contextWarnTokens = DEFAULT_PLUGIN_SETTINGS.contextWarnTokens;
        } else {
          settings.contextWarnMode = 'manual';
          settings.contextWarnTokens = obj.contextWarnTokens;
        }
      }
      if ('customContextMaxTokens' in obj) {
        settings.customContextMaxTokens = sanitizeCustomContextMax(obj.customContextMaxTokens);
      }
    }
  } catch {
    // Use default settings
  }

  const diffEngine = new DiffEngine();
  const statusBarUpdater = new StatusBarUpdater(orca);
  const smartNotifier = new SmartNotifier(orca);
  statusBarUpdater.updateSettings(settings);
  smartNotifier.updateSettings(settings);
  let ipcBridge: IpcBridge | null = null;

  const subagentRegistry = new SubagentRegistry(8000, () => {
    ipcBridge?.scheduleDelta(false);
    syncStatusBar();
    const metrics = subagentRegistry.getTokenMetrics();
    void smartNotifier.checkContextThreshold(metrics.contextTokens, metrics.activeModel);
  });

  const commandStore = new CommandStore(30000, () => {
    ipcBridge?.scheduleDelta(false);
  });

  const stateMachine = new FileStateMachine({
    settings,
    onChange: () => {
      ipcBridge?.scheduleDelta(false);
      syncStatusBar();
    },
  });

  function syncStatusBar(): void {
    statusBarUpdater.schedule(
      subagentRegistry.getAgents(),
      subagentRegistry.getTokenMetrics(),
      stateMachine.getLastModifiedFile()
    );
  }

  const scheduleGitRefresh = () => {
    if (gitRefreshTimer) return;
    gitRefreshTimer = setTimeout(async () => {
      gitRefreshTimer = null;
      if (gitRefreshInFlight) return;
      gitRefreshInFlight = true;
      try {
        gitChanges = await readGitChanges(workspaceRoot);
        ipcBridge?.scheduleDelta(false);
      } finally {
        gitRefreshInFlight = false;
      }
    }, 400);
  };

  const handleEvent = (ev: NormalizedToolEvent) => {
    if (workspaceRoot && (ev.kind === 'tool_start' || ev.action === 'reading')) {
      void diffEngine.captureBaseline(workspaceRoot, ev.relPath);
    }
    if (ev.action !== 'reading' && isGuardedPath(ev.relPath, settings.guardedPaths)) {
      void smartNotifier.notifyGuardedPath(ev.relPath, ev.agentRole);
    }
    stateMachine.applyEvent(ev);
    if (ev.action !== 'reading') {
      scheduleGitRefresh();
    }
  };

  const scheduleTreeRefresh = () => {
    if (treeRefreshTimer) return;
    treeRefreshTimer = setTimeout(async () => {
      treeRefreshTimer = null;
      tree = await buildWorkspaceTree(workspaceRoot);
      ipcBridge?.scheduleDelta(true);
      scheduleGitRefresh();
    }, 150);
  };

  const fsAdapter = new FsFallbackAdapter(
    null,
    handleEvent,
    () => {
      scheduleTreeRefresh();
    },
    () => {
      scheduleGitRefresh();
    }
  );

  const hookAdapter = new OrcaHookAdapter(orca, () => workspaceRoot, handleEvent);
  const tailer = new TranscriptTailer({
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onError: (err) => {
      orca.log(`[antigravity-live-explorer] TranscriptTailer error: ${String(err)}`);
    },
  });

  ipcBridge = new IpcBridge({
    orca,
    stateMachine,
    diffEngine,
    getWorkspaceInfo: () => ({ workspaceRoot, workspaceName, branch, tree }),
    getSettings: () => settings,
    saveSettings: async (partial) => {
      const next: PluginSettings = { ...settings, ...partial };
      if ('customContextMaxTokens' in partial) {
        next.customContextMaxTokens = sanitizeCustomContextMax(partial.customContextMaxTokens);
      }
      settings = next;
      statusBarUpdater.updateSettings(settings);
      smartNotifier.updateSettings(settings);
      syncStatusBar();
      const metrics = subagentRegistry.getTokenMetrics();
      void smartNotifier.checkContextThreshold(metrics.contextTokens, metrics.activeModel);
      try {
        await orca.storage.set(SETTINGS_STORAGE_KEY, settings as unknown as JsonValue);
      } catch {
        // Ignore storage write failure
      }
      return settings;
    },
    getAgents: () => subagentRegistry.getAgents(),
    getCommands: () => commandStore.getCommands(),
    getGitChanges: () => gitChanges,
    getTokenMetrics: () => subagentRegistry.getTokenMetrics(),
    getTimeline: () => subagentRegistry.getTimeline(),
    clearCompletedCommands: () => commandStore.clearCompleted(),
    openInEditor: (relPath) => openFileInOrca(orca, workspaceId, workspaceRoot, relPath),
    revertFile: async (relPath) => {
      const res = await revertWorkspaceFile(workspaceRoot, relPath);
      if (res.reverted && workspaceRoot) {
        await diffEngine.captureBaseline(workspaceRoot, relPath);
        scheduleGitRefresh();
      }
      return res;
    },
  });

  ipcBridge.registerHandlers();
  hookAdapter.start();
  await tailer.start();

  const resolveActiveWorkspace = async (targetWorkspaceId?: string) => {
    try {
      const listRes = await orca.host.call('workspace.list');
      const workspaces = listRes.workspaces ?? [];
      let match = targetWorkspaceId
        ? workspaces.find((w) => w.id === targetWorkspaceId)
        : undefined;
      if (!match) {
        const ctx = await orca.host.call('workspace.readContext');
        if (ctx?.workspaceId) {
          match = workspaces.find((w) => w.id === ctx.workspaceId);
        }
      }
      if (!match) {
        match = workspaces.find((w) => !w.hostId || w.hostId === 'local') ?? workspaces[0];
      }

      const nextId = match?.id ?? null;
      const nextRoot = match?.path ? normalizeWindowsPath(match.path) : null;
      const nextName = match?.name ?? null;
      const nextBranch = match?.branch ?? null;

      workspaceId = nextId;
      if (nextRoot !== workspaceRoot) {
        workspaceRoot = nextRoot;
        workspaceName = nextName;
        branch = nextBranch;
        stateMachine.reset();
        subagentRegistry.reset();
        commandStore.reset();
        smartNotifier.resetWorkspace();
        diffEngine.clearRevealed();
        tree = await buildWorkspaceTree(workspaceRoot);
        gitChanges = await readGitChanges(workspaceRoot);
        await tailer.hydrateForWorkspace(workspaceRoot);
        fsAdapter.setWorkspaceRoot(workspaceRoot);
        syncStatusBar();
        ipcBridge?.notifyWorkspaceSwitched();
      } else {
        workspaceName = nextName;
        branch = nextBranch;
      }
    } catch (err) {
      orca.log(`[antigravity-live-explorer] Workspace resolve failed: ${String(err)}`);
    }
  };

  await resolveActiveWorkspace();
  syncStatusBar();

  const wsSub = orca.events.on('workspace.changed', (payload) => {
    void resolveActiveWorkspace(payload.context?.workspaceId);
  });

  const agentStatusSub = orca.events.on('agent.status.changed', (payload) => {
    void smartNotifier.onAgentStatusChanged(payload.state, payload.title);
  });

  cleanupFn = () => {
    wsSub.dispose();
    agentStatusSub.dispose();
    statusBarUpdater.dispose();
    hookAdapter.dispose();
    tailer.stop();
    fsAdapter.stop();
    if (treeRefreshTimer) clearTimeout(treeRefreshTimer);
    if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
    stateMachine.dispose();
    subagentRegistry.dispose();
    commandStore.dispose();
    ipcBridge?.dispose();
  };

  orca.log('[antigravity-live-explorer] Worker ready.');
}

export function deactivate(): void {
  cleanupFn?.();
  cleanupFn = null;
}

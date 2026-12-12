import type { OrcaWorkerApi } from 'orca/worker';
import type { JsonValue } from 'orca/host';
import {
  DEFAULT_PLUGIN_SETTINGS,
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
import { IpcBridge } from './ipc-bridge.ts';
import { NativePopupManager } from './native-popup-manager.ts';
import { isGuardedPath, isSecretPath, normalizeWindowsPath } from './path-utils.ts';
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
  let settings: PluginSettings = { ...DEFAULT_PLUGIN_SETTINGS };
  let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;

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
      if (typeof obj.nativePopupsEnabled === 'boolean') {
        settings.nativePopupsEnabled = obj.nativePopupsEnabled;
      }
      if (typeof obj.maxNativePopups === 'number') {
        settings.maxNativePopups = obj.maxNativePopups;
      }
    }
  } catch {
    // Use default settings
  }

  const diffEngine = new DiffEngine();
  const statusBarUpdater = new StatusBarUpdater(orca);
  const smartNotifier = new SmartNotifier(orca);
  let ipcBridge: IpcBridge | null = null;
  const lastPopupAt = new Map<string, number>();

  const popupManager = new NativePopupManager({
    enabled: settings.nativePopupsEnabled,
    maxWindows: settings.maxNativePopups,
    onError: (msg) => orca.log(`[antigravity-live-explorer] Popup: ${msg}`),
  });

  const subagentRegistry = new SubagentRegistry(8000, () => {
    ipcBridge?.scheduleDelta(false);
    syncStatusBar();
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

  const maybeSpawnCodePopup = async (ev: NormalizedToolEvent) => {
    if (!workspaceRoot || !settings.nativePopupsEnabled) return;
    if (ev.relPath.startsWith('.orca/')) return;
    const isMutating = ev.action === 'writing' || ev.action === 'creating' || ev.action === 'recently_modified';
    if (!isMutating || ev.kind === 'tool_start') return;

    const now = Date.now();
    const prev = lastPopupAt.get(ev.relPath) ?? 0;
    if (now - prev < 2000) return;
    lastPopupAt.set(ev.relPath, now);

    const isSecret = isSecretPath(ev.relPath);
    const isGuarded = isGuardedPath(ev.relPath, settings.guardedPaths);
    let lines: string[] = [];
    if (!isSecret) {
      const diff = await diffEngine.getDiff(
        workspaceRoot,
        ev.relPath,
        'focused',
        ev.action,
        settings.guardedPaths
      );
      lines = diff.hunks
        .flatMap((h) => h.lines)
        .filter((l) => l.type !== 'context')
        .map((l) => `${l.type === 'added' ? '+' : '-'} ${l.content}`);
      if (lines.length === 0 && ev.previewContent) {
        lines = ev.previewContent.split(/\r?\n/).slice(0, 35);
      }
    }

    popupManager.spawnCodePopup({
      relPath: ev.relPath,
      agentRole: ev.agentRole,
      agentModel: ev.agentModel,
      lines,
      isGuarded,
      isSecret,
    });
  };

  const handleEvent = (ev: NormalizedToolEvent) => {
    if (workspaceRoot && (ev.kind === 'tool_start' || ev.action === 'reading')) {
      void diffEngine.captureBaseline(workspaceRoot, ev.relPath);
    }
    if (ev.action !== 'reading' && isGuardedPath(ev.relPath, settings.guardedPaths)) {
      void smartNotifier.notifyGuardedPath(ev.relPath, ev.agentRole);
    }
    stateMachine.applyEvent(ev);
    void maybeSpawnCodePopup(ev);
  };

  const scheduleTreeRefresh = () => {
    if (treeRefreshTimer) return;
    treeRefreshTimer = setTimeout(async () => {
      treeRefreshTimer = null;
      tree = await buildWorkspaceTree(workspaceRoot);
      ipcBridge?.scheduleDelta(true);
    }, 150);
  };

  const fsAdapter = new FsFallbackAdapter(null, handleEvent, () => {
    scheduleTreeRefresh();
  });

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
      settings = { ...settings, ...partial };
      popupManager.updateConfig(settings.nativePopupsEnabled, settings.maxNativePopups);
      try {
        await orca.storage.set(SETTINGS_STORAGE_KEY, settings as unknown as JsonValue);
      } catch {
        // Ignore storage write failure
      }
      return settings;
    },
    getAgents: () => subagentRegistry.getAgents(),
    getCommands: () => commandStore.getCommands(),
    getTokenMetrics: () => subagentRegistry.getTokenMetrics(),
    getTimeline: () => subagentRegistry.getTimeline(),
    clearCompletedCommands: () => commandStore.clearCompleted(),
    killNativePopups: () => popupManager.killAll(),
    testNativePopup: () => popupManager.spawnTestPopup(),
    openInEditor: (relPath) => openFileInOrca(orca, workspaceId, workspaceRoot, relPath),
    revertFile: async (relPath) => {
      const res = await revertWorkspaceFile(workspaceRoot, relPath);
      if (res.reverted && workspaceRoot) {
        await diffEngine.captureBaseline(workspaceRoot, relPath);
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
        diffEngine.clearRevealed();
        tree = await buildWorkspaceTree(workspaceRoot);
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
    stateMachine.dispose();
    subagentRegistry.dispose();
    commandStore.dispose();
    ipcBridge?.dispose();
    popupManager.killAll();
  };

  orca.log('[antigravity-live-explorer] Worker ready.');
}

export function deactivate(): void {
  cleanupFn?.();
  cleanupFn = null;
}

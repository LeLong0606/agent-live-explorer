import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrcaWorkerApi } from 'orca/worker';
import type { JsonValue } from 'orca/host';
import {
  LEGACY_DEFAULT_CONTEXT_WARN_TOKENS,
  sanitizeCustomContextMax,
} from '../shared/model-context.ts';
import {
  DEFAULT_PLUGIN_SETTINGS,
  type AgentInfo,
  type AgentProvider,
  type CommandWindowEntry,
  type GitFileChange,
  type NormalizedToolEvent,
  type PluginSettings,
  type TreeNode,
  type TreeScanMeta,
} from '../shared/types.ts';
function formatLocalDay(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getProjectKey(workspaceRoot: string | null, workspaceName: string | null): string {
  return workspaceRoot ? normalizeWindowsPath(workspaceRoot) : workspaceName || 'default';
}

import { ClaudeCodeTailer } from './adapters/claude-code-tailer.ts';
import { CodexTailer } from './adapters/codex-tailer.ts';
import { FsFallbackAdapter } from './adapters/fs-fallback-adapter.ts';
import { OrcaHookAdapter } from './adapters/orca-hook-adapter.ts';
import { TranscriptTailer } from './adapters/transcript-tailer.ts';
import { CommandStore } from './command-store.ts';
import { CoreClient } from './core-client.ts';
import {
  detectSyncFolderWarning,
  getDefaultDataDir,
  resolveInitialDataDir,
  writeDataDirPointer,
} from './data-dir.ts';
import { DiffEngine } from './diff-engine.ts';
import { openFileInOrca, revertWorkspaceFile } from './file-actions.ts';
import { readGitChanges } from './git-changes.ts';
import { IpcBridge } from './ipc-bridge.ts';
import { isGuardedPath, normalizeWindowsPath } from './path-utils.ts';
import { FileStateMachine } from './state-machine.ts';
import { SmartNotifier, StatusBarUpdater } from './status-notifier.ts';
import { SubagentRegistry } from './subagent-registry.ts';
import {
  buildWorkspaceTreeDetailed,
  readDirectoryChildren,
  injectPathsIntoTree,
} from './workspace-tree.ts';

const SETTINGS_STORAGE_KEY = 'agent-live-explorer.settings';

let cleanupFn: (() => void) | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let workspaceId: string | null = null;
  let workspaceRoot: string | null = null;
  let workspaceName: string | null = null;
  let branch: string | null = null;
  let tree: TreeNode[] = [];
  let treeMeta: TreeScanMeta = { truncated: false, scannedCount: 0 };
  let treeScanSeq = 0;
  let gitChanges: Record<string, GitFileChange> = {};
  let settings: PluginSettings = { ...DEFAULT_PLUGIN_SETTINGS };
  let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let gitRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let gitRefreshInFlight = false;
  let gitRefreshQueued = false;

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
      if (obj.enabledProviders && typeof obj.enabledProviders === 'object' && !Array.isArray(obj.enabledProviders)) {
        const ep = obj.enabledProviders as Record<string, unknown>;
        settings.enabledProviders = {
          antigravity: typeof ep.antigravity === 'boolean' ? ep.antigravity : true,
          claudeCode: typeof ep.claudeCode === 'boolean' ? ep.claudeCode : true,
          codex: typeof ep.codex === 'boolean' ? ep.codex : true,
        };
      }
      if (typeof obj.customCodexPath === 'string' && obj.customCodexPath.trim()) {
        settings.customCodexPath = obj.customCodexPath.trim();
      }
      if (typeof obj.dataDir === 'string' && obj.dataDir.trim()) {
        settings.dataDir = obj.dataDir;
      }
      if (typeof obj.dailyBudgetUsd === 'number' && Number.isFinite(obj.dailyBudgetUsd)) {
        settings.dailyBudgetUsd = obj.dailyBudgetUsd;
      }
      if (typeof obj.monthlyBudgetUsd === 'number' && Number.isFinite(obj.monthlyBudgetUsd)) {
        settings.monthlyBudgetUsd = obj.monthlyBudgetUsd;
      }
      if (obj.customModelRates && typeof obj.customModelRates === 'object' && !Array.isArray(obj.customModelRates)) {
        settings.customModelRates = obj.customModelRates as PluginSettings['customModelRates'];
      }
    }
  } catch {
    // Use default settings
  }

  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const coreClient = new CoreClient(pluginRoot);
  const coreReady = await coreClient.start();
  orca.log(`[agent-live-explorer] ale-core ${coreReady ? 'active' : 'unavailable, using JS fallback'}`);

  let activeDataDir = resolveInitialDataDir(settings.dataDir);
  if (coreReady) {
    try {
      await coreClient.request('db_init', { dataDir: activeDataDir });
    } catch (err) {
      orca.log(`[agent-live-explorer] db_init failed: ${String(err)}`);
    }
  }

  const diffEngine = new DiffEngine();
  if (coreReady) {
    diffEngine.setCoreClient(coreClient);
  }
  const statusBarUpdater = new StatusBarUpdater(orca);
  const smartNotifier = new SmartNotifier(orca);
  statusBarUpdater.updateSettings(settings);
  smartNotifier.updateSettings(settings);
  let ipcBridge: IpcBridge | null = null;

  const subagentRegistry = new SubagentRegistry(
    8000,
    () => {
      ipcBridge?.scheduleDelta(false);
      syncStatusBar();
      const metrics = subagentRegistry.getTokenMetrics();
      void smartNotifier.checkContextThreshold(metrics.contextTokens, metrics.activeModel);

      if (coreClient.isReady()) {
        const proj = getProjectKey(workspaceRoot, workspaceName);
        for (const ag of subagentRegistry.getAgents()) {
          void coreClient
            .request('upsert_agent', {
              id: ag.id,
              project: proj,
              sessionId: ag.rootConvId ?? ag.id,
              role: ag.role,
              typeName: ag.typeName,
              provider: ag.provider ?? '',
              model: ag.model ?? '',
              color: ag.color,
              isMain: ag.isMain,
              status: ag.status,
              startedAt: ag.startedAt,
              updatedAt: ag.lastActivityAt,
              turns: ag.turns,
              filesTouched: ag.filesTouched,
              inputTokens: ag.inputTokens,
              outputTokens: ag.outputTokens,
              cacheReadTokens: ag.cacheReadTokens,
              lastThinking: ag.lastThinking ?? '',
            })
            .catch(() => {});
        }
      }
    },
    (ev) => {
      if (!coreClient.isReady()) return;
      const proj = getProjectKey(workspaceRoot, workspaceName);
      const dayStr = formatLocalDay(ev.timestamp);
      void coreClient
        .request('record_log', {
          sessionId: ev.rootConvId ?? ev.agentId,
          project: proj,
          kind: ev.kind,
          day: dayStr,
          ts: ev.timestamp,
          payload: ev.title,
          agentId: ev.agentId,
          agentRole: ev.agentRole,
          agentColor: ev.agentColor,
          title: ev.title,
          detail: ev.detail ?? '',
        })
        .catch(() => {});
    }
  );

  const commandStore = new CommandStore(
    30000,
    () => {
      ipcBridge?.scheduleDelta(false);
    },
    (cmd) => {
      if (!coreClient.isReady()) return;
      const proj = getProjectKey(workspaceRoot, workspaceName);
      void coreClient
        .request('upsert_command', {
          id: cmd.id,
          sessionId: cmd.rootConvId ?? cmd.agentId,
          agentId: cmd.agentId,
          project: proj,
          commandLine: cmd.commandLine,
          toolSummary: cmd.toolSummary,
          status: cmd.status,
          exitCode: cmd.exitCode,
          outputPreview: cmd.outputPreview,
          startedAt: cmd.startedAt,
          finishedAt: cmd.finishedAt,
        })
        .catch(() => {});
    }
  );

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

  const fetchGitChanges = async (root: string | null): Promise<Record<string, GitFileChange>> => {
    if (!root) return {};
    if (coreClient.isReady()) {
      try {
        const res = await coreClient.request<{ changes?: Record<string, GitFileChange> }>(
          'git_status',
          { root }
        );
        if (res?.changes) return res.changes;
      } catch {
        // Fallback to git CLI
      }
    }
    return readGitChanges(root);
  };

  const runGitRefresh = async () => {
    if (gitRefreshInFlight) {
      gitRefreshQueued = true;
      return;
    }
    gitRefreshInFlight = true;
    try {
      gitChanges = await fetchGitChanges(workspaceRoot);
      ipcBridge?.scheduleDelta(false);
    } finally {
      gitRefreshInFlight = false;
      if (gitRefreshQueued) {
        gitRefreshQueued = false;
        void runGitRefresh();
      }
    }
  };

  const scheduleGitRefresh = () => {
    if (gitRefreshInFlight) {
      gitRefreshQueued = true;
      return;
    }
    if (gitRefreshTimer) return;
    gitRefreshTimer = setTimeout(() => {
      gitRefreshTimer = null;
      void runGitRefresh();
    }, 400);
  };

  const recentHookEvents = new Map<string, { source: NormalizedToolEvent['source']; at: number }>();

  const handleEvent = (ev: NormalizedToolEvent) => {
    if (!ev.rootConvId) {
      const resolvedRoot = subagentRegistry.getRootConvId(ev.agentId);
      if (resolvedRoot) ev.rootConvId = resolvedRoot;
    }
    const now = Date.now();
    // Only suppress duplicate events of the same kind (or noisy fs_change right after an authoritative tool event)
    // Never drop tool_end after tool_start across sources so stateMachine and agentModel always resolve cleanly
    if (ev.kind === 'fs_change') {
      const startKey = `${ev.relPath}|${ev.action}|tool_start`;
      const endKey = `${ev.relPath}|${ev.action}|tool_end`;
      const prevStart = recentHookEvents.get(startKey);
      const prevEnd = recentHookEvents.get(endKey);
      if (
        (prevStart && now - prevStart.at < 400) ||
        (prevEnd && now - prevEnd.at < 400)
      ) {
        return;
      }
    } else {
      const dedupKey = `${ev.relPath}|${ev.action}|${ev.kind}`;
      const prev = recentHookEvents.get(dedupKey);
      if (prev && prev.source !== ev.source && now - prev.at < 400) {
        return;
      }
      recentHookEvents.set(dedupKey, { source: ev.source, at: now });
      if (recentHookEvents.size > 160) {
        recentHookEvents.clear();
      }
    }

    if (workspaceRoot && (ev.kind === 'tool_start' || ev.action === 'reading')) {
      void diffEngine.captureBaseline(workspaceRoot, ev.relPath);
    }
    if (ev.action !== 'reading' && isGuardedPath(ev.relPath, settings.guardedPaths)) {
      void smartNotifier.notifyGuardedPath(ev.relPath, ev.agentRole);
    }
    stateMachine.applyEvent(ev);
    if (treeMeta.truncated && ev.relPath) {
      tree = injectPathsIntoTree(tree, [ev.relPath]);
      ipcBridge?.scheduleDelta(true);
    }
    if (ev.action !== 'reading') {
      scheduleGitRefresh();
    }
    if (coreClient.isReady() && ev.kind !== 'tool_start') {
      const nowMs = ev.timestamp || Date.now();
      const dayStr = formatLocalDay(nowMs);
      const proj = getProjectKey(workspaceRoot, workspaceName);
      void coreClient
        .request('record_log', {
          sessionId: ev.rootConvId ?? (ev.agentId || 'main'),
          project: proj,
          kind: `${ev.source}:${ev.toolName}`,
          day: dayStr,
          ts: nowMs,
          payload: `${ev.action} ${ev.relPath}`,
        })
        .catch(() => {});
    }
  };

  const collectPinnedTreePaths = (): string[] => {
    const extra = new Set<string>();
    for (const relPath of Object.keys(stateMachine.getStatuses())) {
      extra.add(relPath);
    }
    for (const relPath of Object.keys(gitChanges)) {
      extra.add(relPath);
    }
    return Array.from(extra);
  };

  const rebuildTree = async (
    targetRoot: string | null
  ): Promise<{ tree: TreeNode[]; treeMeta: TreeScanMeta }> => {
    const seq = ++treeScanSeq;
    let scanned: { nodes: TreeNode[]; meta: TreeScanMeta } | null = null;
    if (targetRoot && coreClient.isReady()) {
      try {
        const res = await coreClient.request<{ nodes?: TreeNode[] }>('read_dir', {
          root: targetRoot,
          rel: '',
        });
        if (Array.isArray(res?.nodes)) {
          scanned = {
            nodes: res.nodes,
            meta: { truncated: false, scannedCount: res.nodes.length },
          };
        }
      } catch {
        // Fallback to JS scan
      }
    }
    if (!scanned) {
      scanned = await buildWorkspaceTreeDetailed(targetRoot);
    }
    if (seq !== treeScanSeq || targetRoot !== workspaceRoot) {
      return { tree, treeMeta };
    }
    const mergedNodes = injectPathsIntoTree(scanned.nodes, collectPinnedTreePaths());
    tree = mergedNodes;
    treeMeta = scanned.meta;
    return { tree, treeMeta };
  };

  const scheduleTreeRefresh = () => {
    if (treeRefreshTimer) return;
    treeRefreshTimer = setTimeout(async () => {
      treeRefreshTimer = null;
      await rebuildTree(workspaceRoot);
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

  const isProviderEnabled = (provider?: AgentProvider): boolean => {
    if (provider === 'antigravity') return settings.enabledProviders.antigravity;
    if (provider === 'claude-code') return settings.enabledProviders.claudeCode;
    if (provider === 'codex') return settings.enabledProviders.codex;
    return true;
  };

  const hookAdapter = new OrcaHookAdapter(
    orca,
    () => workspaceRoot,
    handleEvent,
    isProviderEnabled
  );
  const tailer = new TranscriptTailer({
    isEnabled: () => settings.enabledProviders.antigravity,
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onError: (err) => {
      orca.log(`[agent-live-explorer] Antigravity tailer error: ${String(err)}`);
    },
  });
  const claudeTailer = new ClaudeCodeTailer({
    isEnabled: () => settings.enabledProviders.claudeCode,
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onUsageTurn: (turn) => {
      if (!coreClient.isReady()) return;
      const proj = getProjectKey(workspaceRoot, workspaceName);
      void coreClient
        .request('record_usage', {
          sessionId: turn.sessionId,
          requestId: turn.requestId,
          messageId: turn.messageId,
          project: proj,
          model: turn.model,
          day: formatLocalDay(turn.ts),
          ts: turn.ts,
          tokensIn: turn.tokensIn,
          tokensOut: turn.tokensOut,
          cacheWrite5m: turn.cacheWrite5m,
          cacheWrite1h: turn.cacheWrite1h,
          cacheRead: turn.cacheRead,
          customRates: settings.customModelRates ?? {},
        })
        .catch(() => {});
    },
    onError: (err) => {
      orca.log(`[agent-live-explorer] Claude Code tailer error: ${String(err)}`);
    },
  });
  const codexTailer = new CodexTailer({
    isEnabled: () => settings.enabledProviders.codex,
    getCustomCodexPath: () => settings.customCodexPath,
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onError: (err) => {
      orca.log(`[agent-live-explorer] Codex tailer error: ${String(err)}`);
    },
  });

  ipcBridge = new IpcBridge({
    orca,
    stateMachine,
    diffEngine,
    getWorkspaceInfo: () => ({ workspaceRoot, workspaceName, branch, tree, treeMeta }),
    refreshTree: async () => {
      const res = await rebuildTree(workspaceRoot);
      ipcBridge?.scheduleDelta(true);
      return res;
    },
    expandDir: async (relPath) => {
      if (!workspaceRoot) return { relPath, children: [], error: 'No active workspace' };
      try {
        if (coreClient.isReady()) {
          try {
            const res = await coreClient.request<{ nodes?: TreeNode[] }>('read_dir', {
              root: workspaceRoot,
              rel: relPath,
            });
            if (Array.isArray(res?.nodes)) {
              return { relPath, children: res.nodes };
            }
          } catch {
            // Fallback to JS readDirectoryChildren
          }
        }
        return { relPath, children: await readDirectoryChildren(workspaceRoot, relPath) };
      } catch (err) {
        return {
          relPath,
          children: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    getSettings: () => settings,
    saveSettings: async (partial) => {
      const prevProviders = settings.enabledProviders;
      const prevCodexPath = settings.customCodexPath;
      const next: PluginSettings = {
        ...settings,
        ...partial,
        enabledProviders: {
          ...settings.enabledProviders,
          ...(partial.enabledProviders ?? {}),
        },
      };
      if ('customCodexPath' in partial) {
        const trimmed = typeof partial.customCodexPath === 'string' ? partial.customCodexPath.trim() : '';
        next.customCodexPath = trimmed || undefined;
      }
      if ('customContextMaxTokens' in partial) {
        next.customContextMaxTokens = sanitizeCustomContextMax(partial.customContextMaxTokens);
      }
      settings = next;
      statusBarUpdater.updateSettings(settings);
      smartNotifier.updateSettings(settings);
      syncStatusBar();
      const metrics = subagentRegistry.getTokenMetrics();
      void smartNotifier.checkContextThreshold(metrics.contextTokens, metrics.activeModel);

      if (prevCodexPath !== next.customCodexPath) {
        await codexTailer.clearAndRehydrate(workspaceRoot);
      } else if (workspaceRoot) {
        // Immediately hydrate active transcripts for any CLI provider toggled back ON
        if (!prevProviders.antigravity && next.enabledProviders.antigravity) {
          void tailer.hydrateForWorkspace(workspaceRoot);
        }
        if (!prevProviders.claudeCode && next.enabledProviders.claudeCode) {
          void claudeTailer.hydrateForWorkspace(workspaceRoot);
        }
        if (!prevProviders.codex && next.enabledProviders.codex) {
          void codexTailer.hydrateForWorkspace(workspaceRoot);
        }
      }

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
    getCodexDiagnostics: () => codexTailer.getDiagnostics(),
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
    getUsageSummary: async () => {
      if (!coreClient.isReady()) return null;
      try {
        return await coreClient.request('query_summary', {
          today: formatLocalDay(Date.now()),
        });
      } catch {
        return null;
      }
    },
    queryActivityLogs: async (input) => {
      if (!coreClient.isReady()) return { rows: [], nextCursor: null };
      try {
        return await coreClient.request('query_logs', {
          // Default to the current workspace so history search never crosses projects
          project: input.project || getProjectKey(workspaceRoot, workspaceName),
          sessionId: input.sessionId ?? '',
          query: input.query ?? '',
          cursorTs: input.cursorTs,
          cursorId: input.cursorId,
          limit: input.limit ?? 50,
        });
      } catch {
        return { rows: [], nextCursor: null };
      }
    },
    switchDataDir: async ({ dataDir, migrate }) => {
      const target = dataDir.trim();
      if (!target) return { ok: false, dataDir: activeDataDir, error: 'Empty data directory' };
      const warning = detectSyncFolderWarning(target);
      if (coreClient.isReady()) {
        try {
          await coreClient.request('switch_data_dir', { dataDir: target, migrate });
        } catch (err) {
          return {
            ok: false,
            dataDir: activeDataDir,
            warning,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
      activeDataDir = target;
      settings = { ...settings, dataDir: target };
      writeDataDirPointer(target);
      try {
        await orca.storage.set(SETTINGS_STORAGE_KEY, settings as unknown as JsonValue);
      } catch {
        // Ignore storage write failure
      }
      return { ok: true, dataDir: target, warning };
    },
  });

  ipcBridge.registerHandlers();
  hookAdapter.start();
  await Promise.all([tailer.start(), claudeTailer.start(), codexTailer.start()]);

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
        gitChanges = await fetchGitChanges(workspaceRoot);
        await rebuildTree(workspaceRoot);

        // Restore ONLY the most recent conversation of this exact project from the local DB
        // (agents shown idle + commands + timeline, all tagged with its rootConvId).
        if (coreClient.isReady() && workspaceRoot) {
          const proj = getProjectKey(workspaceRoot, workspaceName);
          try {
            const latest = await coreClient.request<{ sessionId?: string | null }>(
              'query_latest_session',
              { project: proj }
            );
            const sessionId = latest?.sessionId;
            if (sessionId) {
              type RestoredAgentRow = Partial<AgentInfo> & { id: string; sessionId?: string };
              type RestoredCommandRow = {
                id: string;
                sessionId?: string;
                agentId: string;
                commandLine: string;
                toolSummary: string;
                status: 'running' | 'done' | 'error';
                exitCode: number | null;
                outputPreview: string;
                startedAt: number;
                finishedAt: number | null;
              };
              type RestoredLogRow = {
                id: number;
                kind: string;
                ts: number;
                payload: string;
                agentId: string;
                agentRole: string;
                agentColor: string;
                title: string;
                detail: string;
              };
              const [agRes, cmdRes, logRes] = await Promise.all([
                coreClient.request<{ rows?: RestoredAgentRow[] }>('query_agents', {
                  project: proj,
                  sessionId,
                  limit: 30,
                }),
                coreClient.request<{ rows?: RestoredCommandRow[] }>('query_commands', {
                  project: proj,
                  sessionId,
                  limit: 25,
                }),
                coreClient.request<{ rows?: RestoredLogRow[] }>('query_logs', {
                  project: proj,
                  sessionId,
                  limit: 50,
                }),
              ]);
              const agentRows = Array.isArray(agRes?.rows) ? agRes.rows : [];
              const agentById = new Map(agentRows.map((a) => [a.id, a]));
              if (agentRows.length > 0) {
                subagentRegistry.hydrateAgents(
                  agentRows.map((a) => ({ ...a, rootConvId: sessionId }))
                );
              }
              if (Array.isArray(cmdRes?.rows)) {
                commandStore.hydrateCommands(
                  cmdRes.rows.map((c) => {
                    const owner = agentById.get(c.agentId);
                    return {
                      id: c.id,
                      rootConvId: sessionId,
                      agentId: c.agentId,
                      agentRole: owner?.role ?? 'Agent',
                      ...(owner?.model ? { agentModel: owner.model } : {}),
                      agentColor: owner?.color ?? '#f59e0b',
                      commandLine: c.commandLine,
                      toolSummary: c.toolSummary,
                      status: c.status,
                      exitCode: c.exitCode,
                      outputPreview: c.outputPreview,
                      startedAt: c.startedAt,
                      finishedAt: c.finishedAt,
                    };
                  })
                );
              }
              if (Array.isArray(logRes?.rows)) {
                const tl = logRes.rows
                  .filter(
                    (r) =>
                      r.kind === 'file' ||
                      r.kind === 'tool' ||
                      r.kind === 'thinking' ||
                      r.kind === 'status'
                  )
                  .map((r) => ({
                    id: `db-${r.id}`,
                    timestamp: r.ts,
                    agentId: r.agentId || 'main',
                    agentRole: r.agentRole || 'Agent',
                    agentColor: r.agentColor || '#f59e0b',
                    rootConvId: sessionId,
                    kind: r.kind as 'file' | 'tool' | 'thinking' | 'status',
                    title: r.title || r.payload,
                    ...(r.detail ? { detail: r.detail } : {}),
                  }));
                subagentRegistry.hydrateTimeline(tl);
              }
            }
          } catch {
            // Non-fatal hydration failure
          }
        }
        await Promise.all([
          tailer.hydrateForWorkspace(workspaceRoot),
          claudeTailer.hydrateForWorkspace(workspaceRoot),
          codexTailer.hydrateForWorkspace(workspaceRoot),
        ]);
        if (treeMeta.truncated) {
          tree = injectPathsIntoTree(tree, collectPinnedTreePaths());
        }
        if (coreClient.isReady() && workspaceRoot) {
          void coreClient.request('watch', { root: workspaceRoot }).catch(() => {
            fsAdapter.setWorkspaceRoot(workspaceRoot);
          });
        } else {
          fsAdapter.setWorkspaceRoot(workspaceRoot);
        }
        syncStatusBar();
        ipcBridge?.notifyWorkspaceSwitched();
      } else {
        workspaceName = nextName;
        branch = nextBranch;
      }
    } catch (err) {
      orca.log(`[agent-live-explorer] Workspace resolve failed: ${String(err)}`);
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

  const unsubCoreEvents = coreClient.onEvent((event, data) => {
    if (event === 'rescan') {
      scheduleTreeRefresh();
      scheduleGitRefresh();
      return;
    }
    if (event === 'fs' && data && typeof data === 'object') {
      const d = data as { kind?: string; relPath?: string };
      if (!d.relPath || !workspaceRoot) return;
      scheduleTreeRefresh();
      handleEvent({
        kind: 'fs_change',
        toolName: 'ale_core_watch',
        filePath: path.join(workspaceRoot, d.relPath),
        relPath: d.relPath,
        action: d.kind === 'unlink' ? 'deleting' : 'recently_modified',
        timestamp: Date.now(),
        source: 'fs-watch',
      });
    }
  });

  cleanupFn = () => {
    unsubCoreEvents();
    coreClient.stop();
    wsSub.dispose();
    agentStatusSub.dispose();
    statusBarUpdater.dispose();
    hookAdapter.dispose();
    tailer.stop();
    claudeTailer.stop();
    codexTailer.stop();
    fsAdapter.stop();
    if (treeRefreshTimer) clearTimeout(treeRefreshTimer);
    if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
    stateMachine.dispose();
    subagentRegistry.dispose();
    commandStore.dispose();
    ipcBridge?.dispose();
  };

  orca.log('[agent-live-explorer] Worker ready.');
}

export function deactivate(): void {
  cleanupFn?.();
  cleanupFn = null;
}

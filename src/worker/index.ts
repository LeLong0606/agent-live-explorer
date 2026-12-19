import fs from 'node:fs/promises';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrcaWorkerApi } from 'orca/worker';
import type { JsonValue } from 'orca/host';
import { detectLanguage } from '../shared/languages.ts';
import {
  DEFAULT_PLUGIN_SETTINGS,
  type ActivityLogRow,
  type AgentInfo,
  type DeltaPanelEvent,
  type DiffPayload,
  type GitFileChange,
  type PluginSettings,
  type TokenMetrics,
  type TreeNode,
  type TreeScanMeta,
  type UpdateInfo,
  type WorkspaceSnapshot,
  type WorkspaceSummary,
} from '../shared/types.ts';
import { fetchLatestVersion, isNewerSemver, UPDATE_INSTALL_CMD } from '../shared/update-check.ts';
import { CoreClient, resolveCoreBinaryPath } from './core-client.ts';
import {
  clearSavedAccessKey,
  getAccessKeyStatus,
  runSelfUpdate,
  saveAccessKey,
} from './self-updater.ts';
import { SmartNotifier, StatusBarUpdater } from './status-notifier.ts';

const SETTINGS_KEY = 'agent-live-explorer.settings';
const EMPTY_METRICS: TokenMetrics = {
  contextTokens: 0,
  latestCacheReadTokens: 0,
  cacheHitPct: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTurns: 0,
};

let cleanupFn: (() => void) | null = null;

function normWin(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function defaultDataDir(): string {
  return path.join(os.homedir(), '.orca', 'plugin-data', 'agent-live-explorer');
}

function formatLocalDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let workspaceId: string | null = null;
  let workspaceRoot: string | null = null;
  let workspaceName: string | null = null;
  let branch: string | null = null;
  let tree: TreeNode[] = [];
  let treeMeta: TreeScanMeta = { truncated: false, scannedCount: 0 };
  let gitChanges: Record<string, GitFileChange> = {};
  let settings: PluginSettings = { ...DEFAULT_PLUGIN_SETTINGS };
  let coreEpoch = 0;
  let coreLastSeq = 0;
  let lastAgents: AgentInfo[] = [];
  let lastMetrics: TokenMetrics = { ...EMPTY_METRICS };
  let lastFile: string | null = null;
  let gitTimer: ReturnType<typeof setTimeout> | null = null;
  let gitBurstStart = 0;
  let manualWorkspaceId: string | null = null;
  const startupTimers: ReturnType<typeof setTimeout>[] = [];

  const UI_CACHE_CAP = 5;
  type UiCacheEntry = {
    tree: TreeNode[];
    treeMeta: TreeScanMeta;
    gitChanges: Record<string, GitFileChange>;
  };
  const workspaceUiCache = new Map<string, UiCacheEntry>();
  const saveUiCache = (root: string | null) => {
    if (!root) return;
    workspaceUiCache.delete(root);
    workspaceUiCache.set(root, { tree, treeMeta, gitChanges });
    while (workspaceUiCache.size > UI_CACHE_CAP) {
      const oldest = workspaceUiCache.keys().next().value;
      if (oldest === undefined) break;
      workspaceUiCache.delete(oldest);
    }
  };
  const takeUiCache = (root: string | null): UiCacheEntry | undefined => {
    if (!root) return undefined;
    const hit = workspaceUiCache.get(root);
    if (hit) workspaceUiCache.delete(root);
    return hit;
  };

  try {
    const saved = await orca.storage.get(SETTINGS_KEY);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      settings = { ...DEFAULT_PLUGIN_SETTINGS, ...(saved as Partial<PluginSettings>) };
    }
  } catch {
    // Use defaults
  }

  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let currentVersion = '0.0.0';
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(pluginRoot, 'orca-plugin.json'), 'utf8')
    ) as { version?: string };
    if (typeof manifest.version === 'string' && manifest.version.trim()) {
      currentVersion = manifest.version.trim();
    }
  } catch {
    // Fallback to 0.0.0 if manifest unreadable
  }
  let latestUpdateInfo: UpdateInfo | null = null;
  let updateBootTimer: ReturnType<typeof setTimeout> | null = null;
  let updateIntervalTimer: ReturnType<typeof setInterval> | null = null;

  const checkForPluginUpdate = async () => {
    if (settings.checkForUpdates === false) {
      if (latestUpdateInfo !== null) {
        latestUpdateInfo = null;
        safePostPanel('state:delta', { updateInfo: null } as unknown as DeltaPanelEvent);
      }
      return;
    }
    const latest = await fetchLatestVersion();
    if (!latest) return;
    const nextInfo: UpdateInfo | null = isNewerSemver(latest, currentVersion)
      ? { currentVersion, latestVersion: latest, command: UPDATE_INSTALL_CMD }
      : null;
    if (nextInfo?.latestVersion !== latestUpdateInfo?.latestVersion) {
      latestUpdateInfo = nextInfo;
      safePostPanel('state:delta', { updateInfo: nextInfo } as unknown as DeltaPanelEvent);
    }
  };

  updateBootTimer = setTimeout(() => {
    updateBootTimer = null;
    void checkForPluginUpdate();
  }, 3000);
  updateIntervalTimer = setInterval(() => {
    void checkForPluginUpdate();
  }, 6 * 60 * 60 * 1000);

  const coreClient = new CoreClient(pluginRoot);
  const coreReady = await coreClient.start();
  let activeDataDir = settings.dataDir?.trim() || defaultDataDir();
  let initializedDataDir: string | null = null;
  let coreSynced = false;
  const statusBar = new StatusBarUpdater(orca);
  const notifier = new SmartNotifier(orca);
  statusBar.updateSettings(settings);
  notifier.updateSettings(settings);

  const syncCoreContext = async () => {
    if (!coreClient.isReady()) return;
    try {
      if (initializedDataDir !== activeDataDir) {
        await coreClient.request('db_init', { dataDir: activeDataDir });
        initializedDataDir = activeDataDir;
      }
      await coreClient.request('update_settings', {
        settings: { ...settings, tzOffsetMinutes: -new Date().getTimezoneOffset() },
      });
      const projectKey = workspaceRoot ? normWin(workspaceRoot) : workspaceName || 'default';
      const res = await coreClient.request<{ epoch?: number; seq?: number }>('set_workspace', {
        workspaceRoot,
        workspaceName,
        projectKey,
      });
      coreEpoch = res?.epoch ?? coreEpoch;
      coreLastSeq = res?.seq ?? 0;
      coreSynced = true;
      if (workspaceRoot) {
        await coreClient.request('watch', { root: workspaceRoot });
      }
    } catch (err) {
      orca.log(`[agent-live-explorer] ale-core sync failed: ${String(err)}`);
    }
  };

  coreClient.setOnRestart(async () => {
    initializedDataDir = null;
    coreSynced = false;
    await syncCoreContext();
  });

  let treeBusy = false;
  let treePending = false;
  const refreshTree = async () => {
    if (!workspaceRoot || !coreClient.isReady()) return;
    if (treeBusy) {
      treePending = true;
      return;
    }
    treeBusy = true;
    try {
      do {
        treePending = false;
        try {
          const res = await coreClient.request<{ nodes?: TreeNode[] }>('read_dir', {
            root: workspaceRoot,
            rel: '',
          });
          tree = Array.isArray(res?.nodes) ? res.nodes : [];
          treeMeta = { truncated: false, scannedCount: tree.length };
        } catch {
          // Keep current tree
        }
      } while (treePending);
    } finally {
      treeBusy = false;
    }
  };

  let gitBusy = false;
  let gitPending = false;
  const refreshGit = async () => {
    if (!workspaceRoot || !coreClient.isReady()) {
      gitChanges = {};
      return;
    }
    if (gitBusy) {
      gitPending = true;
      return;
    }
    gitBusy = true;
    try {
      do {
        gitPending = false;
        try {
          const res = await coreClient.request<{ changes?: Record<string, GitFileChange> }>(
            'git_status',
            { root: workspaceRoot },
            15_000
          );
          gitChanges = res?.changes ?? {};
        } catch {
          // Busy / transient failure: keep the last known git state instead of wiping it.
        }
      } while (gitPending);
    } finally {
      gitBusy = false;
    }
  };

  const PANEL_POST_LIMIT_BYTES = 220_000;
  function safePostPanel(event: 'workspace:switched', payload: WorkspaceSnapshot): void;
  function safePostPanel(event: 'state:delta', payload: DeltaPanelEvent): void;
  function safePostPanel(
    event: 'state:delta' | 'workspace:switched',
    payload: WorkspaceSnapshot | DeltaPanelEvent
  ): void {
    try {
      const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (event === 'workspace:switched') {
        const snap = payload as WorkspaceSnapshot;
        if (bytes <= PANEL_POST_LIMIT_BYTES) {
          orca.panels.post('workspace:switched', snap);
          return;
        }
        const compact: WorkspaceSnapshot = {
          ...snap,
          tree: [],
          gitChanges: {},
          timeline: (snap.timeline ?? []).slice(0, 30),
        };
        if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= PANEL_POST_LIMIT_BYTES) {
          orca.panels.post('workspace:switched', compact);
        } else {
          orca.panels.post('workspace:switched', {
            ...compact,
            statuses: {},
            fileStatuses: undefined,
            pinnedFiles: [],
            commands: [],
            timeline: [],
          });
        }
        return;
      }
      const delta = payload as DeltaPanelEvent;
      if (bytes <= PANEL_POST_LIMIT_BYTES) {
        orca.panels.post('state:delta', delta);
      } else if (delta.treeChanged) {
        orca.panels.post('state:delta', { treeChanged: true } as unknown as DeltaPanelEvent);
      } else {
        orca.panels.post('state:delta', { needsSnapshot: true } as unknown as DeltaPanelEvent);
      }
    } catch {
      // Ignore serialization failures
    }
  }

  type OrcaWorkspaceList = {
    workspaces?: Array<{ id?: string; rootPath?: string; path?: string; name?: string; branch?: string }>;
    activeWorkspaceId?: string;
  } | null;

  const readActiveWorkspaceId = async (): Promise<string | undefined> => {
    try {
      const ctx = (await orca.host.call('workspace.readContext')) as {
        workspaceId?: string;
      } | null;
      return ctx?.workspaceId || undefined;
    } catch {
      return undefined;
    }
  };

  let resolveBusy = false;
  let resolvePending = false;
  let pendingTargetId: string | undefined;
  let pendingForce = false;
  const resolveWorkspace = async (targetId?: string, opts?: { force?: boolean }) => {
    pendingTargetId = targetId;
    if (opts?.force) pendingForce = true;
    if (resolveBusy) {
      resolvePending = true;
      return;
    }
    resolveBusy = true;
    try {
      do {
        resolvePending = false;
        const currentTargetId = pendingTargetId;
        const forceRefresh = pendingForce;
        pendingTargetId = undefined;
        pendingForce = false;
        try {
          const [list, contextWorkspaceId] = await Promise.all([
            orca.host.call('workspace.list') as Promise<OrcaWorkspaceList>,
            currentTargetId || manualWorkspaceId ? Promise.resolve(undefined) : readActiveWorkspaceId(),
          ]);
          const desiredId =
            currentTargetId ?? manualWorkspaceId ?? contextWorkspaceId ?? list?.activeWorkspaceId;
          const pick =
            (desiredId ? list?.workspaces?.find((w) => w.id === desiredId) : undefined) ??
            list?.workspaces?.[0];
          const nextRoot = pick?.rootPath ?? pick?.path ?? null;
          workspaceId = pick?.id ?? null;
          workspaceName = pick?.name ?? (nextRoot ? path.basename(nextRoot) : null);
          branch = pick?.branch ?? null;
          const rootChanged = nextRoot !== workspaceRoot;
          if (rootChanged || !coreSynced || forceRefresh) {
            const uiHit = rootChanged && !forceRefresh ? takeUiCache(nextRoot) : undefined;
            if (rootChanged && !forceRefresh) {
              saveUiCache(workspaceRoot);
            }
            workspaceRoot = nextRoot;
            if (uiHit) {
              tree = uiHit.tree;
              treeMeta = uiHit.treeMeta;
              gitChanges = uiHit.gitChanges;
              await syncCoreContext();
              const fastSnap = await buildSnapshot({ syncing: true });
              safePostPanel('workspace:switched', fastSnap);
              void Promise.all([refreshTree(), refreshGit()]).then(async () => {
                if (workspaceRoot !== nextRoot) return;
                saveUiCache(nextRoot);
                const freshSnap = await buildSnapshot({ syncing: false });
                safePostPanel('workspace:switched', freshSnap);
              });
            } else {
              await syncCoreContext();
              if (rootChanged || forceRefresh) {
                await Promise.all([refreshTree(), refreshGit()]);
                saveUiCache(nextRoot);
                const snap = await buildSnapshot({ syncing: false });
                safePostPanel('workspace:switched', snap);
              }
            }
          }
        } catch (err) {
          orca.log(`[agent-live-explorer] Workspace resolve failed: ${String(err)}`);
        }
      } while (resolvePending);
    } finally {
      resolveBusy = false;
    }
  };

  const buildSnapshot = async (overrides?: { syncing?: boolean }): Promise<WorkspaceSnapshot> => {
    if (!coreClient.isReady()) {
      const restarted = await coreClient.start();
      if (restarted) {
        await syncCoreContext();
        await resolveWorkspace();
      }
    }
    if (!coreClient.isReady()) {
      return {
        workspaceRoot,
        workspaceName,
        branch,
        tree: [],
        treeMeta,
        statuses: {},
        gitChanges: {},
        pinnedFiles: [],
        lastModifiedFile: null,
        agents: [],
        commands: [],
        tokenMetrics: EMPTY_METRICS,
        timeline: [],
        settings,
        syncing: overrides?.syncing ?? false,
        coreUnavailable: {
          binPath: resolveCoreBinaryPath(pluginRoot),
          error: 'ale-core process is not running',
        },
      };
    }
    let core: Partial<WorkspaceSnapshot> & { epoch?: number; seq?: number };
    try {
      core = await coreClient.request<Partial<WorkspaceSnapshot> & { epoch?: number; seq?: number }>(
        'get_snapshot',
        {}
      );
    } catch (err) {
      orca.log(`[agent-live-explorer] get_snapshot failed: ${String(err)}`);
      core = {};
    }
    coreEpoch = core.epoch ?? coreEpoch;
    coreLastSeq = core.seq ?? coreLastSeq;
    lastAgents = core.agents ?? [];
    lastMetrics = core.tokenMetrics ?? EMPTY_METRICS;
    lastFile = core.lastModifiedFile ?? null;
    statusBar.schedule(lastAgents, lastMetrics, lastFile);
    return {
      workspaceRoot,
      workspaceName,
      branch,
      tree,
      treeMeta,
      statuses: core.statuses ?? {},
      fileStatuses: core.fileStatuses,
      gitChanges,
      pinnedFiles: core.pinnedFiles ?? [],
      lastModifiedFile: lastFile,
      agents: lastAgents,
      commands: core.commands ?? [],
      tokenMetrics: lastMetrics,
      timeline: core.timeline ?? [],
      settings,
      syncing: overrides?.syncing ?? false,
      codexDiagnostics: core.codexDiagnostics,
      providerBilling: core.providerBilling,
      updateInfo: latestUpdateInfo,
    };
  };

  if (coreReady) {
    await resolveWorkspace();
    for (const delayMs of [1500, 4000]) {
      startupTimers.push(
        setTimeout(() => {
          if (!manualWorkspaceId) {
            void resolveWorkspace();
          }
        }, delayMs)
      );
    }
  }

  const disposables = [
    orca.panels.handle('ping', () => ({ ok: coreClient.isReady(), workspaceRoot })),
    orca.panels.handle('getSnapshot', async () => {
      if (!manualWorkspaceId) {
        const activeId = await readActiveWorkspaceId();
        if (activeId && activeId !== workspaceId) {
          await resolveWorkspace(activeId);
        }
      }
      return buildSnapshot();
    }),
    orca.panels.handle('getAccessKeyStatus', () => getAccessKeyStatus()),
    orca.panels.handle('setAccessKey', async (input) => {
      const clean = (input?.key ?? '').trim();
      if (!clean) {
        await clearSavedAccessKey();
      } else {
        await saveAccessKey(clean);
      }
      return getAccessKeyStatus();
    }),
    orca.panels.handle('installUpdate', async (input) => {
      const targetVersion = (input?.version || latestUpdateInfo?.latestVersion || '').trim();
      if (!targetVersion) {
        return { ok: false, error: 'No newer version detected yet.' };
      }
      return runSelfUpdate({
        version: targetVersion,
        key: input?.key,
      });
    }),
    orca.panels.handle('listWorkspaces', async (): Promise<WorkspaceSummary[]> => {
      try {
        const list = (await orca.host.call('workspace.list')) as OrcaWorkspaceList;
        return (list?.workspaces ?? [])
          .filter((w) => Boolean(w.id && (w.rootPath ?? w.path)))
          .map((w) => {
            const rp = w.rootPath ?? w.path ?? '';
            return {
              id: w.id!,
              name: w.name ?? (rp ? path.basename(rp) : w.id!),
              rootPath: rp,
              branch: w.branch ?? null,
              active: w.id === workspaceId,
            };
          });
      } catch {
        return [];
      }
    }),
    orca.panels.handle('selectWorkspace', async (input) => {
      const targetId = input?.workspaceId;
      if (!targetId) return buildSnapshot();
      manualWorkspaceId = targetId;
      await resolveWorkspace(targetId, { force: true });
      return buildSnapshot({ syncing: false });
    }),
    orca.panels.handle('resyncWorkspace', async () => {
      workspaceUiCache.clear();
      if (coreClient.isReady()) {
        await coreClient.request('clear_workspace_cache', {}).catch(() => {});
      }
      await resolveWorkspace(manualWorkspaceId ?? undefined, { force: true });
      return buildSnapshot({ syncing: false });
    }),
    orca.panels.handle('restartCore', async () => {
      workspaceUiCache.clear();
      coreClient.stop();
      initializedDataDir = null;
      coreSynced = false;
      const started = await coreClient.start();
      if (started) {
        await resolveWorkspace(manualWorkspaceId ?? undefined, { force: true });
      }
      return { ok: coreClient.isReady(), snapshot: await buildSnapshot({ syncing: false }) };
    }),
    orca.panels.handle('clearLocalData', async (input) => {
      if (!coreClient.isReady()) {
        return { ok: false, error: 'Core unavailable' };
      }
      const scope = input?.scope === 'all' ? 'all' : 'project';
      try {
        if (scope === 'all') {
          await coreClient.request('reset_all_data', {});
          workspaceUiCache.clear();
        } else {
          const projectKey = workspaceRoot ? normWin(workspaceRoot) : workspaceName || 'default';
          await coreClient.request('clear_project_data', { project: projectKey });
          if (workspaceRoot) workspaceUiCache.delete(workspaceRoot);
        }
        await resolveWorkspace(manualWorkspaceId ?? undefined, { force: true });
        return { ok: true, snapshot: await buildSnapshot({ syncing: false }) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle('refreshTree', async () => {
      await Promise.all([refreshTree(), refreshGit()]);
      return { tree, treeMeta };
    }),
    orca.panels.handle('expandDir', async (input) => {
      const relPath =
        typeof input === 'string'
          ? input
          : input && typeof input === 'object' && 'relPath' in input
            ? String((input as { relPath?: string }).relPath ?? '')
            : '';
      if (!coreClient.isReady()) {
        await coreClient.start();
        await syncCoreContext();
      }
      if (!workspaceRoot || !coreClient.isReady()) {
        const msg = !workspaceRoot ? 'No workspaceRoot' : 'ale-core not ready';
        orca.log(`[agent-live-explorer] expandDir skipped (${relPath}): ${msg}`);
        return { relPath, children: [], error: msg };
      }
      try {
        const res = await coreClient.request<{ nodes?: TreeNode[] }>('read_dir', {
          root: workspaceRoot,
          rel: relPath,
        });
        return { relPath, children: res?.nodes ?? [] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        orca.log(`[agent-live-explorer] expandDir failed (${relPath}): ${msg}`);
        return { relPath, children: [], error: msg };
      }
    }),
    orca.panels.handle('expandDirs', async (input) => {
      const dirs = Array.isArray(input)
        ? input
        : input && typeof input === 'object' && 'dirs' in input && Array.isArray(input.dirs)
          ? input.dirs
          : [];
      if (!coreClient.isReady()) {
        await coreClient.start();
        await syncCoreContext();
      }
      if (!workspaceRoot || !coreClient.isReady()) {
        const msg = !workspaceRoot ? 'No workspaceRoot' : 'ale-core not ready';
        orca.log(`[agent-live-explorer] expandDirs skipped (${dirs.length} dirs): ${msg}`);
        return { dirs: {}, error: msg };
      }
      try {
        const res = await coreClient.request<{ dirs?: Record<string, TreeNode[]> }>('read_dirs', {
          root: workspaceRoot,
          dirs,
        });
        return { dirs: res?.dirs ?? {} };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        orca.log(`[agent-live-explorer] expandDirs failed: ${msg}`);
        return { dirs: {}, error: msg };
      }
    }),
    orca.panels.handle('getFileDiff', async (input): Promise<DiffPayload> => {
      const lang = detectLanguage(input.relPath);
      if (!workspaceRoot || !coreClient.isReady()) {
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
          language: lang,
          error: 'Core unavailable',
        };
      }
      try {
        const res = await coreClient.request<{
          isTooLarge?: boolean;
          isBinary?: boolean;
          added?: number;
          removed?: number;
          hunks?: unknown[];
          fullContent?: string;
        }>('file_diff', { root: workspaceRoot, rel: input.relPath });
        return {
          relPath: input.relPath,
          state: 'idle',
          added: res.added ?? 0,
          removed: res.removed ?? 0,
          hunks: (res.hunks ?? []) as never[],
          ...(input.mode === 'full' && res.fullContent !== undefined ? { fullContent: res.fullContent } : {}),
          isBinary: Boolean(res.isBinary),
          isTooLarge: Boolean(res.isTooLarge),
          isMasked: false,
          isGuarded: false,
          language: lang,
        };
      } catch (err) {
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
          language: lang,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
    orca.panels.handle('revealMaskedFile', () => ({ ok: true })),
    orca.panels.handle('updateSettings', async (partial) => {
      settings = {
        ...settings,
        ...partial,
        enabledProviders: { ...settings.enabledProviders, ...(partial.enabledProviders ?? {}) },
      };
      statusBar.updateSettings(settings);
      notifier.updateSettings(settings);
      if (coreClient.isReady()) {
        await coreClient
          .request('update_settings', {
            settings: { ...settings, tzOffsetMinutes: -new Date().getTimezoneOffset() },
          })
          .catch((err) => {
          orca.log(`[agent-live-explorer] update_settings failed: ${String(err)}`);
        });
      }
      await orca.storage.set(SETTINGS_KEY, settings as unknown as JsonValue).catch(() => {});
      if (partial.checkForUpdates !== undefined) {
        void checkForPluginUpdate();
      }
      return settings;
    }),
    orca.panels.handle('clearCompletedCommands', async () => {
      try {
        if (coreClient.isReady()) await coreClient.request('clear_completed_commands', {});
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle('openInEditor', async (input) => {
      if (!workspaceRoot) return { opened: false, error: 'No workspace' };
      const rawPath = (input.path || '').trim();
      if (!rawPath) return { opened: false, error: 'Missing path' };
      const abs = path.resolve(workspaceRoot, rawPath);
      const rel = path.relative(workspaceRoot, abs);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return { opened: false, error: 'Outside workspace' };
      }
      try {
        await orca.host.call('editor.open', { path: abs, workspaceId: workspaceId ?? undefined });
        return { opened: true };
      } catch (err) {
        if (workspaceId && rel) {
          try {
            const relPosix = rel.replace(/\\/g, '/').replace(/^\/+/, '');
            await orca.host.call('editor.open', { path: relPosix, workspaceId });
            return { opened: true };
          } catch (retryErr) {
            return {
              opened: false,
              error: retryErr instanceof Error ? retryErr.message : String(retryErr),
            };
          }
        }
        return { opened: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle('revertFile', async (input) => {
      if (!workspaceRoot || !coreClient.isReady()) return { reverted: false, error: 'Core unavailable' };
      try {
        const res = await coreClient.request<{ reverted: boolean; error?: string }>('revert_file', {
          workspaceRoot,
          relPath: input.path,
        });
        if (res.reverted) {
          await refreshGit();
          safePostPanel('state:delta', { gitChanges } as unknown as DeltaPanelEvent);
        }
        return res;
      } catch (err) {
        return { reverted: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle('revealInFolder', async (input) => {
      if (!workspaceRoot) return { ok: false, error: 'No workspace' };
      const rawPath = (input.path || '').trim();
      if (!rawPath) return { ok: false, error: 'Missing path' };
      const abs = path.resolve(workspaceRoot, rawPath);
      const rel = path.relative(workspaceRoot, abs);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return { ok: false, error: 'Outside workspace' };
      }
      try {
        let child;
        if (process.platform === 'win32') {
          child = spawn('explorer.exe', [`/select,${abs}`], { detached: true, stdio: 'ignore' });
        } else if (process.platform === 'darwin') {
          child = spawn('open', ['-R', abs], { detached: true, stdio: 'ignore' });
        } else {
          child = spawn('xdg-open', [path.dirname(abs)], { detached: true, stdio: 'ignore' });
        }
        child.on('error', () => {});
        child.unref();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle('getUsageSummary', async () => {
      if (!coreClient.isReady()) return null;
      try {
        return await coreClient.request('query_summary', { today: formatLocalDay(Date.now()) });
      } catch {
        return null;
      }
    }),
    orca.panels.handle('queryActivityLogs', async (input) => {
      if (!coreClient.isReady()) return { rows: [], nextCursor: null };
      try {
        const res = await coreClient.request<{ rows?: ActivityLogRow[]; nextCursor?: [number, number] | null }>(
          'query_logs',
          {
            project: input.project || (workspaceRoot ? normWin(workspaceRoot) : workspaceName || 'default'),
            sessionId: input.sessionId ?? '',
            query: input.query ?? '',
            cursorTs: input.cursorTs,
            cursorId: input.cursorId,
            limit: input.limit ?? 50,
          }
        );
        return {
          rows: Array.isArray(res?.rows) ? res.rows : [],
          nextCursor: res?.nextCursor ?? null,
        };
      } catch {
        return { rows: [], nextCursor: null };
      }
    }),
    orca.panels.handle('switchDataDir', async (input) => {
      if (!coreClient.isReady()) return { ok: false, dataDir: activeDataDir, error: 'Core unavailable' };
      try {
        await coreClient.request('switch_data_dir', input);
      } catch (err) {
        return { ok: false, dataDir: activeDataDir, error: err instanceof Error ? err.message : String(err) };
      }
      activeDataDir = input.dataDir;
      initializedDataDir = input.dataDir;
      settings = { ...settings, dataDir: input.dataDir };
      await orca.storage.set(SETTINGS_KEY, settings as unknown as JsonValue).catch(() => {});
      return { ok: true, dataDir: input.dataDir };
    }),
    orca.events.on('workspace.changed', (p) => {
      manualWorkspaceId = null;
      void resolveWorkspace(p.context?.workspaceId);
    }),
    orca.events.on('agent.status.changed', (p) => void notifier.onAgentStatusChanged(p.state, p.title)),
  ];

  const unsubCore = coreClient.onEvent((event, data) => {
    if (event === 'state_delta' && data && typeof data === 'object') {
      const d = data as DeltaPanelEvent & { epoch?: number; seq?: number };
      if ((d.epoch ?? 0) < coreEpoch || ((d.epoch ?? 0) === coreEpoch && (d.seq ?? 0) <= coreLastSeq)) {
        return;
      }
      coreLastSeq = d.seq ?? coreLastSeq;
      if ((d.epoch ?? 0) > coreEpoch) coreEpoch = d.epoch ?? coreEpoch;
      if (d.agents) lastAgents = d.agents;
      if (d.tokenMetrics) lastMetrics = d.tokenMetrics;
      if (d.lastModifiedFile !== undefined) lastFile = d.lastModifiedFile;
      statusBar.schedule(lastAgents, lastMetrics, lastFile);
      safePostPanel('state:delta', d);
      return;
    }
    if ((event === 'fs' || event === 'rescan') && workspaceRoot) {
      const run = () => {
        gitTimer = null;
        gitBurstStart = 0;
        void refreshTree().then(() => {
          safePostPanel('state:delta', {
            treeChanged: true,
            tree,
            treeMeta,
          } as unknown as DeltaPanelEvent);
        });
        void refreshGit().then(() => {
          safePostPanel('state:delta', {
            gitChanges,
          } as unknown as DeltaPanelEvent);
        });
      };
      if (gitTimer) clearTimeout(gitTimer);
      const now = Date.now();
      if (gitBurstStart === 0) gitBurstStart = now;
      // Debounce 120ms, but flush at least every 250ms under bursty writes.
      gitTimer = setTimeout(run, now - gitBurstStart >= 250 ? 0 : 120);
    }
  });

  cleanupFn = () => {
    unsubCore();
    coreClient.stop();
    statusBar.dispose();
    if (gitTimer) clearTimeout(gitTimer);
    if (updateBootTimer) clearTimeout(updateBootTimer);
    if (updateIntervalTimer) clearInterval(updateIntervalTimer);
    for (const t of startupTimers) clearTimeout(t);
    for (const d of disposables) d.dispose();
  };
}

export function deactivate(): void {
  cleanupFn?.();
  cleanupFn = null;
}

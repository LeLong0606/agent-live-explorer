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
  type FileRefsPayload,
  type GitFileChange,
  type PluginSettings,
  type RefFileSearchResult,
  type TokenMetrics,
  type TreeNode,
  type TreeScanMeta,
  type UpdateInfo,
  type WorkspaceSnapshot,
} from '../shared/types.ts';
import { fetchLatestVersion, isNewerSemver, UPDATE_INSTALL_CMD } from '../shared/update-check.ts';
import { CoreClient, resolveCoreBinaryPath } from './core-client.ts';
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
        orca.panels.post('state:delta', { updateInfo: null } as unknown as DeltaPanelEvent);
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
      orca.panels.post('state:delta', { updateInfo: nextInfo } as unknown as DeltaPanelEvent);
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

  let resolveBusy = false;
  let resolvePending = false;
  let pendingTargetId: string | undefined;
  const resolveWorkspace = async (targetId?: string) => {
    pendingTargetId = targetId;
    if (resolveBusy) {
      resolvePending = true;
      return;
    }
    resolveBusy = true;
    try {
      do {
        resolvePending = false;
        const currentTargetId = pendingTargetId;
        pendingTargetId = undefined;
        try {
          const list = (await orca.host.call('workspace.list')) as {
            workspaces?: Array<{ id?: string; rootPath?: string; path?: string; name?: string; branch?: string }>;
            activeWorkspaceId?: string;
          } | null;
          const pick =
            list?.workspaces?.find((w) => w.id === (currentTargetId ?? list.activeWorkspaceId)) ??
            list?.workspaces?.[0];
          const nextRoot = pick?.rootPath ?? pick?.path ?? null;
          workspaceId = pick?.id ?? null;
          workspaceName = pick?.name ?? (nextRoot ? path.basename(nextRoot) : null);
          branch = pick?.branch ?? null;
          const rootChanged = nextRoot !== workspaceRoot;
          if (rootChanged || !coreSynced) {
            workspaceRoot = nextRoot;
            await syncCoreContext();
            if (rootChanged) {
              await Promise.all([refreshTree(), refreshGit()]);
              const snap = await buildSnapshot();
              orca.panels.post('workspace:switched', snap);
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

  const buildSnapshot = async (): Promise<WorkspaceSnapshot> => {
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
      codexDiagnostics: core.codexDiagnostics,
      updateInfo: latestUpdateInfo,
    };
  };

  if (coreReady) {
    await resolveWorkspace();
  }

  const disposables = [
    orca.panels.handle('ping', () => ({ ok: coreClient.isReady(), workspaceRoot })),
    orca.panels.handle('getSnapshot', () => buildSnapshot()),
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
    orca.panels.handle('getFileRefs', async (input) => {
      if (!workspaceRoot || !coreClient.isReady()) {
        return {
          focus: input.relPath,
          imports: [],
          usedBy: [],
          importTree: [],
          usedByTree: [],
          maxDepthReached: false,
          indexedFiles: 0,
          truncated: false,
        };
      }
      return await coreClient.request<FileRefsPayload>('get_file_refs', {
        root: workspaceRoot,
        rel: input.relPath,
      });
    }),
    orca.panels.handle('searchRefFiles', async (input) => {
      const trimmed = (input.query || '').trim();
      if (!workspaceRoot || !coreClient.isReady() || !trimmed) {
        return {
          query: trimmed,
          matches: [],
          totalMatches: 0,
          indexedFiles: 0,
          truncated: false,
        };
      }
      return await coreClient.request<RefFileSearchResult>('search_ref_files', {
        root: workspaceRoot,
        query: trimmed,
        limit: input.limit ?? 30,
      });
    }),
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
          orca.panels.post('state:delta', { gitChanges } as unknown as DeltaPanelEvent);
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
    orca.events.on('workspace.changed', (p) => void resolveWorkspace(p.context?.workspaceId)),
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
      orca.panels.post('state:delta', { ...d, gitChanges });
      return;
    }
    if ((event === 'fs' || event === 'rescan') && workspaceRoot) {
      const run = () => {
        gitTimer = null;
        gitBurstStart = 0;
        void refreshTree().then(() => {
          orca.panels.post('state:delta', {
            treeChanged: true,
            tree,
            treeMeta,
          } as unknown as DeltaPanelEvent);
        });
        void refreshGit().then(() => {
          orca.panels.post('state:delta', {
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
    for (const d of disposables) d.dispose();
  };
}

export function deactivate(): void {
  cleanupFn?.();
  cleanupFn = null;
}

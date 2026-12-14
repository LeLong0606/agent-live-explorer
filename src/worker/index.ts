import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrcaWorkerApi } from 'orca/worker';
import type { JsonValue } from 'orca/host';
import { detectLanguage } from '../shared/languages.ts';
import {
  DEFAULT_PLUGIN_SETTINGS,
  type AgentInfo,
  type DeltaPanelEvent,
  type DiffPayload,
  type GitFileChange,
  type PluginSettings,
  type TokenMetrics,
  type TreeNode,
  type TreeScanMeta,
  type WorkspaceSnapshot,
} from '../shared/types.ts';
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

  try {
    const saved = await orca.storage.get(SETTINGS_KEY);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      settings = { ...DEFAULT_PLUGIN_SETTINGS, ...(saved as Partial<PluginSettings>) };
    }
  } catch {
    // Use defaults
  }

  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const coreClient = new CoreClient(pluginRoot);
  const coreReady = await coreClient.start();
  let activeDataDir = settings.dataDir?.trim() || defaultDataDir();
  const statusBar = new StatusBarUpdater(orca);
  const notifier = new SmartNotifier(orca);
  statusBar.updateSettings(settings);
  notifier.updateSettings(settings);

  const syncCoreContext = async () => {
    if (!coreClient.isReady()) return;
    coreEpoch = 0;
    coreLastSeq = 0;
    try {
      await coreClient.request('db_init', { dataDir: activeDataDir });
      await coreClient.request('update_settings', { settings });
      const projectKey = workspaceRoot ? normWin(workspaceRoot) : workspaceName || 'default';
      const res = await coreClient.request<{ epoch?: number; seq?: number }>('set_workspace', {
        workspaceRoot,
        workspaceName,
        projectKey,
      });
      coreEpoch = res?.epoch ?? coreEpoch;
      coreLastSeq = res?.seq ?? 0;
      if (workspaceRoot) {
        await coreClient.request('watch', { root: workspaceRoot });
      }
    } catch (err) {
      orca.log(`[agent-live-explorer] ale-core sync failed: ${String(err)}`);
    }
  };

  coreClient.setOnRestart(syncCoreContext);

  const refreshTree = async () => {
    if (!workspaceRoot || !coreClient.isReady()) return;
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
  };

  const refreshGit = async () => {
    if (!workspaceRoot || !coreClient.isReady()) {
      gitChanges = {};
      return;
    }
    try {
      const res = await coreClient.request<{ changes?: Record<string, GitFileChange> }>('git_status', {
        root: workspaceRoot,
      });
      gitChanges = res?.changes ?? {};
    } catch {
      gitChanges = {};
    }
  };

  const resolveWorkspace = async (targetId?: string) => {
    try {
      const list = (await orca.host.call('workspace.list')) as {
        workspaces?: Array<{ id?: string; rootPath?: string; path?: string; name?: string; branch?: string }>;
        activeWorkspaceId?: string;
      } | null;
      const pick =
        list?.workspaces?.find((w) => w.id === (targetId ?? list.activeWorkspaceId)) ??
        list?.workspaces?.[0];
      const nextRoot = pick?.rootPath ?? pick?.path ?? null;
      workspaceId = pick?.id ?? null;
      workspaceName = pick?.name ?? (nextRoot ? path.basename(nextRoot) : null);
      branch = pick?.branch ?? null;
      if (nextRoot !== workspaceRoot) {
        workspaceRoot = nextRoot;
        await syncCoreContext();
        await Promise.all([refreshTree(), refreshGit()]);
        const snap = await buildSnapshot();
        orca.panels.post('workspace:switched', snap);
      }
    } catch (err) {
      orca.log(`[agent-live-explorer] Workspace resolve failed: ${String(err)}`);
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
    const core = await coreClient.request<Partial<WorkspaceSnapshot> & { epoch?: number; seq?: number }>(
      'get_snapshot',
      {}
    );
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
    orca.panels.handle('updateSettings', async (partial) => {
      settings = {
        ...settings,
        ...partial,
        enabledProviders: { ...settings.enabledProviders, ...(partial.enabledProviders ?? {}) },
      };
      statusBar.updateSettings(settings);
      notifier.updateSettings(settings);
      if (coreClient.isReady()) {
        await coreClient.request('update_settings', { settings });
      }
      await orca.storage.set(SETTINGS_KEY, settings as unknown as JsonValue).catch(() => {});
      return settings;
    }),
    orca.panels.handle('clearCompletedCommands', async () => {
      if (coreClient.isReady()) await coreClient.request('clear_completed_commands', {});
      return { ok: true };
    }),
    orca.panels.handle('openInEditor', async (input) => {
      if (!workspaceRoot) return { opened: false, error: 'No workspace' };
      const target = path.isAbsolute(input.path) ? input.path : path.join(workspaceRoot, input.path);
      await orca.host.call('editor.open', { path: target, workspaceId: workspaceId ?? undefined });
      return { opened: true };
    }),
    orca.panels.handle('revertFile', async (input) => {
      if (!workspaceRoot || !coreClient.isReady()) return { reverted: false, error: 'Core unavailable' };
      const res = await coreClient.request<{ reverted: boolean; error?: string }>('revert_file', {
        workspaceRoot,
        relPath: input.path,
      });
      if (res.reverted) void refreshGit();
      return res;
    }),
    orca.panels.handle('getUsageSummary', () =>
      coreClient.isReady()
        ? coreClient.request('query_summary', { today: formatLocalDay(Date.now()) })
        : null
    ),
    orca.panels.handle('queryActivityLogs', (input) =>
      coreClient.isReady()
        ? coreClient.request('query_logs', {
            project: input.project || (workspaceRoot ? normWin(workspaceRoot) : workspaceName || 'default'),
            sessionId: input.sessionId ?? '',
            query: input.query ?? '',
            cursorTs: input.cursorTs,
            cursorId: input.cursorId,
            limit: input.limit ?? 50,
          })
        : { rows: [], nextCursor: null }
    ),
    orca.panels.handle('switchDataDir', async (input) => {
      if (!coreClient.isReady()) return { ok: false, dataDir: activeDataDir, error: 'Core unavailable' };
      await coreClient.request('switch_data_dir', input);
      activeDataDir = input.dataDir;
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
      if (d.agents) lastAgents = d.agents;
      if (d.tokenMetrics) lastMetrics = d.tokenMetrics;
      if (d.lastModifiedFile !== undefined) lastFile = d.lastModifiedFile;
      statusBar.schedule(lastAgents, lastMetrics, lastFile);
      orca.panels.post('state:delta', { ...d, gitChanges });
      return;
    }
    if ((event === 'fs' || event === 'rescan') && workspaceRoot) {
      if (gitTimer) clearTimeout(gitTimer);
      gitTimer = setTimeout(() => {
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
      }, 120);
    }
  });

  cleanupFn = () => {
    unsubCore();
    coreClient.stop();
    statusBar.dispose();
    if (gitTimer) clearTimeout(gitTimer);
    for (const d of disposables) d.dispose();
  };
}

export function deactivate(): void {
  cleanupFn?.();
  cleanupFn = null;
}

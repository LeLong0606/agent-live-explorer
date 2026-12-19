import { Component, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { evaluateContextUsage } from '../shared/model-context.ts';
import {
  DEFAULT_PLUGIN_SETTINGS,
  type AccessKeyStatus,
  type AgentInfo,
  type CommandWindowEntry,
  type DeltaPanelEvent,
  type FileStatusEntry,
  type GitFileChange,
  type PluginSettings,
  type TimelineEvent,
  type TokenMetrics,
  type TreeNode,
  type TreeScanMeta,
  type UpdateInfo,
  type UsageSummaryPayload,
  type WorkspaceSnapshot,
  type WorkspaceSummary,
} from '../shared/types.ts';
import { ActiveFilesDock } from './components/ActiveFilesDock.tsx';
import { AgentsMonitor } from './components/AgentsMonitor.tsx';
import { AgentTimeline } from './components/AgentTimeline.tsx';
import { ConversationSwitcher } from './components/ConversationSwitcher.tsx';
import { LiveFileTree } from './components/LiveFileTree.tsx';
import { SettingsPopover } from './components/SettingsPopover.tsx';
import { TokenRibbon } from './components/TokenRibbon.tsx';
import { createTransport } from './transport.ts';
import { applyDirChildren, collectLoadedDirs, preserveLoadedChildren } from './utils/tree-merge.ts';
import {
  INITIAL_FOLLOW,
  activeRootOf,
  buildConversations,
  filterForConversation,
  resolveAutoFollow,
  type FollowState,
} from './utils/conversations.ts';
import { copyToClipboard } from './utils/clipboard.ts';
import { playChime } from './utils/sound.ts';

const DISMISSED_UPDATE_KEY = 'agent-live-explorer.dismissedUpdate';

const EMPTY_METRICS: TokenMetrics = {
  contextTokens: 0,
  latestCacheReadTokens: 0,
  cacheHitPct: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTurns: 0,
};

function detectColorScheme(): 'dark' | 'light' {
  const cl = document.documentElement.classList;
  if (cl.contains('light')) return 'light';
  if (cl.contains('dark')) return 'dark';
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

class PanelErrorBoundary extends Component<
  { children: ReactNode; resetKey: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="ag-empty-card">
          <strong>Panel render error</strong>
          <span className="ag-empty-detail">{this.state.error.message}</span>
          <button
            type="button"
            className="ag-btn ag-empty-action"
            onClick={() => this.setState({ error: null })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App() {
  const transport = useMemo(() => createTransport(), []);
  const [activeTab, setActiveTab] = useState<'files' | 'agents' | 'timeline'>('files');
  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [treeMeta, setTreeMeta] = useState<TreeScanMeta | null>(null);
  const [treeLoading, setTreeLoading] = useState<boolean>(true);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [rawStatuses, setStatuses] = useState<Record<string, FileStatusEntry>>({});
  const [fileStatuses, setFileStatuses] = useState<FileStatusEntry[] | undefined>(undefined);
  const [gitChanges, setGitChanges] = useState<Record<string, GitFileChange>>({});
  const [rawPinnedFiles, setPinnedFiles] = useState<FileStatusEntry[]>([]);
  const [allAgents, setAgents] = useState<AgentInfo[]>([]);
  const [allCommands, setCommands] = useState<CommandWindowEntry[]>([]);
  const [globalMetrics, setTokenMetrics] = useState<TokenMetrics>(EMPTY_METRICS);
  const [allTimeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [follow, setFollow] = useState<FollowState>(INITIAL_FOLLOW);
  const [settings, setSettings] = useState<PluginSettings>({ ...DEFAULT_PLUGIN_SETTINGS });
  const [codexDiagnostics, setCodexDiagnostics] = useState<WorkspaceSnapshot['codexDiagnostics']>();
  const [providerBilling, setProviderBilling] = useState<WorkspaceSnapshot['providerBilling']>();
  const [coreUnavailable, setCoreUnavailable] = useState<WorkspaceSnapshot['coreUnavailable']>();
  const [lastModifiedFile, setLastModifiedFile] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [inspectedFile, setInspectedFile] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [usageSummary, setUsageSummary] = useState<UsageSummaryPayload | null>(null);
  const [bgSyncing, setBgSyncing] = useState(false);
  const [resyncBusy, setResyncBusy] = useState(false);
  const [wsPickerOpen, setWsPickerOpen] = useState(false);
  const [wsList, setWsList] = useState<WorkspaceSummary[]>([]);
  const wsPickerRef = useRef<HTMLDivElement | null>(null);
  const [colorScheme, setColorScheme] = useState<'dark' | 'light'>(detectColorScheme);

  const conversations = useMemo(() => buildConversations(allAgents), [allAgents]);
  const activeRootId = activeRootOf(follow);
  const fileFilterRoot = follow.mode === 'auto' ? null : activeRootId;
  const {
    agents,
    commands,
    timeline,
    statuses,
    pinnedFiles,
    tokenMetrics,
  } = useMemo(
    () =>
      filterForConversation(
        activeRootId,
        {
          agents: allAgents,
          commands: allCommands,
          timeline: allTimeline,
          statuses: rawStatuses,
          fileStatuses,
          pinnedFiles: rawPinnedFiles,
          tokenMetrics: globalMetrics,
        },
        fileFilterRoot
      ),
    [
      activeRootId,
      fileFilterRoot,
      allAgents,
      allCommands,
      allTimeline,
      rawStatuses,
      fileStatuses,
      rawPinnedFiles,
      globalMetrics,
    ]
  );

  // Auto-follow: re-evaluate on data change and once per second (time-based anti-thrash windows)
  useEffect(() => {
    setFollow((prev) => resolveAutoFollow(prev, conversations, Date.now()));
    const timer = setInterval(() => {
      setFollow((prev) => resolveAutoFollow(prev, conversations, Date.now()));
    }, 1000);
    return () => clearInterval(timer);
  }, [conversations]);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const workingSinceRef = useRef<number | null>(null);
  const lastGuardedStampRef = useRef<string | null>(null);
  const contextChimedRef = useRef<boolean>(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateCopied, setUpdateCopied] = useState(false);
  const [accessKeyStatus, setAccessKeyStatus] = useState<AccessKeyStatus>({
    hasKey: false,
    maskedKey: null,
  });
  const [updatePhase, setUpdatePhase] = useState<'updating' | 'installing' | null>(null);
  const [updatePromptOpen, setUpdatePromptOpen] = useState(false);
  const [updateKeyInput, setUpdateKeyInput] = useState('');
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateWrapRef = useRef<HTMLDivElement | null>(null);
  const [dismissedUpdateVer, setDismissedUpdateVer] = useState<string>(() => {
    try {
      return localStorage.getItem(DISMISSED_UPDATE_KEY) ?? '';
    } catch {
      return '';
    }
  });

  const applySnapshot = useCallback((snap: WorkspaceSnapshot) => {
    setWorkspaceRoot(snap.workspaceRoot);
    setWorkspaceName(snap.workspaceName);
    setBranch(snap.branch);
    setTree(snap.tree ?? []);
    setTreeMeta(snap.treeMeta ?? null);
    setTreeError(null);
    if ((snap.tree ?? []).length > 0 || snap.treeMeta?.errorCode) {
      setTreeLoading(false);
    }
    setStatuses(snap.statuses ?? {});
    setFileStatuses(snap.fileStatuses);
    setFollow(INITIAL_FOLLOW);
    setGitChanges(snap.gitChanges ?? {});
    setPinnedFiles(snap.pinnedFiles ?? []);
    setAgents(snap.agents ?? []);
    setCommands(snap.commands ?? []);
    setTokenMetrics(snap.tokenMetrics ?? EMPTY_METRICS);
    setTimeline(snap.timeline ?? []);
    setCodexDiagnostics(snap.codexDiagnostics);
    if (snap.providerBilling) setProviderBilling(snap.providerBilling);
    setUpdateInfo(snap.updateInfo ?? null);
    setCoreUnavailable(snap.coreUnavailable);
    setBgSyncing(Boolean(snap.syncing));
    if (snap.settings) {
      setSettings({
        ...DEFAULT_PLUGIN_SETTINGS,
        ...snap.settings,
        enabledProviders: {
          ...DEFAULT_PLUGIN_SETTINGS.enabledProviders,
          ...(snap.settings.enabledProviders ?? {}),
        },
      });
    }
    setLastModifiedFile(snap.lastModifiedFile);
    setSelectedPath(snap.lastModifiedFile);
    setInspectedFile(null);
    workingSinceRef.current = null;
    contextChimedRef.current = false;
  }, []);

  const treeRef = useRef(tree);
  treeRef.current = tree;
  const rawStatusesRef = useRef(rawStatuses);
  rawStatusesRef.current = rawStatuses;
  const gitChangesRef = useRef(gitChanges);
  gitChangesRef.current = gitChanges;
  const [reloadTick, setReloadTick] = useState(0);

  const setTreeFromWorker = useCallback((next: TreeNode[]) => {
    setTree((prev) => preserveLoadedChildren(next, prev));
    setReloadTick((t) => t + 1);
  }, []);

  const [isSyncing, setIsSyncing] = useState(false);
  const syncCountRef = useRef(0);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const treeErrCountRef = useRef(0);
  const expandBusyRef = useRef(false);
  const expandPendingRef = useRef<Set<string>>(new Set());

  // Show the "Syncing" pill only when a refresh takes longer than 250ms (no flicker).
  const beginSync = useCallback(() => {
    syncCountRef.current += 1;
    if (syncCountRef.current === 1 && !syncTimerRef.current) {
      syncTimerRef.current = setTimeout(() => {
        syncTimerRef.current = null;
        if (syncCountRef.current > 0) setIsSyncing(true);
      }, 250);
    }
  }, []);
  const endSync = useCallback(() => {
    syncCountRef.current = Math.max(0, syncCountRef.current - 1);
    if (syncCountRef.current === 0) {
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      setIsSyncing(false);
    }
  }, []);
  useEffect(
    () => () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    },
    []
  );

  const pinnedPathSet = useCallback(
    () =>
      new Set([
        ...Object.entries(rawStatusesRef.current)
          .filter(([, s]) => s.state !== 'deleting')
          .map(([p]) => p),
        ...Object.keys(gitChangesRef.current),
      ]),
    []
  );

  const RETRY_BACKOFF_MS = [400, 800, 1200];
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const handleExpandDir = useCallback(
    async (relPath: string) => {
      beginSync();
      try {
        let lastErr = 'Failed to expand folder';
        for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt += 1) {
          if (attempt > 0) await sleep(RETRY_BACKOFF_MS[attempt - 1]);
          try {
            const res = await transport.expandDir(relPath);
            if (res.error) {
              lastErr = `Expand ${relPath}: ${res.error}`;
              continue;
            }
            const pinned = pinnedPathSet();
            setTree((prev) => applyDirChildren(prev, relPath, res.children ?? [], pinned));
            treeErrCountRef.current = 0;
            setTreeError(null);
            return;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : `Failed to expand ${relPath}`;
          }
        }
        setTreeError(lastErr);
      } finally {
        endSync();
      }
    },
    [transport, beginSync, endSync, pinnedPathSet]
  );

  // Single-flight: concurrent calls only queue directories; one loop drains the queue.
  const handleExpandDirs = useCallback(
    async (relPaths: string[]) => {
      if (relPaths.length === 0) return;
      for (const p of relPaths) expandPendingRef.current.add(p);
      if (expandBusyRef.current) return;
      expandBusyRef.current = true;
      beginSync();
      try {
        while (expandPendingRef.current.size > 0) {
          const batch = Array.from(expandPendingRef.current);
          expandPendingRef.current.clear();
          let ok = false;
          let lastErr = 'Could not refresh folders';
          for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length && !ok; attempt += 1) {
            if (attempt > 0) await sleep(RETRY_BACKOFF_MS[attempt - 1]);
            try {
              const res = await transport.expandDirs(batch);
              const map = res?.dirs ?? {};
              const entries = Object.entries(map);
              if (entries.length === 0 && res?.error) {
                lastErr = res.error;
                continue;
              }
              if (entries.length > 0) {
                entries.sort(([a], [b]) => a.split('/').length - b.split('/').length);
                const pinned = pinnedPathSet();
                setTree((prev) => {
                  let next = prev;
                  for (const [dirRel, children] of entries) {
                    next = applyDirChildren(next, dirRel, children, pinned);
                  }
                  return next;
                });
              }
              // Directories missing from the answer were deleted/not created yet: ignore silently.
              ok = true;
            } catch (err) {
              lastErr = err instanceof Error ? err.message : lastErr;
            }
          }
          if (ok) {
            treeErrCountRef.current = 0;
            setTreeError(null);
          } else {
            treeErrCountRef.current += 1;
            setTreeError(lastErr);
          }
        }
      } finally {
        expandBusyRef.current = false;
        endSync();
      }
    },
    [transport, beginSync, endSync, pinnedPathSet]
  );
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadStartRef = useRef<number>(0);

  useEffect(() => {
    if (reloadTick === 0) return;
    if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
    const now = Date.now();
    if (reloadStartRef.current === 0) reloadStartRef.current = now;
    // Debounce 100ms, but never wait longer than 400ms under sustained activity.
    const delay = now - reloadStartRef.current >= 400 ? 0 : 100;
    reloadTimerRef.current = setTimeout(() => {
      reloadTimerRef.current = null;
      reloadStartRef.current = 0;
      const dirs = collectLoadedDirs(treeRef.current);
      if (dirs.length > 0) {
        void handleExpandDirs(dirs);
      }
    }, delay);
    return () => {
      if (reloadTimerRef.current) {
        clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
    };
  }, [reloadTick, handleExpandDirs]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const RETRY_DELAYS_MS = [400, 1200, 2500];

    const clearRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const loadInitialSnapshot = async (attempt = 0) => {
      try {
        const snap = await transport.getSnapshot();
        if (cancelled) return;
        applySnapshot(snap);

        const needsRetry =
          (!snap.workspaceRoot || (snap.tree ?? []).length === 0) && !snap.treeMeta?.errorCode;
        if (needsRetry && attempt < RETRY_DELAYS_MS.length) {
          clearRetry();
          retryTimer = setTimeout(() => {
            void loadInitialSnapshot(attempt + 1);
          }, RETRY_DELAYS_MS[attempt]);
        } else {
          setTreeLoading(false);
        }
      } catch (err) {
        if (cancelled) return;
        if (attempt < RETRY_DELAYS_MS.length) {
          clearRetry();
          retryTimer = setTimeout(() => {
            void loadInitialSnapshot(attempt + 1);
          }, RETRY_DELAYS_MS[attempt]);
        } else {
          setTreeLoading(false);
          setTreeError(err instanceof Error ? err.message : 'Failed to load workspace tree.');
        }
      }
    };

    void loadInitialSnapshot(0);

    const unsubDelta = transport.onDelta((delta: DeltaPanelEvent) => {
      setCoreUnavailable(undefined);
      if (delta.needsSnapshot) {
        void transport
          .getSnapshot()
          .then((snap) => {
            if (!cancelled) applySnapshot(snap);
          })
          .catch(() => {});
        return;
      }
      if (delta.statuses) setStatuses(delta.statuses);
      if (delta.fileStatuses !== undefined) setFileStatuses(delta.fileStatuses);
      if (delta.gitChanges) setGitChanges(delta.gitChanges);
      if (delta.pinnedFiles) setPinnedFiles(delta.pinnedFiles);
      if (delta.agents) setAgents(delta.agents);
      if (delta.commands) setCommands(delta.commands);
      if (delta.tokenMetrics) setTokenMetrics(delta.tokenMetrics);
      if (delta.timeline) setTimeline(delta.timeline);
      if (delta.codexDiagnostics) setCodexDiagnostics(delta.codexDiagnostics);
      if (delta.updateInfo !== undefined) setUpdateInfo(delta.updateInfo);
      if (delta.lastModifiedFile !== undefined) setLastModifiedFile(delta.lastModifiedFile);
      if (delta.treeMeta) {
        setTreeMeta(delta.treeMeta);
      }
      if (delta.treeChanged) {
        if (delta.tree) {
          setTreeFromWorker(delta.tree);
          setTreeLoading(false);
          setTreeError(null);
          clearRetry();
        } else {
          void transport
            .getSnapshot()
            .then((snap) => {
              if (cancelled) return;
              setTreeFromWorker(snap.tree ?? []);
              setTreeMeta(snap.treeMeta ?? null);
              setTreeLoading(false);
              setTreeError(null);
              clearRetry();
            })
            .catch((err) => {
              if (cancelled) return;
              setTreeLoading(false);
              setTreeError(
                err instanceof Error ? err.message : 'Failed to refresh workspace tree.'
              );
            });
        }
      }
      if (delta.lastModifiedFile) {
        setSelectedPath(delta.lastModifiedFile);
      }

      const curSettings = settingsRef.current;
      if (curSettings.soundEnabled) {
        // Sound cue on guarded file write
        for (const [relPath, entry] of Object.entries(delta.statuses ?? {})) {
          if (
            entry.isGuarded &&
            (entry.state === 'writing' || entry.state === 'creating' || entry.state === 'deleting')
          ) {
            const stamp = `${relPath}:${entry.updatedAt}`;
            if (stamp !== lastGuardedStampRef.current) {
              lastGuardedStampRef.current = stamp;
              playChime('warn');
            }
          }
        }

        // Sound cue on context threshold cross (model-aware)
        if (delta.tokenMetrics) {
          const ctxTok = delta.tokenMetrics.contextTokens ?? 0;
          const ctxEval = evaluateContextUsage(
            ctxTok,
            delta.tokenMetrics.activeModel,
            curSettings
          );
          if (ctxTok < ctxEval.compactTokens * 0.7) {
            contextChimedRef.current = false;
          } else if (!contextChimedRef.current && ctxEval.level === 'high') {
            contextChimedRef.current = true;
            playChime('warn');
          }
        }

        // Sound cue when long-running agent transitions from working to idle
        if (delta.agents) {
          const anyWorking = delta.agents.some((a) => a.status === 'working');
          const now = Date.now();
          if (anyWorking) {
            if (workingSinceRef.current === null) workingSinceRef.current = now;
          } else if (workingSinceRef.current !== null) {
            const elapsedSec = (now - workingSinceRef.current) / 1000;
            workingSinceRef.current = null;
            if (elapsedSec >= curSettings.longRunThresholdSec) {
              playChime('done');
            }
          }
        }
      }
    });

    const unsubSwitch = transport.onWorkspaceSwitched((snap: WorkspaceSnapshot) => {
      clearRetry();
      applySnapshot(snap);
      if (snap.workspaceRoot && (snap.tree ?? []).length === 0 && !snap.treeMeta?.errorCode) {
        setTreeLoading(true);
        void transport
          .getSnapshot()
          .then((fullSnap) => {
            if (cancelled) return;
            applySnapshot(fullSnap);
            setTreeLoading(false);
          })
          .catch((err) => {
            if (cancelled) return;
            setTreeLoading(false);
            setTreeError(err instanceof Error ? err.message : 'Failed to load workspace tree.');
          });
      } else {
        setTreeLoading(false);
      }
    });

    const unsubTheme = transport.onTheme((scheme) => {
      setColorScheme(scheme);
    });

    const themeObserver = new MutationObserver(() => {
      setColorScheme(detectColorScheme());
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    setColorScheme(detectColorScheme());

    return () => {
      cancelled = true;
      clearRetry();
      unsubDelta();
      unsubSwitch();
      unsubTheme();
      themeObserver.disconnect();
    };
  }, [applySnapshot, setTreeFromWorker, transport]);

  useEffect(() => {
    void transport.getUsageSummary().then((s) => {
      if (s) setUsageSummary(s);
    }).catch(() => {});
  }, [transport, tokenMetrics.totalTurns]);

  const handleSwitchDataDir = useCallback(
    async (dataDir: string, migrate: boolean) => {
      const res = await transport.switchDataDir(dataDir, migrate);
      if (res.ok) {
        setSettings((prev) => ({ ...prev, dataDir: res.dataDir }));
        void transport.getUsageSummary().then((s) => {
          if (s) setUsageSummary(s);
        }).catch(() => {});
      }
      return res;
    },
    [transport]
  );

  const handleOpenFile = useCallback(
    async (relPath: string) => {
      setSelectedPath(relPath);
      try {
        const res = await transport.openInEditor(relPath);
        if (!res.opened) {
          setEditorNotice(res.error ?? `Unable to open ${relPath} in Orca editor.`);
        } else {
          setEditorNotice(null);
        }
      } catch (err) {
        setEditorNotice(err instanceof Error ? err.message : `Unable to open ${relPath} in Orca editor.`);
      }
    },
    [transport]
  );

  useEffect(() => {
    if (!editorNotice) return;
    const timer = setTimeout(() => setEditorNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [editorNotice]);

  const handleRefreshTree = useCallback(async () => {
    setTreeLoading(true);
    setTreeError(null);
    try {
      const res = await transport.refreshTree();
      setTreeFromWorker(res.tree);
      setTreeMeta(res.treeMeta);
    } catch (err) {
      setTreeError(err instanceof Error ? err.message : 'Failed to refresh workspace tree.');
    } finally {
      setTreeLoading(false);
    }
  }, [transport]);

  const handleInspectInAgents = (relPath: string) => {
    setSelectedPath(relPath);
    setInspectedFile(relPath);
    setActiveTab('agents');
  };

  useEffect(() => {
    if (!wsPickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wsPickerRef.current && !wsPickerRef.current.contains(e.target as Node)) {
        setWsPickerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWsPickerOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [wsPickerOpen]);

  const handleToggleWsPicker = async () => {
    const nextOpen = !wsPickerOpen;
    setWsPickerOpen(nextOpen);
    if (nextOpen) {
      try {
        const list = await transport.listWorkspaces();
        setWsList(Array.isArray(list) ? list : []);
      } catch {
        setWsList([]);
      }
    }
  };

  const handleSelectWorkspace = async (id: string) => {
    setWsPickerOpen(false);
    try {
      const snap = await transport.selectWorkspace(id);
      applySnapshot(snap);
      setTreeLoading(false);
    } catch {
      // ignore switch error
    }
  };

  const handleResyncWorkspace = useCallback(async (): Promise<boolean> => {
    if (resyncBusy) return false;
    setResyncBusy(true);
    try {
      const snap = await transport.resyncWorkspace();
      applySnapshot(snap);
      setTreeLoading(false);
      return true;
    } catch {
      return false;
    } finally {
      setResyncBusy(false);
    }
  }, [applySnapshot, resyncBusy, transport]);

  const handleRestartCore = useCallback(async (): Promise<boolean> => {
    try {
      const res = await transport.restartCore();
      if (res.snapshot) {
        applySnapshot(res.snapshot);
        setTreeLoading(false);
      }
      return Boolean(res.ok);
    } catch {
      return false;
    }
  }, [applySnapshot, transport]);

  const handleClearLocalData = useCallback(
    async (scope: 'project' | 'all'): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await transport.clearLocalData(scope);
        if (res.ok && res.snapshot) {
          applySnapshot(res.snapshot);
          setTreeLoading(false);
          void transport.getUsageSummary().then((s) => {
            if (s) setUsageSummary(s);
          });
        }
        return { ok: Boolean(res.ok), error: res.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    [applySnapshot, transport]
  );

  const handleUpdateSettings = async (partial: Partial<PluginSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...partial,
      enabledProviders: {
        ...prev.enabledProviders,
        ...(partial.enabledProviders ?? {}),
      },
    }));
    try {
      const updated = await transport.updateSettings(partial);
      setSettings({
        ...DEFAULT_PLUGIN_SETTINGS,
        ...updated,
        guardedPaths: Array.isArray(updated.guardedPaths)
          ? updated.guardedPaths
          : DEFAULT_PLUGIN_SETTINGS.guardedPaths,
        enabledProviders: {
          ...DEFAULT_PLUGIN_SETTINGS.enabledProviders,
          ...(updated.enabledProviders ?? {}),
        },
      });
      if (partial.customModelRates !== undefined) {
        void transport.getUsageSummary().then((s) => {
          if (s) setUsageSummary(s);
        });
      }
    } catch {
      // Keep optimistic update
    }
  };

  useEffect(() => {
    void transport
      .getAccessKeyStatus()
      .then((s) => {
        if (s) setAccessKeyStatus(s);
      })
      .catch(() => {});
  }, [transport]);

  useEffect(() => {
    if (!updatePromptOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (updateWrapRef.current && !updateWrapRef.current.contains(e.target as Node)) {
        setUpdatePromptOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setUpdatePromptOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [updatePromptOpen]);

  const handleSetAccessKey = useCallback(
    async (key: string | null): Promise<AccessKeyStatus | null> => {
      try {
        const res = await transport.setAccessKey(key);
        setAccessKeyStatus(res);
        return res;
      } catch {
        return null;
      }
    },
    [transport]
  );

  const handleInstallUpdate = useCallback(
    async (overrideKey?: string) => {
      if (!updateInfo || updatePhase !== null) return;
      setUpdatePhase('updating');
      setUpdateError(null);
      try {
        const res = await transport.installUpdate({
          version: updateInfo.latestVersion,
          ...(overrideKey?.trim() ? { key: overrideKey.trim() } : {}),
        });
        if (res.ok && res.installing) {
          setUpdatePhase('installing');
          setUpdatePromptOpen(false);
          setUpdateKeyInput('');
          if (res.maskedKey) {
            setAccessKeyStatus({ hasKey: true, maskedKey: res.maskedKey });
          }
          return;
        }
        setUpdatePhase(null);
        setUpdateError(res.error ?? 'Failed to install update.');
        if (res.needKey) {
          setAccessKeyStatus({ hasKey: false, maskedKey: null });
        }
        setUpdatePromptOpen(true);
      } catch (err) {
        setUpdatePhase(null);
        setUpdateError(err instanceof Error ? err.message : 'Update failed.');
        setUpdatePromptOpen(true);
      }
    },
    [transport, updateInfo, updatePhase]
  );

  const activeCount = Object.values(statuses ?? {}).filter(
    (s) => s.state !== 'idle' && s.state !== 'recently_modified'
  ).length;
  const workingAgents = agents.filter((a) => a.status === 'working').length;

  return (
    <div className="ag-app">
      <PanelErrorBoundary resetKey="chrome">
      <div className="ag-topbar">
        <div className="ag-workspace-badge" ref={wsPickerRef}>
          <button
            type="button"
            className="ag-workspace-picker-btn"
            onClick={() => void handleToggleWsPicker()}
            title={workspaceRoot ? `${workspaceRoot} — Click to switch workspace` : 'Switch workspace'}
            aria-expanded={wsPickerOpen}
          >
            <span className="ag-workspace-name">{workspaceName ?? 'Agent Live Explorer'}</span>
            <span className="ag-workspace-caret" aria-hidden="true">▾</span>
          </button>
          {branch && <span className="ag-branch-pill ag-branch-name">{branch}</span>}
          {bgSyncing && (
            <span
              className="ag-syncing-dot"
              title="Syncing workspace..."
              aria-label="Syncing workspace"
            />
          )}
          {wsPickerOpen && (
            <div className="ag-workspace-popover" role="listbox" aria-label="Workspaces">
              {wsList.length === 0 ? (
                <div className="ag-workspace-empty">No workspaces found</div>
              ) : (
                wsList.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    role="option"
                    aria-selected={Boolean(w.active)}
                    className={`ag-workspace-option ${w.active ? 'active' : ''}`}
                    onClick={() => void handleSelectWorkspace(w.id)}
                    title={w.rootPath}
                  >
                    <span className="ag-workspace-opt-name">{w.name}</span>
                    <span className="ag-workspace-opt-path">{w.rootPath}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
        <div className="ag-topbar-actions">
          <div className="ag-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'files'}
              className={`ag-tab-btn ${activeTab === 'files' ? 'active' : ''}`}
              onClick={() => setActiveTab('files')}
            >
              Files
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'agents'}
              className={`ag-tab-btn ${activeTab === 'agents' ? 'active' : ''}`}
              onClick={() => setActiveTab('agents')}
            >
              Agents
              {(workingAgents > 0 || agents.length > 0) && (
                <span className="ag-tab-badge">
                  {workingAgents > 0 ? workingAgents : agents.length}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'timeline'}
              className={`ag-tab-btn ${activeTab === 'timeline' ? 'active' : ''}`}
              onClick={() => setActiveTab('timeline')}
            >
              Timeline
              {timeline.length > 0 && <span className="ag-tab-badge">{timeline.length}</span>}
            </button>
          </div>

          <ConversationSwitcher
            conversations={conversations}
            follow={follow}
            activeRootId={activeRootId}
            onPin={(id) => setFollow({ mode: 'pinned', pinnedId: id, autoId: id, lastSwitchAt: Date.now() })}
            onAuto={() => setFollow({ ...INITIAL_FOLLOW, lastSwitchAt: Date.now() })}
          />

          <button
            type="button"
            className={`ag-icon-btn ${resyncBusy ? 'spinning' : ''}`}
            disabled={resyncBusy}
            onClick={() => void handleResyncWorkspace()}
            title="Clear RAM cache & resync workspace"
            aria-label="Clear RAM cache & resync workspace"
          >
            ↻
          </button>

          <SettingsPopover
            settings={settings}
            currentDataDir={usageSummary?.dataDir}
            codexDiagnostics={codexDiagnostics}
            providerBilling={providerBilling}
            onUpdateSettings={handleUpdateSettings}
            onSwitchDataDir={handleSwitchDataDir}
            onResyncWorkspace={handleResyncWorkspace}
            onRestartCore={handleRestartCore}
            onClearLocalData={handleClearLocalData}
            accessKeyStatus={accessKeyStatus}
            onSetAccessKey={handleSetAccessKey}
          />

          {updateInfo && dismissedUpdateVer !== updateInfo.latestVersion && (
            <div className="ag-update-wrap" ref={updateWrapRef}>
              <span
                className="ag-update-pill"
                title={
                  updatePhase === 'installing'
                    ? `Installing v${updateInfo.latestVersion}... Orca will reload the plugin.`
                    : `Update available: v${updateInfo.latestVersion} (current v${updateInfo.currentVersion}). Click for 1-click update.`
                }
              >
                <button
                  type="button"
                  className="ag-update-copy"
                  disabled={updatePhase !== null}
                  onClick={() => void handleInstallUpdate()}
                >
                  {updatePhase === 'updating'
                    ? 'Updating...'
                    : updatePhase === 'installing'
                      ? 'Installing...'
                      : `↑ v${updateInfo.latestVersion}`}
                </button>
                <button
                  type="button"
                  className="ag-update-dismiss"
                  aria-label="Dismiss update notice"
                  onClick={() => {
                    setDismissedUpdateVer(updateInfo.latestVersion);
                    setUpdatePromptOpen(false);
                    try {
                      localStorage.setItem(DISMISSED_UPDATE_KEY, updateInfo.latestVersion);
                    } catch {
                      // ignore storage errors
                    }
                  }}
                >
                  ×
                </button>
              </span>

              {updatePromptOpen && (
                <div className="ag-update-popover" role="dialog" aria-label="Install update">
                  <div className="ag-settings-label">
                    Update to v{updateInfo.latestVersion}
                  </div>
                  {updateError && <div className="ag-update-err">{updateError}</div>}
                  <div className="ag-guarded-add">
                    <input
                      type="password"
                      className="ag-tree-filter"
                      placeholder="ALE-XXXX-XXXX-XXXX"
                      aria-label="Release access key"
                      value={updateKeyInput}
                      onChange={(e) => setUpdateKeyInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && updateKeyInput.trim()) {
                          e.preventDefault();
                          void handleInstallUpdate(updateKeyInput);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ag-btn"
                      disabled={updatePhase !== null || !updateKeyInput.trim()}
                      onClick={() => void handleInstallUpdate(updateKeyInput)}
                    >
                      Save &amp; Update
                    </button>
                  </div>
                  <div className="ag-update-popover-foot">
                    <span className="ag-settings-hint">Key is saved locally after verification.</span>
                    <button
                      type="button"
                      className="ag-btn"
                      onClick={() => {
                        void copyToClipboard(updateInfo.command).then((ok) => {
                          if (ok) {
                            setUpdateCopied(true);
                            setTimeout(() => setUpdateCopied(false), 2000);
                          }
                        });
                      }}
                    >
                      {updateCopied ? 'Copied!' : 'Copy CLI'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <span
            className={`ag-branch-pill ag-active-pill ${activeCount > 0 ? 'active' : ''}`}
            title="Active files in current workspace"
          >
            {activeCount > 0 ? `${activeCount} active` : 'Idle'}
          </span>
        </div>
      </div>

      <TokenRibbon
        metrics={tokenMetrics}
        agents={agents}
        settings={settings}
        usageSummary={usageSummary}
        providerBilling={providerBilling}
      />
      </PanelErrorBoundary>

      <PanelErrorBoundary resetKey={`${activeTab}:${workspaceRoot ?? ''}`}>
      {coreUnavailable ? (
        <div className="ag-error-banner" style={{ margin: 12 }}>
          <div><strong>ale-core</strong> binary is unavailable</div>
          <div style={{ fontSize: 11, opacity: 0.85, wordBreak: 'break-all' }}>
            {coreUnavailable.binPath} ({coreUnavailable.error})
          </div>
          <button
            type="button"
            className="ag-btn"
            onClick={() => {
              void transport.getSnapshot().then(applySnapshot).catch(() => {});
            }}
          >
            Retry
          </button>
        </div>
      ) : activeTab === 'files' ? (
        <div className="ag-files-tab ag-tab-panel">
          {editorNotice && (
            <div className="ag-tree-notice" role="alert">
              <span>{editorNotice}</span>
              <button
                type="button"
                className="ag-icon-btn"
                onClick={() => setEditorNotice(null)}
                aria-label="Dismiss error"
              >
                ×
              </button>
            </div>
          )}
          <LiveFileTree
            key={workspaceRoot ?? 'none'}
            tree={tree}
            treeMeta={treeMeta}
            treeLoading={treeLoading}
            treeError={treeError}
            statuses={statuses}
            gitChanges={gitChanges}
            selectedPath={selectedPath}
            workspaceRoot={workspaceRoot}
            autoExpandActiveFolders={settings.autoExpandActiveFolders}
            onSelectFile={setSelectedPath}
            onOpenFile={(p) => void handleOpenFile(p)}
            onInspectInAgents={handleInspectInAgents}
            guardedPaths={Array.isArray(settings.guardedPaths) ? settings.guardedPaths : []}
            onToggleGuard={(pattern) => {
              const cur = Array.isArray(settings.guardedPaths) ? settings.guardedPaths : [];
              const next = cur.includes(pattern) ? cur.filter((p) => p !== pattern) : [...cur, pattern];
              void handleUpdateSettings({ guardedPaths: next });
            }}
            onRevealInFolder={(p) => transport.revealInFolder(p).catch(() => ({ ok: false }))}
            onRevertFile={async (p) => {
              try {
                const res = await transport.revertFile(p);
                if (!res.reverted) {
                  setEditorNotice(res.error ?? `Failed to revert ${p}.`);
                }
                return res;
              } catch (err) {
                setEditorNotice(err instanceof Error ? err.message : `Failed to revert ${p}.`);
                return { reverted: false };
              }
            }}
            onRefreshTree={() => void handleRefreshTree()}
            onExpandDir={handleExpandDir}
            onExpandDirs={handleExpandDirs}
            isSyncing={isSyncing}
            onRetryTree={() => void handleRefreshTree()}
          />
          <ActiveFilesDock
            pinnedFiles={pinnedFiles}
            selectedPath={selectedPath}
            onSelect={(p) => void handleOpenFile(p)}
          />
        </div>
      ) : activeTab === 'agents' ? (
        <div className="ag-agents-wrap ag-tab-panel">
          <AgentsMonitor
            key={workspaceRoot ?? 'none'}
            agents={agents}
            commands={commands}
            statuses={statuses}
            settings={settings}
            lastModifiedFile={lastModifiedFile}
            inspectedFile={inspectedFile}
            workspaceRoot={workspaceRoot}
            colorScheme={colorScheme}
            loadDiff={(p, m) => transport.getFileDiff(p, m)}
            onRevealMasked={(p) => transport.revealMaskedFile(p)}
            onOpenInEditor={(p) => transport.openInEditor(p)}
            onRevertFile={(p) => transport.revertFile(p)}
            onClearInspectedFile={() => setInspectedFile(null)}
            onClearCommands={() => transport.clearCompletedCommands().catch(() => undefined)}
          />
        </div>
      ) : (
        <div className="ag-timeline-wrap ag-tab-panel">
          <AgentTimeline
            key={`${workspaceRoot ?? 'none'}:${follow.mode === 'pinned' ? (activeRootId ?? 'none') : 'auto'}`}
            agents={agents}
            timeline={timeline}
            settings={settings}
            usageSummary={usageSummary}
            onQueryLogs={(cursorTs, cursorId, query) =>
              transport.queryActivityLogs({
                sessionId: follow.mode === 'pinned' ? (activeRootId ?? undefined) : undefined,
                cursorTs,
                cursorId,
                query,
                limit: 50,
              })
            }
          />
        </div>
      )}
      </PanelErrorBoundary>
    </div>
  );
}

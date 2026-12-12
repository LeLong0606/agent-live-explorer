import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentInfo,
  CommandWindowEntry,
  DeltaPanelEvent,
  DiffPayload,
  FileStatusEntry,
  TimelineEvent,
  TokenMetrics,
  TreeNode,
  WorkspaceSnapshot,
} from '../shared/types.ts';
import { AgentTimeline } from './components/AgentTimeline.tsx';
import { LiveCodeFrame } from './components/LiveCodeFrame.tsx';
import { LiveFileTree } from './components/LiveFileTree.tsx';
import { MiniDesktop } from './components/MiniDesktop.tsx';
import { PinnedActiveBar } from './components/PinnedActiveBar.tsx';
import { SplitContainer } from './components/SplitContainer.tsx';
import { TokenRibbon } from './components/TokenRibbon.tsx';
import { createTransport } from './transport.ts';

const EMPTY_METRICS: TokenMetrics = {
  contextTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTurns: 0,
};

export function App() {
  const transport = useMemo(() => createTransport(), []);
  const [activeTab, setActiveTab] = useState<'explorer' | 'desktop' | 'timeline'>('explorer');
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [popupsEnabled, setPopupsEnabled] = useState(true);
  const [popupsMenuOpen, setPopupsMenuOpen] = useState(false);
  const popupsMenuRef = useRef<HTMLDivElement | null>(null);
  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [statuses, setStatuses] = useState<Record<string, FileStatusEntry>>({});
  const [pinnedFiles, setPinnedFiles] = useState<FileStatusEntry[]>([]);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [commands, setCommands] = useState<CommandWindowEntry[]>([]);
  const [tokenMetrics, setTokenMetrics] = useState<TokenMetrics>(EMPTY_METRICS);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [lastModifiedFile, setLastModifiedFile] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [autoFollow, setAutoFollow] = useState(true);
  const [mode, setMode] = useState<'focused' | 'full'>('focused');
  const [diff, setDiff] = useState<DiffPayload | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [animateStream, setAnimateStream] = useState(false);
  const [streamTriggerId, setStreamTriggerId] = useState(0);
  const [colorScheme, setColorScheme] = useState<'dark' | 'light'>(() =>
    document.documentElement.classList.contains('light') ? 'light' : 'dark'
  );

  const autoFollowRef = useRef(autoFollow);
  autoFollowRef.current = autoFollow;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const lastEventStampRef = useRef<string | null>(null);

  const loadDiff = useCallback(
    async (relPath: string, diffMode: 'focused' | 'full') => {
      setDiffLoading(true);
      try {
        const res = await transport.getFileDiff(relPath, diffMode);
        setDiff(res);
      } catch (err) {
        console.error('[antigravity-live-explorer] getFileDiff failed:', err);
      } finally {
        setDiffLoading(false);
      }
    },
    [transport]
  );

  const applySnapshot = useCallback(
    (snap: WorkspaceSnapshot) => {
      setWorkspaceRoot(snap.workspaceRoot);
      setWorkspaceName(snap.workspaceName);
      setBranch(snap.branch);
      setTree(snap.tree);
      setStatuses(snap.statuses);
      setPinnedFiles(snap.pinnedFiles);
      setAgents(snap.agents ?? []);
      setCommands(snap.commands ?? []);
      setTokenMetrics(snap.tokenMetrics ?? EMPTY_METRICS);
      setTimeline(snap.timeline ?? []);
      setPopupsEnabled(snap.settings?.nativePopupsEnabled ?? true);
      setLastModifiedFile(snap.lastModifiedFile);
      if (snap.lastModifiedFile) {
        setSelectedPath(snap.lastModifiedFile);
        void loadDiff(snap.lastModifiedFile, modeRef.current);
      } else {
        setSelectedPath(null);
        setDiff(null);
      }
    },
    [loadDiff]
  );

  useEffect(() => {
    void transport.getSnapshot().then(applySnapshot);

    const unsubDelta = transport.onDelta((delta: DeltaPanelEvent) => {
      setStatuses(delta.statuses);
      setPinnedFiles(delta.pinnedFiles);
      if (delta.agents) setAgents(delta.agents);
      if (delta.commands) setCommands(delta.commands);
      if (delta.tokenMetrics) setTokenMetrics(delta.tokenMetrics);
      if (delta.timeline) setTimeline(delta.timeline);
      setLastModifiedFile(delta.lastModifiedFile);
      if (delta.treeChanged) {
        if (delta.tree) {
          setTree(delta.tree);
        } else {
          void transport.getSnapshot().then((snap) => setTree(snap.tree));
        }
      }
      if (autoFollowRef.current && delta.lastModifiedFile) {
        const entry = delta.statuses[delta.lastModifiedFile];
        const stamp = `${delta.lastModifiedFile}:${entry?.updatedAt ?? 0}`;
        if (stamp !== lastEventStampRef.current) {
          lastEventStampRef.current = stamp;
          setSelectedPath(delta.lastModifiedFile);
          setAnimateStream(true);
          setStreamTriggerId((id) => id + 1);
          void loadDiff(delta.lastModifiedFile, modeRef.current);
        }
      }
    });

    const unsubSwitch = transport.onWorkspaceSwitched((snap: WorkspaceSnapshot) => {
      applySnapshot(snap);
      if (snap.workspaceRoot && snap.tree.length === 0) {
        void transport.getSnapshot().then(applySnapshot);
      }
    });

    const unsubTheme = transport.onTheme((scheme) => {
      setColorScheme(scheme);
    });

    return () => {
      unsubDelta();
      unsubSwitch();
      unsubTheme();
    };
  }, [applySnapshot, loadDiff, transport]);

  const handleManualSelect = (relPath: string) => {
    setAutoFollow(false);
    setAnimateStream(false);
    setSelectedPath(relPath);
    void loadDiff(relPath, mode);
  };

  const handleToggleAutoFollow = () => {
    setAutoFollow((prev) => {
      const next = !prev;
      if (next && selectedPath) {
        void loadDiff(selectedPath, mode);
      }
      return next;
    });
  };

  const handleToggleMode = () => {
    setMode((prev) => {
      const next = prev === 'focused' ? 'full' : 'focused';
      if (selectedPath) void loadDiff(selectedPath, next);
      return next;
    });
  };

  const handleRevealMasked = async (relPath: string) => {
    await transport.revealMaskedFile(relPath);
    void loadDiff(relPath, mode);
  };

  const handleTogglePopups = async () => {
    const next = !popupsEnabled;
    setPopupsEnabled(next);
    await transport.updateSettings({ nativePopupsEnabled: next });
  };

  const handleTestPopup = async () => {
    await transport.testNativePopup();
  };

  const handleKillPopups = async () => {
    await transport.killNativePopups();
  };

  const handleOpenInEditor = (relPath: string) => transport.openInEditor(relPath);

  const handleRevertFile = async (relPath: string) => {
    const res = await transport.revertFile(relPath);
    if (res.reverted) {
      void loadDiff(relPath, mode);
    }
    return res;
  };

  useEffect(() => {
    if (!popupsMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (popupsMenuRef.current && !popupsMenuRef.current.contains(e.target as Node)) {
        setPopupsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopupsMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [popupsMenuOpen]);

  const activeCount = Object.values(statuses).filter((s) => s.state !== 'idle').length;
  const workingAgents = agents.filter((a) => a.status === 'working').length;

  return (
    <div className="ag-app">
      <div className="ag-topbar">
        <div className="ag-workspace-badge">
          <span className="ag-workspace-name">{workspaceName ?? 'Antigravity Live Explorer'}</span>
          {branch && <span className="ag-branch-pill ag-branch-name">{branch}</span>}
        </div>
        <div className="ag-topbar-actions">
          <div className="ag-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'explorer'}
              className={`ag-tab-btn ${activeTab === 'explorer' ? 'active' : ''}`}
              onClick={() => setActiveTab('explorer')}
            >
              Explorer
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'desktop'}
              className={`ag-tab-btn ${activeTab === 'desktop' ? 'active' : ''}`}
              onClick={() => setActiveTab('desktop')}
            >
              Desktop
              {workingAgents > 0 && <span className="ag-tab-badge">{workingAgents}</span>}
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

          <div className="ag-popups-menu" ref={popupsMenuRef}>
            <button
              type="button"
              className={`ag-btn ${popupsEnabled ? 'active' : ''}`}
              aria-expanded={popupsMenuOpen}
              aria-haspopup="menu"
              onClick={() => setPopupsMenuOpen((prev) => !prev)}
              title="Native PowerShell Popup Controls"
            >
              <span className={`ag-popups-dot ${popupsEnabled ? 'on' : ''}`} aria-hidden="true" />
              <span>Popups</span>
            </button>
            {popupsMenuOpen && (
              <div className="ag-popover-dropdown" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="ag-popover-item"
                  onClick={() => {
                    void handleTogglePopups();
                    setPopupsMenuOpen(false);
                  }}
                >
                  <span>{popupsEnabled ? 'Disable Auto Popups' : 'Enable Auto Popups'}</span>
                  <span className="ag-popover-hint">{popupsEnabled ? 'ON' : 'OFF'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ag-popover-item"
                  onClick={() => {
                    void handleTestPopup();
                    setPopupsMenuOpen(false);
                  }}
                >
                  <span>Test Popup</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ag-popover-item danger"
                  onClick={() => {
                    void handleKillPopups();
                    setPopupsMenuOpen(false);
                  }}
                >
                  <span>Kill All Popups</span>
                </button>
              </div>
            )}
          </div>

          <span
            className={`ag-branch-pill ag-active-pill ${activeCount > 0 ? 'ag-state-reading' : ''}`}
            title="Active files in current workspace"
          >
            {activeCount > 0 ? `${activeCount} active` : 'Idle'}
          </span>
        </div>
      </div>

      <TokenRibbon metrics={tokenMetrics} agents={agents} />

      {activeTab === 'explorer' ? (
        <SplitContainer
          collapsed={treeCollapsed}
          topPane={
            <>
              <PinnedActiveBar
                pinnedFiles={pinnedFiles}
                selectedPath={selectedPath}
                onSelect={handleManualSelect}
              />
              <LiveFileTree
                key={workspaceRoot ?? 'none'}
                tree={tree}
                statuses={statuses}
                selectedPath={selectedPath}
                onSelectFile={handleManualSelect}
              />
            </>
          }
          bottomPane={
            <LiveCodeFrame
              diff={diff}
              loading={diffLoading}
              autoFollow={autoFollow}
              mode={mode}
              colorScheme={colorScheme}
              animateStream={animateStream}
              streamTriggerId={streamTriggerId}
              onToggleAutoFollow={handleToggleAutoFollow}
              onToggleMode={handleToggleMode}
              onRevealMasked={(p) => void handleRevealMasked(p)}
              onOpenInEditor={handleOpenInEditor}
              onRevertFile={handleRevertFile}
              treeCollapsed={treeCollapsed}
              onToggleTree={() => setTreeCollapsed((c) => !c)}
            />
          }
        />
      ) : activeTab === 'desktop' ? (
        <MiniDesktop
          key={workspaceRoot ?? 'none'}
          agents={agents}
          commands={commands}
          statuses={statuses}
          lastModifiedFile={lastModifiedFile}
          colorScheme={colorScheme}
          loadDiff={(p, m) => transport.getFileDiff(p, m)}
          onRevealMasked={(p) => transport.revealMaskedFile(p)}
          onClearCommands={() => transport.clearCompletedCommands()}
        />
      ) : (
        <AgentTimeline agents={agents} timeline={timeline} />
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  FileActivityState,
  FileStatusEntry,
  GitFileChange,
  GitStatusCode,
  TreeNode,
  TreeScanMeta,
} from '../../shared/types.ts';
import { copyToClipboard, formatAbsolutePath } from '../utils/clipboard.ts';
import { CheckIcon, ChevronIcon, CopyIcon, FileTypeIcon, FolderIcon } from './FileIcon.tsx';
import { TreeContextMenu, type MenuItem } from './TreeContextMenu.tsx';

type Props = {
  tree: TreeNode[];
  treeMeta?: TreeScanMeta | null;
  treeLoading?: boolean;
  treeError?: string | null;
  statuses: Record<string, FileStatusEntry>;
  gitChanges?: Record<string, GitFileChange>;
  selectedPath: string | null;
  workspaceRoot: string | null;
  autoExpandActiveFolders?: boolean;
  onSelectFile: (relPath: string) => void;
  onOpenFile?: (relPath: string) => void;
  guardedPaths?: string[];
  onToggleGuard?: (pattern: string) => void;
  ignoredPaths?: string[];
  onToggleIgnore?: (pattern: string) => void;
  onRevealInFolder?: (relPath: string) => void | Promise<unknown>;
  onRevertFile?: (relPath: string) => void | Promise<unknown>;
  onRefreshTree?: () => void;
  isSyncing?: boolean;
  onRetryTree?: () => void;
  onExpandDir?: (relPath: string) => void | Promise<void>;
  onExpandDirs?: (relPaths: string[]) => void | Promise<void>;
};

type FlatRow = {
  node: TreeNode;
  isExpanded: boolean;
  ancestorPaths: string[];
};

const STATE_RANK: Record<FileActivityState, number> = {
  idle: 0,
  recently_modified: 1,
  reading: 2,
  writing: 3,
  creating: 4,
  deleting: 5,
};

const STATUS_LABELS: Record<Exclude<FileActivityState, 'idle'>, string> = {
  reading: 'Read',
  writing: 'Edit',
  creating: 'Create',
  deleting: 'Del',
  recently_modified: 'M',
};

function getGuideClass(info?: { state: FileActivityState; isGuarded: boolean }): string {
  if (!info || info.state === 'idle') return '';
  if (info.isGuarded || info.state === 'deleting') return 'ag-guide-guarded';
  if (info.state === 'creating') return 'ag-guide-creating';
  if (info.state === 'writing') return 'ag-guide-writing';
  if (info.state === 'reading') return 'ag-guide-reading';
  return 'ag-guide-saved';
}

function isMutedFileName(name: string): boolean {
  return name.startsWith('.') || name.endsWith('.lock') || name === 'package-lock.json';
}

const GIT_PRIORITY: Record<GitStatusCode, number> = {
  '!': 6,
  D: 5,
  R: 4,
  M: 3,
  A: 2,
  U: 1,
  '?': 1,
};

function gitStatusKey(status: GitStatusCode): string {
  if (status === '!') return 'conflict';
  if (status === '?') return 'U';
  return status;
}

function gitStatusLabel(change: GitFileChange): string {
  const base =
    change.status === '!'
      ? 'Merge Conflict'
      : change.status === 'M'
        ? 'Modified'
        : change.status === 'A'
          ? 'Added (Staged)'
          : change.status === 'D'
            ? 'Deleted'
            : change.status === 'R'
              ? 'Renamed'
              : 'Untracked';
  if (change.staged && change.unstaged && change.status !== '!') {
    return `${base} (Staged & Unstaged)`;
  }
  if (change.staged && change.status !== 'A') {
    return `${base} (Staged)`;
  }
  return base;
}

export function LiveFileTree({
  tree,
  treeMeta = null,
  treeLoading = false,
  treeError = null,
  statuses,
  gitChanges = {},
  selectedPath,
  workspaceRoot,
  autoExpandActiveFolders = true,
  onSelectFile,
  onOpenFile,
  guardedPaths = [],
  onToggleGuard,
  ignoredPaths = [],
  onToggleIgnore,
  onRevealInFolder,
  onRevertFile,
  onRefreshTree,
  isSyncing = false,
  onRetryTree,
  onExpandDir,
  onExpandDirs,
}: Props) {
  const parentRef = useRef<HTMLDivElement | null>(null);
  const lastAutoScrolledRef = useRef<string | null>(null);
  const lastScrollTimeRef = useRef<number>(0);
  const userScrolledUntilRef = useRef<number>(0);
  const pendingScrollTargetRef = useRef<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyAllTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [filterText, setFilterText] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [copiedAllChanged, setCopiedAllChanged] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    node: TreeNode;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copyAllTimerRef.current) clearTimeout(copyAllTimerRef.current);
    };
  }, []);

  const handleCopyPath = async (relPath: string, absolute: boolean) => {
    const text = absolute ? formatAbsolutePath(workspaceRoot, relPath) : relPath;
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopiedPath(relPath);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedPath(null);
      copyTimerRef.current = null;
    }, 1200);
  };

  const ancestorStateMap = useMemo(() => {
    const map = new Map<string, { state: FileActivityState; isGuarded: boolean }>();
    for (const [relPath, entry] of Object.entries(statuses)) {
      if (entry.state === 'idle') continue;
      const parts = relPath.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const dirPath = parts.slice(0, i).join('/');
        const prev = map.get(dirPath);
        if (
          !prev ||
          STATE_RANK[entry.state] > STATE_RANK[prev.state] ||
          (entry.isGuarded && !prev.isGuarded)
        ) {
          map.set(dirPath, {
            state: entry.state,
            isGuarded: prev?.isGuarded || entry.isGuarded,
          });
        }
      }
    }
    return map;
  }, [statuses]);

  useEffect(() => {
    if (!autoExpandActiveFolders) return;
    const activeDirs: string[] = [];
    for (const [relPath, entry] of Object.entries(statuses)) {
      if (entry.state === 'idle' || !entry.agentId) continue;
      const parts = relPath.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        activeDirs.push(parts.slice(0, i).join('/'));
      }
    }
    if (activeDirs.length === 0) return;
    setExpandedDirs((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const dir of activeDirs) {
        if (!next.has(dir)) {
          next.add(dir);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [statuses, autoExpandActiveFolders]);

  const changedPaths = useMemo(() => {
    const set = new Set<string>();
    for (const g of Object.values(gitChanges)) {
      if (g.status !== 'D') set.add(g.relPath);
    }
    for (const [relPath, st] of Object.entries(statuses)) {
      if (gitChanges[relPath]?.status === 'D') continue;
      if (st.state === 'writing' || st.state === 'creating' || st.state === 'recently_modified') {
        set.add(relPath);
      }
    }
    return Array.from(set).sort();
  }, [gitChanges, statuses]);

  const gitDirStatusMap = useMemo(() => {
    const dirs = new Map<string, GitStatusCode>();
    for (const change of Object.values(gitChanges)) {
      const parts = change.relPath.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const dirPath = parts.slice(0, i).join('/');
        const prev = dirs.get(dirPath);
        if (!prev || GIT_PRIORITY[change.status] > GIT_PRIORITY[prev]) {
          dirs.set(dirPath, change.status);
        }
      }
    }
    return dirs;
  }, [gitChanges]);

  const handleCopyAllChanged = async (absolute: boolean) => {
    if (changedPaths.length === 0) return;
    const text = changedPaths
      .map((p) => (absolute ? formatAbsolutePath(workspaceRoot, p) : p))
      .join('\n');
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopiedAllChanged(true);
    if (copyAllTimerRef.current) clearTimeout(copyAllTimerRef.current);
    copyAllTimerRef.current = setTimeout(() => {
      setCopiedAllChanged(false);
      copyAllTimerRef.current = null;
    }, 1200);
  };

  const query = filterText.trim().toLowerCase();

  const rows = useMemo(() => {
    const out: FlatRow[] = [];

    const isChangedFile = (relPath: string): boolean => {
      const gitEntry = gitChanges[relPath];
      if (gitEntry && gitEntry.status !== 'D') return true;
      const st = statuses[relPath];
      return Boolean(
        st &&
          (st.state === 'writing' || st.state === 'creating' || st.state === 'recently_modified')
      );
    };

    const hasMatchingDescendant = (node: TreeNode): boolean => {
      if (node.kind === 'file') {
        if (onlyChanged && !isChangedFile(node.relPath)) return false;
        if (!query) return true;
        return (
          node.name.toLowerCase().includes(query) ||
          node.relPath.toLowerCase().includes(query)
        );
      }
      if (!onlyChanged && !query) return true;
      if (
        !onlyChanged &&
        query &&
        (node.name.toLowerCase().includes(query) || node.relPath.toLowerCase().includes(query))
      ) {
        return true;
      }
      return node.children?.some(hasMatchingDescendant) ?? false;
    };

    const walk = (nodes: TreeNode[], ancestors: string[]) => {
      for (const node of nodes) {
        if ((query || onlyChanged) && !hasMatchingDescendant(node)) continue;
        const isExpanded = query || onlyChanged ? true : expandedDirs.has(node.relPath);
        out.push({ node, isExpanded, ancestorPaths: ancestors });
        if (node.kind === 'dir' && isExpanded && node.children) {
          walk(node.children, [...ancestors, node.relPath]);
        }
      }
    };
    walk(tree, []);
    return out;
  }, [tree, expandedDirs, query, onlyChanged, gitChanges, statuses]);

  const pendingExpandRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setFocusedIndex((prev) => (rows.length === 0 ? 0 : Math.min(prev, rows.length - 1)));
  }, [rows.length]);

  // Lazy-load children for expanded directories the worker has not read yet.
  // When onExpandDirs is provided, batch all missing ancestors of deep active files in 1 IPC call.
  useEffect(() => {
    if (!onExpandDir && !onExpandDirs) return;
    const loadedSet = new Set<string>();
    const wanted: string[] = [];
    const walk = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (node.kind !== 'dir') continue;
        if (node.loaded !== false) loadedSet.add(node.relPath);
        if (expandedDirs.has(node.relPath) && node.loaded === false) {
          wanted.push(node.relPath);
        }
        if (node.children?.length) walk(node.children);
      }
    };
    walk(tree);
    for (const dirRel of expandedDirs) {
      if (!loadedSet.has(dirRel)) wanted.push(dirRel);
    }
    const unique = [...new Set(wanted)].filter((d) => !pendingExpandRef.current.has(d));
    if (unique.length === 0) return;

    if (onExpandDirs) {
      for (const d of unique) pendingExpandRef.current.add(d);
      void Promise.resolve(onExpandDirs(unique)).finally(() => {
        for (const d of unique) pendingExpandRef.current.delete(d);
      });
      return;
    }

    for (const relPath of unique) {
      pendingExpandRef.current.add(relPath);
      void Promise.resolve(onExpandDir?.(relPath)).finally(() => {
        pendingExpandRef.current.delete(relPath);
      });
    }
  }, [tree, expandedDirs, onExpandDir, onExpandDirs]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 26,
    overscan: 12,
  });

  useEffect(() => {
    const now = Date.now();
    if (now < userScrolledUntilRef.current) return;
    if (now - lastScrollTimeRef.current < 350) return;

    let latestPath: string | null = null;
    let latestAt = 0;
    for (const [relPath, entry] of Object.entries(statuses)) {
      if (!entry.agentId) continue;
      if (
        entry.state === 'reading' ||
        entry.state === 'writing' ||
        entry.state === 'creating' ||
        entry.state === 'deleting'
      ) {
        if (entry.updatedAt >= latestAt) {
          latestAt = entry.updatedAt;
          latestPath = relPath;
        }
      }
    }
    if (!latestPath) return;
    const stamp = `${latestPath}:${latestAt}`;
    if (stamp === lastAutoScrolledRef.current) return;

    const idx = rows.findIndex((r) => r.node.relPath === latestPath);
    const el = parentRef.current;
    if (idx === -1 || !el) return;

    lastAutoScrolledRef.current = stamp;
    const rowTop = idx * 26;
    const rowBottom = rowTop + 26;
    const viewTop = el.scrollTop + 28;
    const viewBottom = el.scrollTop + el.clientHeight - 28;

    // Only scroll smoothly when row is actually outside the visible viewport
    if (rowTop < viewTop || rowBottom > viewBottom) {
      lastScrollTimeRef.current = now;
      const targetTop = Math.max(0, rowTop - Math.floor(el.clientHeight * 0.4));
      el.scrollTo({ top: targetTop, behavior: 'smooth' });
    }
  }, [statuses, rows]);

  const navigateChanged = useCallback(
    (direction: -1 | 1) => {
      if (changedPaths.length === 0) return;
      const curIdx = selectedPath ? changedPaths.indexOf(selectedPath) : -1;
      const nextIdx =
        curIdx === -1
          ? direction > 0
            ? 0
            : changedPaths.length - 1
          : (curIdx + direction + changedPaths.length) % changedPaths.length;
      const target = changedPaths[nextIdx];
      if (!target) return;

      const parts = target.split('/');
      if (parts.length > 1) {
        setExpandedDirs((prev) => {
          const next = new Set(prev);
          let changed = false;
          for (let i = 1; i < parts.length; i += 1) {
            const anc = parts.slice(0, i).join('/');
            if (!next.has(anc)) {
              next.add(anc);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }

      onSelectFile(target);
      onOpenFile?.(target);

      const rowIdx = rows.findIndex((r) => r.node.relPath === target);
      if (rowIdx !== -1) {
        pendingScrollTargetRef.current = null;
        setFocusedIndex(rowIdx);
        virtualizer.scrollToIndex(rowIdx, { align: 'center' });
      } else {
        pendingScrollTargetRef.current = target;
      }
    },
    [changedPaths, selectedPath, onSelectFile, onOpenFile, rows, virtualizer]
  );

  useEffect(() => {
    const pending = pendingScrollTargetRef.current;
    if (!pending) return;
    const idx = rows.findIndex((r) => r.node.relPath === pending);
    if (idx === -1) return;
    pendingScrollTargetRef.current = null;
    setFocusedIndex(idx);
    virtualizer.scrollToIndex(idx, { align: 'center' });
  }, [rows, virtualizer]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.code !== 'BracketLeft' && e.code !== 'BracketRight') return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      e.preventDefault();
      navigateChanged(e.code === 'BracketLeft' ? -1 : 1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigateChanged]);

  const toggleDir = (relPath: string) => {
    const expanding = !expandedDirs.has(relPath);
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
    if (expanding && onExpandDir && !pendingExpandRef.current.has(relPath)) {
      const findNode = (nodes: TreeNode[]): TreeNode | undefined => {
        for (const n of nodes) {
          if (n.relPath === relPath) return n;
          if (n.children?.length && relPath.startsWith(`${n.relPath}/`)) {
            const hit = findNode(n.children);
            if (hit) return hit;
          }
        }
        return undefined;
      };
      const target = findNode(tree);
      if (target && target.kind === 'dir' && target.loaded === false) {
        pendingExpandRef.current.add(relPath);
        void Promise.resolve(onExpandDir(relPath)).finally(() => {
          pendingExpandRef.current.delete(relPath);
        });
      }
    }
  };

  const buildMenuItems = (node: TreeNode): MenuItem[] => {
    const isDir = node.kind === 'dir';
    const sections: MenuItem[][] = [];

    const nav: MenuItem[] = [];
    if (isDir) {
      const expanded = expandedDirs.has(node.relPath);
      nav.push({
        kind: 'item',
        id: 'toggle',
        label: expanded ? 'Collapse Folder' : 'Expand Folder',
        onSelect: () => toggleDir(node.relPath),
      });
      nav.push({
        kind: 'item',
        id: 'filter',
        label: 'Filter to This Folder',
        onSelect: () => setFilterText(`${node.relPath}/`),
      });
    } else {
      nav.push({
        kind: 'item',
        id: 'open',
        label: 'Open in Orca',
        onSelect: () => (onOpenFile ?? onSelectFile)(node.relPath),
      });
    }
    sections.push(nav);

    sections.push([
      {
        kind: 'item',
        id: 'copy-rel',
        label: 'Copy Relative Path',
        onSelect: () => void handleCopyPath(node.relPath, false),
      },
      {
        kind: 'item',
        id: 'copy-abs',
        label: 'Copy Absolute Path',
        onSelect: () => void handleCopyPath(node.relPath, true),
      },
      {
        kind: 'item',
        id: 'copy-name',
        label: isDir ? 'Copy Folder Name' : 'Copy File Name',
        onSelect: () => void copyToClipboard(node.name),
      },
    ]);

    const tools: MenuItem[] = [];
    if (onRevealInFolder) {
      tools.push({
        kind: 'item',
        id: 'reveal',
        label: 'Reveal in Explorer',
        onSelect: () => void onRevealInFolder(node.relPath),
      });
    }
    if (onToggleGuard) {
      const pattern = isDir ? `${node.relPath}/**` : node.relPath;
      const guarded = guardedPaths.includes(pattern);
      tools.push({
        kind: 'item',
        id: 'guard',
        label: guarded ? 'Remove from Guarded Paths' : isDir ? 'Guard Folder' : 'Guard Path',
        onSelect: () => onToggleGuard(pattern),
      });
    }
    if (onToggleIgnore) {
      const pattern = isDir ? `${node.relPath}/**` : node.relPath;
      const ignored = ignoredPaths.includes(pattern);
      tools.push({
        kind: 'item',
        id: 'ignore-watch',
        label: ignored
          ? 'Remove from Ignored Paths'
          : isDir
            ? 'Ignore Folder in Watcher'
            : 'Ignore File in Watcher',
        onSelect: () => onToggleIgnore(pattern),
      });
    }
    const gitEntry = !isDir ? gitChanges[node.relPath] : undefined;
    if (
      !isDir &&
      onRevertFile &&
      gitEntry &&
      gitEntry.unstaged !== false &&
      gitEntry.status !== 'U' &&
      gitEntry.status !== '?'
    ) {
      tools.push({
        kind: 'item',
        id: 'revert',
        label: 'Revert File Changes',
        confirmLabel: 'Click again to revert',
        danger: true,
        onSelect: () => void onRevertFile(node.relPath),
      });
    }
    if (tools.length > 0) sections.push(tools);

    const out: MenuItem[] = [];
    sections.forEach((section, i) => {
      if (i > 0) out.push({ kind: 'divider', id: `div-${i}` });
      out.push(...section);
    });
    return out;
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof HTMLElement && e.target.closest('button, input')) return;
    if (rows.length === 0) return;
    const current = rows[focusedIndex] ?? rows[0];
    if (!current) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = Math.min(rows.length - 1, focusedIndex + 1);
      setFocusedIndex(nextIdx);
      virtualizer.scrollToIndex(nextIdx, { align: 'auto' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIdx = Math.max(0, focusedIndex - 1);
      setFocusedIndex(prevIdx);
      virtualizer.scrollToIndex(prevIdx, { align: 'auto' });
    } else if (e.key === 'ArrowRight' && current.node.kind === 'dir' && !current.isExpanded) {
      e.preventDefault();
      toggleDir(current.node.relPath);
    } else if (e.key === 'ArrowLeft' && current.node.kind === 'dir' && current.isExpanded) {
      e.preventDefault();
      toggleDir(current.node.relPath);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (current.node.kind === 'dir') toggleDir(current.node.relPath);
      else (onOpenFile ?? onSelectFile)(current.node.relPath);
    } else if (e.key === ' ') {
      e.preventDefault();
      if (current.node.kind === 'dir') toggleDir(current.node.relPath);
      else onSelectFile(current.node.relPath);
    }
  };

  if (tree.length === 0 && treeLoading) {
    return (
      <div className="ag-tree-loading" role="status" aria-live="polite">
        <div className="ag-tree-loading-head">
          <span className="ag-spinner" aria-hidden="true" />
          <div>
            <strong>Loading workspace...</strong>
            <span>Connecting to ale-core &amp; scanning files</span>
          </div>
        </div>
        {[72, 54, 86, 63, 78, 48].map((w, i) => (
          <div key={i} className="ag-skeleton-row" style={{ width: `${w}%` }} />
        ))}
      </div>
    );
  }

  if (tree.length === 0) {
    let headline = 'No workspace open or directory is empty.';
    let detail: string | null = null;

    if (treeLoading) {
      headline = 'Scanning workspace files...';
    } else if (treeMeta?.errorCode === 'EPERM' || treeMeta?.errorCode === 'EACCES') {
      headline = `Cannot read workspace directory (${treeMeta.errorCode}).`;
      detail = 'Check OS folder permissions for Orca IDE, then retry.';
    } else if (treeMeta?.errorCode === 'ENOENT') {
      headline = 'Workspace path is not accessible from local filesystem (ENOENT).';
      detail = 'Remote/WSL paths may not be directly readable from the local worker.';
    } else if (treeError) {
      headline = 'Could not load workspace tree.';
      detail = treeError;
    } else if (treeMeta?.errorCode) {
      headline = `Workspace scan failed (${treeMeta.errorCode}).`;
      detail = treeMeta.errorMessage ?? null;
    }

    return (
      <div className="ag-empty-card">
        <span>{headline}</span>
        {detail && <span className="ag-empty-detail">{detail}</span>}
        {onRefreshTree && !treeLoading && (
          <button
            type="button"
            className="ag-btn ag-empty-action"
            onClick={onRefreshTree}
          >
            Refresh Tree
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="ag-tree-wrapper">
      <div className="ag-tree-toolbar">
        <div className="ag-tree-search">
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            className="ag-search-icon"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
          <input
            type="text"
            className="ag-tree-filter"
            placeholder="Filter files..."
            aria-label="Filter files"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
          {filterText && (
            <button
              type="button"
              className="ag-icon-btn"
              onClick={() => setFilterText('')}
              aria-label="Clear filter"
              title="Clear filter"
            >
              ×
            </button>
          )}
        </div>
        <button
          type="button"
          className={`ag-btn ${onlyChanged ? 'active' : ''}`}
          onClick={() => setOnlyChanged((prev) => !prev)}
          title="Filter to Git or Agent changed files only"
        >
          Changed{changedPaths.length > 0 ? ` (${changedPaths.length})` : ''}
        </button>
        {changedPaths.length > 0 && (
          <div className="ag-nav-btns" role="group" aria-label="Navigate changed files">
            <button
              type="button"
              className="ag-icon-btn"
              onClick={() => navigateChanged(-1)}
              aria-label="Previous changed file"
              title="Previous changed file (Alt+[)"
            >
              ‹
            </button>
            <button
              type="button"
              className="ag-icon-btn"
              onClick={() => navigateChanged(1)}
              aria-label="Next changed file"
              title="Next changed file (Alt+])"
            >
              ›
            </button>
          </div>
        )}
        {isSyncing && (
          <span className="ag-sync-pill" role="status" title="Refreshing the file tree">
            <span className="ag-spinner small" aria-hidden="true" />
            Syncing
          </span>
        )}
        {changedPaths.length > 0 && (
          <button
            type="button"
            className={`ag-icon-btn ${copiedAllChanged ? 'copied' : ''}`}
            onClick={(e) => void handleCopyAllChanged(e.shiftKey)}
            aria-label="Copy all changed file paths"
            title="Copy all changed paths (Shift+Click: Absolute)"
          >
            {copiedAllChanged ? <CheckIcon /> : <CopyIcon />}
          </button>
        )}
        {onRefreshTree && (
          <button
            type="button"
            className="ag-icon-btn"
            onClick={onRefreshTree}
            aria-label="Refresh workspace tree"
            title="Refresh workspace tree"
            disabled={treeLoading}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67M13.5 2.5v2.75h-2.75"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
        <button
          type="button"
          className="ag-icon-btn"
          onClick={() => setExpandedDirs(new Set())}
          aria-label="Collapse all folders"
          title="Collapse All Folders"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M4 6l4-3 4 3M4 10l4 3 4-3"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>

      {treeError && (
        <div className="ag-tree-notice" role="alert">
          <span>{treeError}</span>
          {onRetryTree && (
            <button type="button" className="ag-btn" onClick={onRetryTree}>
              Retry
            </button>
          )}
        </div>
      )}

      {treeMeta?.truncated && (
        <div className="ag-tree-notice" role="status">
          <span>
            Showing first {treeMeta.scannedCount.toLocaleString()} items · active &amp; Git changed
            files are always included.
          </span>
        </div>
      )}

      <div
        ref={parentRef}
        className="ag-tree-container"
        role="tree"
        aria-label="Workspace files"
        aria-activedescendant={rows.length > 0 ? `ag-tree-row-${focusedIndex}` : undefined}
        tabIndex={0}
        onWheel={() => {
          userScrolledUntilRef.current = Date.now() + 3000;
          pendingScrollTargetRef.current = null;
        }}
        onPointerDown={() => {
          userScrolledUntilRef.current = Date.now() + 3000;
          pendingScrollTargetRef.current = null;
        }}
        onKeyDown={handleTreeKeyDown}
      >
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            width: '100%',
            position: 'relative',
          }}
        >
          {virtualizer.getVirtualItems().map((vItem) => {
            const row = rows[vItem.index];
            if (!row) return null;
            const { node, isExpanded, ancestorPaths } = row;
            const status = node.kind === 'file' ? statuses[node.relPath] : undefined;
            const gitEntry = node.kind === 'file' ? gitChanges[node.relPath] : undefined;
            const gitKey = gitEntry ? gitStatusKey(gitEntry.status) : '';
            const dirGitStatus = node.kind === 'dir' ? gitDirStatusMap.get(node.relPath) : undefined;
            const ancestorInfo =
              node.kind === 'dir' ? ancestorStateMap.get(node.relPath) : undefined;

            const activeState = status?.state ?? 'idle';
            const isWriting = activeState === 'writing' || activeState === 'creating';
            const isReading = activeState === 'reading';
            const isIgnored = Boolean(node.ignored);
            const isMuted =
              node.kind === 'file' &&
              !isIgnored &&
              !gitEntry &&
              activeState === 'idle' &&
              isMutedFileName(node.name);
            const stateClass =
              activeState !== 'idle'
                ? status?.isGuarded
                  ? 'ag-state-guarded'
                  : `ag-state-${activeState}`
                : '';

            return (
              <div
                key={node.relPath}
                id={`ag-tree-row-${vItem.index}`}
                role="treeitem"
                aria-expanded={node.kind === 'dir' ? isExpanded : undefined}
                aria-selected={selectedPath === node.relPath}
                className={`ag-tree-row ${
                  node.kind === 'dir' ? 'is-dir' : 'is-file'
                } ${isIgnored ? 'is-ignored' : ''} ${isMuted ? 'is-muted' : ''} ${
                  gitKey ? `ag-git-row-${gitKey}` : ''
                } ${stateClass} ${
                  selectedPath === node.relPath ? 'selected' : ''
                } ${focusedIndex === vItem.index ? 'focused' : ''}`}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  transform: `translateY(${vItem.start}px)`,
                }}
                onClick={() => {
                  setFocusedIndex(vItem.index);
                  if (node.kind === 'dir') toggleDir(node.relPath);
                  else onSelectFile(node.relPath);
                }}
                onDoubleClick={() => {
                  if (node.kind === 'file') {
                    (onOpenFile ?? onSelectFile)(node.relPath);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setFocusedIndex(vItem.index);
                  setContextMenu({ x: e.clientX, y: e.clientY, node });
                }}
                title={
                  gitEntry
                    ? `${node.relPath} — ${gitStatusLabel(gitEntry)}`
                    : isIgnored
                      ? `${node.relPath} (gitignored)`
                      : node.relPath
                }
              >
                <div className="ag-indent-guides" aria-hidden="true">
                  {ancestorPaths.map((ancPath) => (
                    <span
                      key={ancPath}
                      className={`ag-indent-guide ${getGuideClass(ancestorStateMap.get(ancPath))}`}
                    />
                  ))}
                </div>

                {node.kind === 'dir' ? (
                  <>
                    <ChevronIcon expanded={isExpanded} />
                    <FolderIcon
                      expanded={isExpanded}
                      activeState={ancestorInfo?.state}
                      isGuarded={ancestorInfo?.isGuarded}
                    />
                    <span className="ag-tree-name">{node.name}</span>
                    {isExpanded && node.loaded === false && (
                      <span className="ag-dir-count" aria-label="Loading">…</span>
                    )}
                    {!isExpanded && node.loaded !== false && node.children && node.children.length > 0 && (
                      <span className="ag-dir-count">{node.children.length}</span>
                    )}
                    {ancestorInfo ? (
                      <span
                        className={`ag-dot ${
                          ancestorInfo.isGuarded ? 'guarded' : ancestorInfo.state
                        }`}
                        title={`Active child (${ancestorInfo.state})`}
                      />
                    ) : (
                      !isExpanded &&
                      dirGitStatus && (
                        <span
                          className={`ag-dot git-changed git-${gitStatusKey(dirGitStatus)}`}
                          title="Contains Git changes"
                        />
                      )
                    )}
                    <button
                      type="button"
                      className={`ag-tree-copy-btn ${copiedPath === node.relPath ? 'copied' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCopyPath(node.relPath, e.shiftKey);
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                      title="Copy Relative Path (Shift+Click: Absolute)"
                      aria-label={`Copy path for ${node.name}`}
                    >
                      {copiedPath === node.relPath ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    </button>
                  </>
                ) : (
                  <>
                    <span className="ag-chevron-spacer" />
                    <FileTypeIcon
                      fileName={node.name}
                      isSecret={status?.isSecret}
                      activeState={activeState}
                      isGuarded={status?.isGuarded}
                    />
                    <span className="ag-tree-name">{node.name}</span>
                    {status?.agentRole && (
                      <span
                        className="ag-agent-pip"
                        style={{ backgroundColor: status.agentColor ?? '#d97757' }}
                        title={
                          status.agentModel
                            ? `${status.agentRole} (${status.agentModel})`
                            : status.agentRole
                        }
                      />
                    )}
                    {activeState !== 'idle' ? (
                      <span
                        className={`ag-tree-status ${
                          status?.isGuarded ? 'guarded' : activeState
                        }`}
                      >
                        {isWriting && (
                          <span className="ag-claude-glyph" aria-hidden="true">
                            ✽
                          </span>
                        )}
                        {isReading && <span className="ag-read-pulse" aria-hidden="true" />}
                        <span>
                          {status?.isGuarded ? 'guarded' : STATUS_LABELS[activeState]}
                        </span>
                      </span>
                    ) : (
                      gitEntry && (
                        <span className="ag-git-stat-group" title={gitStatusLabel(gitEntry)}>
                          {gitEntry.added > 0 && (
                            <span className="ag-git-add">+{gitEntry.added}</span>
                          )}
                          {gitEntry.removed > 0 && (
                            <span className="ag-git-del">-{gitEntry.removed}</span>
                          )}
                          {gitEntry.staged && gitEntry.unstaged && gitEntry.status !== '!' && (
                            <span className="ag-git-staged-dot" aria-hidden="true" />
                          )}
                          <span className={`ag-tree-status git-${gitKey}`}>
                            {gitEntry.status === '?' ? 'U' : gitEntry.status}
                          </span>
                        </span>
                      )
                    )}
                    <button
                      type="button"
                      className={`ag-tree-copy-btn ${copiedPath === node.relPath ? 'copied' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCopyPath(node.relPath, e.shiftKey);
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                      title="Copy Relative Path (Shift+Click: Absolute)"
                      aria-label={`Copy path for ${node.name}`}
                    >
                      {copiedPath === node.relPath ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {contextMenu && (
        <TreeContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildMenuItems(contextMenu.node)}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}

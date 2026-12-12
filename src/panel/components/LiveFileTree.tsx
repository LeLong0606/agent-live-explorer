import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { FileActivityState, FileStatusEntry, TreeNode } from '../../shared/types.ts';
import { copyToClipboard, formatAbsolutePath } from '../utils/clipboard.ts';
import { ChevronIcon, FileTypeIcon, FolderIcon } from './FileIcon.tsx';

type Props = {
  tree: TreeNode[];
  statuses: Record<string, FileStatusEntry>;
  selectedPath: string | null;
  workspaceRoot: string | null;
  onSelectFile: (relPath: string) => void;
  onInspectInAgents?: (relPath: string) => void;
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
};

const STATUS_LABELS: Record<Exclude<FileActivityState, 'idle'>, string> = {
  reading: 'read',
  writing: 'edit',
  creating: 'new',
  recently_modified: 'M',
};

function getGuideClass(info?: { state: FileActivityState; isGuarded: boolean }): string {
  if (!info || info.state === 'idle') return '';
  if (info.isGuarded) return 'ag-guide-guarded';
  if (info.state === 'writing' || info.state === 'creating') return 'ag-guide-writing';
  if (info.state === 'reading') return 'ag-guide-reading';
  return 'ag-guide-saved';
}

function isMutedFileName(name: string): boolean {
  return name.startsWith('.') || name.endsWith('.lock') || name === 'package-lock.json';
}

export function LiveFileTree({
  tree,
  statuses,
  selectedPath,
  workspaceRoot,
  onSelectFile,
  onInspectInAgents,
}: Props) {
  const parentRef = useRef<HTMLDivElement | null>(null);
  const lastAutoScrolledRef = useRef<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [filterText, setFilterText] = useState('');
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    node: TreeNode;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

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
    const activeDirs: string[] = [];
    for (const [relPath, entry] of Object.entries(statuses)) {
      if (entry.state === 'idle') continue;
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
  }, [statuses]);

  const query = filterText.trim().toLowerCase();

  const rows = useMemo(() => {
    const out: FlatRow[] = [];

    const hasMatchingDescendant = (node: TreeNode): boolean => {
      if (!query) return true;
      if (node.name.toLowerCase().includes(query) || node.relPath.toLowerCase().includes(query)) {
        return true;
      }
      return node.children?.some(hasMatchingDescendant) ?? false;
    };

    const walk = (nodes: TreeNode[], ancestors: string[]) => {
      for (const node of nodes) {
        if (query && !hasMatchingDescendant(node)) continue;
        const isExpanded = query ? true : expandedDirs.has(node.relPath);
        out.push({ node, isExpanded, ancestorPaths: ancestors });
        if (node.kind === 'dir' && isExpanded && node.children) {
          walk(node.children, [...ancestors, node.relPath]);
        }
      }
    };
    walk(tree, []);
    return out;
  }, [tree, expandedDirs, query]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 26,
    overscan: 12,
  });

  useEffect(() => {
    let latestPath: string | null = null;
    let latestAt = 0;
    for (const [relPath, entry] of Object.entries(statuses)) {
      if (
        entry.state === 'reading' ||
        entry.state === 'writing' ||
        entry.state === 'creating'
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
    if (idx !== -1) {
      lastAutoScrolledRef.current = stamp;
      virtualizer.scrollToIndex(idx, { align: 'center' });
    }
  }, [statuses, rows, virtualizer]);

  const toggleDir = (relPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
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
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (current.node.kind === 'dir') toggleDir(current.node.relPath);
      else onSelectFile(current.node.relPath);
    }
  };

  if (tree.length === 0) {
    return (
      <div className="ag-empty-card">
        <span>Chưa có workspace nào đang mở hoặc thư mục trống.</span>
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

      <div
        ref={parentRef}
        className="ag-tree-container"
        role="tree"
        aria-label="Workspace files"
        tabIndex={0}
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
            const { node, isExpanded, ancestorPaths } = rows[vItem.index];
            const status = node.kind === 'file' ? statuses[node.relPath] : undefined;
            const ancestorInfo =
              node.kind === 'dir' ? ancestorStateMap.get(node.relPath) : undefined;

            const activeState = status?.state ?? 'idle';
            const isWriting = activeState === 'writing' || activeState === 'creating';
            const isReading = activeState === 'reading';
            const isMuted = node.kind === 'file' && activeState === 'idle' && isMutedFileName(node.name);
            const stateClass =
              activeState !== 'idle'
                ? status?.isGuarded
                  ? 'ag-state-guarded'
                  : `ag-state-${activeState}`
                : '';

            return (
              <div
                key={node.relPath}
                role="treeitem"
                aria-expanded={node.kind === 'dir' ? isExpanded : undefined}
                aria-selected={selectedPath === node.relPath}
                className={`ag-tree-row ${
                  node.kind === 'dir' ? 'is-dir' : 'is-file'
                } ${isMuted ? 'is-muted' : ''} ${stateClass} ${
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
                onContextMenu={(e) => {
                  e.preventDefault();
                  setFocusedIndex(vItem.index);
                  setContextMenu({ x: e.clientX, y: e.clientY, node });
                }}
                title={node.relPath}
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
                    {!isExpanded && node.children && node.children.length > 0 && (
                      <span className="ag-dir-count">{node.children.length}</span>
                    )}
                    {ancestorInfo && (
                      <span
                        className={`ag-dot ${
                          ancestorInfo.isGuarded ? 'guarded' : ancestorInfo.state
                        }`}
                        title={`Active child (${ancestorInfo.state})`}
                      />
                    )}
                    <button
                      type="button"
                      className={`ag-tree-copy-btn ${copiedPath === node.relPath ? 'copied' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCopyPath(node.relPath, e.shiftKey);
                      }}
                      title="Copy Relative Path (Shift+Click: Absolute)"
                      aria-label={`Copy path for ${node.name}`}
                    >
                      {copiedPath === node.relPath ? '✓' : '⧉'}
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
                    {activeState !== 'idle' && (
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
                        {isReading && <span aria-hidden="true">·</span>}
                        <span>
                          {status?.isGuarded ? 'guarded' : STATUS_LABELS[activeState]}
                        </span>
                      </span>
                    )}
                    <button
                      type="button"
                      className={`ag-tree-copy-btn ${copiedPath === node.relPath ? 'copied' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCopyPath(node.relPath, e.shiftKey);
                      }}
                      title="Copy Relative Path (Shift+Click: Absolute)"
                      aria-label={`Copy path for ${node.name}`}
                    >
                      {copiedPath === node.relPath ? '✓' : '⧉'}
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {contextMenu && (
        <div
          className="ag-context-menu"
          style={{
            top: Math.min(contextMenu.y, window.innerHeight - 140),
            left: Math.min(contextMenu.x, window.innerWidth - 190),
          }}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="ag-popover-item"
            onClick={() => {
              void handleCopyPath(contextMenu.node.relPath, false);
              setContextMenu(null);
            }}
          >
            <span>Copy Relative Path</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ag-popover-item"
            onClick={() => {
              void handleCopyPath(contextMenu.node.relPath, true);
              setContextMenu(null);
            }}
          >
            <span>Copy Absolute Path</span>
          </button>
          {contextMenu.node.kind === 'file' && (
            <>
              <button
                type="button"
                role="menuitem"
                className="ag-popover-item"
                onClick={() => {
                  onSelectFile(contextMenu.node.relPath);
                  setContextMenu(null);
                }}
              >
                <span>Open in Orca</span>
              </button>
              {onInspectInAgents && (
                <button
                  type="button"
                  role="menuitem"
                  className="ag-popover-item"
                  onClick={() => {
                    onInspectInAgents(contextMenu.node.relPath);
                    setContextMenu(null);
                  }}
                >
                  <span>View Diff in Agents</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

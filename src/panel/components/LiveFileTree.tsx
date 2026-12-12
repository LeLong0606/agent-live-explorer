import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { FileActivityState, FileStatusEntry, TreeNode } from '../../shared/types.ts';
import { ChevronIcon, FileTypeIcon, FolderIcon } from './FileIcon.tsx';

type Props = {
  tree: TreeNode[];
  statuses: Record<string, FileStatusEntry>;
  selectedPath: string | null;
  onSelectFile: (relPath: string) => void;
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
  reading: 'Reading',
  writing: 'Editing',
  creating: 'Creating',
  recently_modified: 'Saved',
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

export function LiveFileTree({ tree, statuses, selectedPath, onSelectFile }: Props) {
  const parentRef = useRef<HTMLDivElement | null>(null);
  const lastAutoScrolledRef = useRef<string | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [filterText, setFilterText] = useState('');
  const [focusedIndex, setFocusedIndex] = useState(0);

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
                  </>
                ) : (
                  <>
                    <span className="ag-chevron-spacer" />
                    <FileTypeIcon fileName={node.name} isSecret={status?.isSecret} />
                    <span className="ag-tree-name">{node.name}</span>
                    {status?.agentRole && (
                      <span
                        className="ag-agent-badge"
                        style={{
                          borderColor: status.agentColor ?? '#a855f7',
                          color: status.agentColor ?? '#a855f7',
                        }}
                        title={
                          status.agentModel
                            ? `${status.agentRole} (${status.agentModel})`
                            : status.agentRole
                        }
                      >
                        <span
                          className="ag-agent-dot"
                          style={{ backgroundColor: status.agentColor ?? '#a855f7' }}
                        />
                        <span className="ag-agent-label">
                          {status.agentRole}
                          {status.agentModel ? ` · ${status.agentModel}` : ''}
                        </span>
                      </span>
                    )}
                    {activeState !== 'idle' && (
                      <span
                        className={`ag-status-pill ${
                          status?.isGuarded ? 'guarded' : activeState
                        }`}
                      >
                        {isWriting && <span className="ag-spinner" />}
                        {isReading && <span className="ag-spinner-blue" />}
                        <span className="ag-status-label">{STATUS_LABELS[activeState]}</span>
                      </span>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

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

export function LiveFileTree({ tree, statuses, selectedPath, onSelectFile }: Props) {
  const parentRef = useRef<HTMLDivElement | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [filterText, setFilterText] = useState('');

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
    estimateSize: () => 28,
    overscan: 12,
  });

  const toggleDir = (relPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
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
        <span className="ag-tree-title">EXPLORER</span>
        <input
          type="text"
          className="ag-tree-filter"
          placeholder="Filter files..."
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
        />
        <button
          type="button"
          className="ag-btn"
          onClick={() => setExpandedDirs(new Set())}
          title="Collapse All Folders"
        >
          Collapse
        </button>
      </div>

      <div ref={parentRef} className="ag-tree-container">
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
            const stateClass =
              activeState !== 'idle'
                ? status?.isGuarded
                  ? 'ag-state-guarded'
                  : `ag-state-${activeState}`
                : '';

            return (
              <div
                key={node.relPath}
                className={`ag-tree-row ${
                  node.kind === 'dir' ? 'is-dir' : 'is-file'
                } ${stateClass} ${selectedPath === node.relPath ? 'selected' : ''}`}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${vItem.start}px)`,
                }}
                onClick={() => {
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
                        {status.agentRole}
                        {status.agentModel ? ` · ${status.agentModel}` : ''}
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
                        <span>{STATUS_LABELS[activeState]}</span>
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

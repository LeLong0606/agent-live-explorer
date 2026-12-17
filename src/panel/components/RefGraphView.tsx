import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  FileActivityState,
  FileRefsPayload,
  FileStatusEntry,
  GitFileChange,
  GitStatusCode,
  RefFileSearchResult,
  RefTreeNode,
} from '../../shared/types.ts';
import { copyToClipboard, formatAbsolutePath } from '../utils/clipboard.ts';
import { formatRefSearchResults } from '../utils/ref-search.ts';
import { FileTypeIcon } from './FileIcon.tsx';
import { SearchBox } from './SearchBox.tsx';
import { TreeContextMenu, type MenuItem } from './TreeContextMenu.tsx';

const DEFAULT_BRANCH_CAP = 12;
const MAX_VISUAL_LANE = 4;

const STATE_LABELS: Record<Exclude<FileActivityState, 'idle'>, string> = {
  reading: 'Read',
  writing: 'Edit',
  creating: 'Create',
  deleting: 'Del',
  recently_modified: 'M',
};

type Props = {
  focusPath: string | null;
  refs: FileRefsPayload | null;
  loading: boolean;
  error: string | null;
  autoFollow: boolean;
  canGoBack: boolean;
  searchQuery: string;
  searchResult: RefFileSearchResult | null;
  searchLoading: boolean;
  searchError: string | null;
  statuses: Record<string, FileStatusEntry>;
  gitChanges: Record<string, GitFileChange>;
  workspaceRoot: string | null;
  onToggleAuto: () => void;
  onBack: () => void;
  onFocusFile: (relPath: string) => void;
  onOpenFile: (relPath: string) => void;
  onSearchChange: (value: string) => void;
  onSelectSearchResult: (relPath: string) => void;
  onInspectInAgents?: (relPath: string) => void;
  onRevealInFolder?: (relPath: string) => void | Promise<unknown>;
};

type FlatBranchRow = {
  key: string;
  relPath: string;
  depth: number;
  lane: number;
  parentLane: number;
  cycle: boolean;
  hasChildren: boolean;
  isCollapsed: boolean;
  activeLanes: number[];
  isFirstTopLevel: boolean;
  isLastInParent: boolean;
};

function splitRelPath(relPath: string): { name: string; dir: string } {
  const idx = relPath.lastIndexOf('/');
  if (idx < 0) return { name: relPath, dir: '' };
  return { name: relPath.slice(idx + 1), dir: relPath.slice(0, idx) };
}

function railColorFor(
  live: FileStatusEntry | undefined,
  git: GitFileChange | undefined
): string {
  if (live && live.state !== 'idle') {
    if (live.isGuarded || live.state === 'deleting') return 'var(--ag-red-text)';
    if (live.state === 'reading') return 'var(--ag-blue-text)';
    if (live.state === 'writing') return 'var(--ag-accent)';
    if (live.state === 'creating') return 'var(--ag-green-text)';
    return 'var(--ag-amber-text)';
  }
  if (git) {
    if (git.status === '!' || git.status === 'D') return 'var(--ag-red-text)';
    if (git.status === 'M') return 'var(--ag-amber-text)';
    if (git.status === 'R') return 'var(--ag-blue-text)';
    return 'var(--ag-green-text)';
  }
  return 'var(--ag-muted)';
}

function gitStatusKey(status: GitStatusCode): string {
  if (status === '!') return 'conflict';
  if (status === '?') return 'U';
  return status;
}

function laneX(lane: number): number {
  return 10 + lane * 13;
}

function buildFallbackTree(paths: string[]): RefTreeNode[] {
  return paths.map((relPath) => ({
    relPath,
    depth: 1,
    cycle: false,
    children: [],
  }));
}

function flattenChain(
  nodes: RefTreeNode[],
  direction: 'incoming' | 'outgoing',
  collapsedKeys: Set<string>,
  prefix: string,
  parentLane: number,
  ancestorLanes: number[],
  out: FlatBranchRow[],
  isTopLevel: boolean
) {
  nodes.forEach((node, idx) => {
    const key = `${direction}:${prefix}${idx}:${node.relPath}`;
    const lane = Math.min(node.depth, MAX_VISUAL_LANE);
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsedKeys.has(key);
    const isLast = idx === nodes.length - 1;

    if (direction === 'incoming') {
      const rowActiveLanes =
        idx > 0 && !ancestorLanes.includes(parentLane)
          ? [...ancestorLanes, parentLane]
          : ancestorLanes;
      // For USED BY, recurse children (upstream callers) BEFORE the parent so data flows downward to Focus
      if (hasChildren && !isCollapsed) {
        flattenChain(
          node.children,
          direction,
          collapsedKeys,
          `${prefix}${idx}/`,
          lane,
          rowActiveLanes,
          out,
          false
        );
      }
      out.push({
        key,
        relPath: node.relPath,
        depth: node.depth,
        lane,
        parentLane,
        cycle: node.cycle,
        hasChildren,
        isCollapsed,
        activeLanes: rowActiveLanes,
        isFirstTopLevel: isTopLevel && idx === 0,
        isLastInParent: isLast,
      });
    } else {
      const activeLanes =
        !isLast && !ancestorLanes.includes(parentLane)
          ? [...ancestorLanes, parentLane]
          : ancestorLanes;
      out.push({
        key,
        relPath: node.relPath,
        depth: node.depth,
        lane,
        parentLane,
        cycle: node.cycle,
        hasChildren,
        isCollapsed,
        activeLanes,
        isFirstTopLevel: isTopLevel && idx === 0,
        isLastInParent: isLast,
      });
      if (hasChildren && !isCollapsed) {
        flattenChain(
          node.children,
          direction,
          collapsedKeys,
          `${prefix}${idx}/`,
          lane,
          activeLanes,
          out,
          false
        );
      }
    }
  });
}

function MultiLaneRailSvg({
  row,
  variant,
  maxLane,
  trunkColor,
  branchColor,
  isActive,
}: {
  row: FlatBranchRow;
  variant: 'incoming' | 'outgoing';
  maxLane: number;
  trunkColor: string;
  branchColor: string;
  isActive: boolean;
}) {
  const w = 18 + maxLane * 13;
  const px = laneX(row.parentLane);
  const cx = laneX(row.lane);
  const strokeOpacity = isActive ? 0.95 : 0.58;

  if (variant === 'incoming') {
    const curve =
      px === cx
        ? `M ${cx} 14 L ${cx} 28`
        : `M ${cx} 14 C ${px + (cx - px) * 0.4} 14, ${px} 20, ${px} 28`;
    return (
      <svg className="ag-ref-rail" width={w} height="28" viewBox={`0 0 ${w} 28`} aria-hidden="true">
        {row.activeLanes.map((l) => (
          <line
            key={l}
            x1={laneX(l)}
            y1="0"
            x2={laneX(l)}
            y2="28"
            stroke={trunkColor}
            strokeWidth="1.6"
            opacity="0.55"
          />
        ))}
        {row.hasChildren && !row.isCollapsed && (
          <line x1={cx} y1="0" x2={cx} y2="14" stroke={branchColor} strokeWidth="1.5" opacity="0.6" />
        )}
        <path
          d={curve}
          fill="none"
          stroke={branchColor}
          strokeWidth={isActive ? '2' : '1.5'}
          opacity={strokeOpacity}
        />
        {isActive && <circle cx={cx} cy="14" r="5" fill={branchColor} opacity="0.22" />}
        <circle cx={cx} cy="14" r={row.depth === 1 ? '3.1' : '2.6'} fill={branchColor} opacity={isActive ? 1 : 0.85} />
      </svg>
    );
  }

  const curve =
    px === cx
      ? `M ${cx} 0 L ${cx} 14`
      : `M ${px} 0 C ${px} 8, ${px + (cx - px) * 0.4} 14, ${cx} 14`;

  return (
    <svg className="ag-ref-rail" width={w} height="28" viewBox={`0 0 ${w} 28`} aria-hidden="true">
      {row.activeLanes.map((l) => (
        <line
          key={l}
          x1={laneX(l)}
          y1="0"
          x2={laneX(l)}
          y2="28"
          stroke={trunkColor}
          strokeWidth="1.6"
          opacity="0.55"
        />
      ))}
      {row.hasChildren && !row.isCollapsed && (
        <line x1={cx} y1="14" x2={cx} y2="28" stroke={branchColor} strokeWidth="1.5" opacity="0.6" />
      )}
      <path
        d={curve}
        fill="none"
        stroke={branchColor}
        strokeWidth={isActive ? '2' : '1.5'}
        opacity={strokeOpacity}
      />
      {isActive && <circle cx={cx} cy="14" r="5" fill={branchColor} opacity="0.22" />}
      <circle cx={cx} cy="14" r={row.depth === 1 ? '3.1' : '2.6'} fill={branchColor} opacity={isActive ? 1 : 0.85} />
    </svg>
  );
}

function FocusRailSvg({
  maxLane,
  hasUsedBy,
  hasImports,
  trunkColor,
}: {
  maxLane: number;
  hasUsedBy: boolean;
  hasImports: boolean;
  trunkColor: string;
}) {
  const w = 18 + maxLane * 13;
  const x = laneX(0);
  return (
    <svg className="ag-ref-rail" width={w} height="28" viewBox={`0 0 ${w} 28`} aria-hidden="true">
      {hasUsedBy && <line x1={x} y1="0" x2={x} y2="14" stroke={trunkColor} strokeWidth="2" />}
      {hasImports && <line x1={x} y1="14" x2={x} y2="28" stroke={trunkColor} strokeWidth="2" />}
      <circle cx={x} cy="14" r="6.8" fill={trunkColor} opacity="0.2" />
      <circle cx={x} cy="14" r="4.2" fill={trunkColor} />
      <circle cx={x} cy="14" r="1.8" fill="var(--ag-bg)" />
    </svg>
  );
}

export function RefGraphView({
  focusPath,
  refs,
  loading,
  error,
  autoFollow,
  canGoBack,
  searchQuery,
  searchResult,
  searchLoading,
  searchError,
  statuses,
  gitChanges,
  workspaceRoot,
  onToggleAuto,
  onBack,
  onFocusFile,
  onOpenFile,
  onSearchChange,
  onSelectSearchResult,
  onInspectInAgents,
  onRevealInFolder,
}: Props) {
  const [showAllUsedBy, setShowAllUsedBy] = useState(false);
  const [showAllImports, setShowAllImports] = useState(false);
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const [searchFocused, setSearchFocused] = useState(false);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    relPath: string;
  } | null>(null);

  const trimmedQuery = searchQuery.trim();
  const matchedSearch =
    searchResult && searchResult.query === trimmedQuery && !searchError ? searchResult : null;

  const formattedResults = useMemo(
    () => formatRefSearchResults(matchedSearch?.matches ?? []),
    [matchedSearch]
  );

  const isDropdownOpen = trimmedQuery.length > 0 && searchFocused;

  useEffect(() => {
    setActiveResultIdx(0);
  }, [matchedSearch]);

  useEffect(() => {
    if (!isDropdownOpen || formattedResults.length === 0) return;
    const optionEl = listboxRef.current?.querySelector<HTMLElement>(
      `#ag-ref-search-opt-${activeResultIdx}`
    );
    optionEl?.scrollIntoView({ block: 'nearest' });
  }, [activeResultIdx, isDropdownOpen, formattedResults.length]);

  useEffect(() => {
    if (!searchQuery.trim()) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        searchWrapRef.current &&
        e.target instanceof Node &&
        !searchWrapRef.current.contains(e.target)
      ) {
        setSearchFocused(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown, true);
    return () => document.removeEventListener('mousedown', onPointerDown, true);
  }, [searchQuery]);

  useEffect(() => {
    setShowAllUsedBy(false);
    setShowAllImports(false);
    setCollapsedKeys(new Set());
  }, [focusPath]);

  const matchedRefs = refs && refs.focus === focusPath ? refs : null;

  const usedByTreeAll = useMemo(() => {
    if (!matchedRefs) return [];
    return matchedRefs.usedByTree ?? buildFallbackTree(matchedRefs.usedBy);
  }, [matchedRefs]);

  const importsTreeAll = useMemo(() => {
    if (!matchedRefs) return [];
    return matchedRefs.importTree ?? buildFallbackTree(matchedRefs.imports);
  }, [matchedRefs]);

  const visibleUsedByRoots = useMemo(
    () => (showAllUsedBy ? usedByTreeAll : usedByTreeAll.slice(0, DEFAULT_BRANCH_CAP)),
    [showAllUsedBy, usedByTreeAll]
  );
  const visibleImportsRoots = useMemo(
    () => (showAllImports ? importsTreeAll : importsTreeAll.slice(0, DEFAULT_BRANCH_CAP)),
    [showAllImports, importsTreeAll]
  );

  const incomingRows = useMemo(() => {
    const out: FlatBranchRow[] = [];
    flattenChain(visibleUsedByRoots, 'incoming', collapsedKeys, '', 0, [], out, true);
    return out;
  }, [visibleUsedByRoots, collapsedKeys]);

  const outgoingRows = useMemo(() => {
    const out: FlatBranchRow[] = [];
    flattenChain(visibleImportsRoots, 'outgoing', collapsedKeys, '', 0, [], out, true);
    return out;
  }, [visibleImportsRoots, collapsedKeys]);

  const maxLane = useMemo(() => {
    let m = 1;
    for (const r of incomingRows) m = Math.max(m, r.lane);
    for (const r of outgoingRows) m = Math.max(m, r.lane);
    return m;
  }, [incomingRows, outgoingRows]);

  const toggleCollapse = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const focusStatus = focusPath ? statuses[focusPath] : undefined;
  const focusGit = focusPath ? gitChanges[focusPath] : undefined;
  const focusColor = railColorFor(focusStatus, focusGit);
  const focusActiveState = focusStatus?.state ?? 'idle';
  const trunkColor =
    focusActiveState !== 'idle' ? focusColor : 'var(--ag-indent-active)';

  const buildMenuItems = (relPath: string): MenuItem[] => {
    const items: MenuItem[] = [
      {
        kind: 'item',
        id: 'open',
        label: 'Open in Orca',
        onSelect: () => onOpenFile(relPath),
      },
    ];
    if (relPath !== focusPath) {
      items.push({
        kind: 'item',
        id: 'focus',
        label: 'Focus in Refs',
        onSelect: () => onFocusFile(relPath),
      });
    }
    if (onInspectInAgents) {
      items.push({
        kind: 'item',
        id: 'diff',
        label: 'View Diff in Agents',
        onSelect: () => onInspectInAgents(relPath),
      });
    }
    items.push({ kind: 'divider', id: 'div-copy' });
    items.push({
      kind: 'item',
      id: 'copy-rel',
      label: 'Copy Relative Path',
      onSelect: () => void copyToClipboard(relPath),
    });
    items.push({
      kind: 'item',
      id: 'copy-abs',
      label: 'Copy Absolute Path',
      onSelect: () => void copyToClipboard(formatAbsolutePath(workspaceRoot, relPath)),
    });
    if (onRevealInFolder) {
      items.push({ kind: 'divider', id: 'div-tools' });
      items.push({
        kind: 'item',
        id: 'reveal',
        label: 'Reveal in Explorer',
        onSelect: () => void onRevealInFolder(relPath),
      });
    }
    return items;
  };

  const renderBadge = (relPath: string) => {
    const st = statuses[relPath];
    const git = gitChanges[relPath];
    const activeState = st?.state ?? 'idle';
    if (activeState !== 'idle') {
      return (
        <span className={`ag-tree-status ${st?.isGuarded ? 'guarded' : activeState}`}>
          {st?.isGuarded ? 'guarded' : STATE_LABELS[activeState]}
        </span>
      );
    }
    if (git) {
      return (
        <span className={`ag-tree-status git-${gitStatusKey(git.status)}`}>
          {git.status === '?' ? 'U' : git.status}
        </span>
      );
    }
    return null;
  };

  const renderBranchRow = (row: FlatBranchRow, variant: 'incoming' | 'outgoing') => {
    const { name, dir } = splitRelPath(row.relPath);
    const st = statuses[row.relPath];
    const git = gitChanges[row.relPath];
    const activeState = st?.state ?? 'idle';
    const isActive = activeState !== 'idle' || focusActiveState !== 'idle';
    const branchColor =
      activeState !== 'idle' || git
        ? railColorFor(st, git)
        : trunkColor;

    return (
      <div
        key={row.key}
        role="button"
        tabIndex={0}
        className={`ag-ref-row ${activeState !== 'idle' ? `is-live ag-state-${activeState}` : ''}`}
        onClick={() => onFocusFile(row.relPath)}
        onDoubleClick={() => onOpenFile(row.relPath)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            onOpenFile(row.relPath);
          } else if (e.key === ' ') {
            e.preventDefault();
            onFocusFile(row.relPath);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setContextMenu({ x: e.clientX, y: e.clientY, relPath: row.relPath });
        }}
        title={`${row.relPath} (Depth ${row.depth} · Click to focus · Double-click to open)`}
      >
        <MultiLaneRailSvg
          row={row}
          variant={variant}
          maxLane={maxLane}
          trunkColor={trunkColor}
          branchColor={branchColor}
          isActive={isActive}
        />
        {row.hasChildren && (
          <button
            type="button"
            className="ag-ref-fold-btn"
            onClick={(e) => {
              e.stopPropagation();
              toggleCollapse(row.key);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            aria-label={row.isCollapsed ? 'Expand chain' : 'Collapse chain'}
            title={row.isCollapsed ? 'Expand chain' : 'Collapse chain'}
          >
            {row.isCollapsed ? '+' : '−'}
          </button>
        )}
        <FileTypeIcon
          fileName={name}
          isSecret={st?.isSecret}
          activeState={activeState}
          isGuarded={st?.isGuarded}
        />
        <span className="ag-ref-name">{name}</span>
        {row.depth > MAX_VISUAL_LANE && (
          <span className="ag-ref-depth-tag" title={`Depth ${row.depth}`}>
            L{row.depth}
          </span>
        )}
        {row.cycle && (
          <span className="ag-ref-cycle-badge" title="Circular dependency">
            ↻
          </span>
        )}
        {dir && <span className="ag-ref-path">{dir}</span>}
        {renderBadge(row.relPath)}
      </div>
    );
  };

  const activeOptionId =
    isDropdownOpen && formattedResults[activeResultIdx]
      ? `ag-ref-search-opt-${activeResultIdx}`
      : undefined;

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onSearchChange('');
      setSearchFocused(false);
      searchInputRef.current?.blur();
      return;
    }
    if (formattedResults.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSearchFocused(true);
      setActiveResultIdx((i) => (i + 1) % formattedResults.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSearchFocused(true);
      setActiveResultIdx((i) => (i <= 0 ? formattedResults.length - 1 : i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = formattedResults[activeResultIdx] ?? formattedResults[0];
      if (target) {
        onSelectSearchResult(target.relPath);
        setSearchFocused(false);
      }
    }
  };

  const focusSplit = focusPath ? splitRelPath(focusPath) : null;
  const usedByDirectCount = matchedRefs?.usedBy.length ?? 0;
  const importsDirectCount = matchedRefs?.imports.length ?? 0;
  const totalChainNodes = incomingRows.length + outgoingRows.length;

  return (
    <div className="ag-ref-graph">
      <div className="ag-ref-header">
        <div className="ag-ref-controls">
          <button
            type="button"
            className="ag-btn"
            disabled={!canGoBack}
            onClick={onBack}
            title="Go back to previous focused file"
          >
            ← Back
          </button>
          <button
            type="button"
            className={`ag-btn ${autoFollow ? 'active' : ''}`}
            onClick={onToggleAuto}
            title="Auto-follow the file currently touched by an active agent"
          >
            Auto
          </button>
        </div>
        <span
          className="ag-ref-summary"
          title={
            matchedRefs?.truncated
              ? 'Workspace index capped at 5,000 files'
              : matchedRefs?.maxDepthReached
                ? 'Dependency trace capped at 8 hops / 120 nodes'
                : undefined
          }
        >
          {!focusPath
            ? 'No focus'
            : loading
              ? 'Tracing…'
              : `${usedByDirectCount} in · ${importsDirectCount} out${
                  totalChainNodes > usedByDirectCount + importsDirectCount
                    ? ` · ${totalChainNodes} chain`
                    : ''
                }`}
        </span>
      </div>

      <div
        ref={searchWrapRef}
        className="ag-ref-search-wrap"
        onFocus={() => setSearchFocused(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setSearchFocused(false);
          }
        }}
      >
        <SearchBox
          value={searchQuery}
          onChange={(v) => {
            onSearchChange(v);
            setSearchFocused(true);
          }}
          placeholder="Find file in index..."
          ariaLabel="Search indexed files for references"
          inputRef={searchInputRef}
          onKeyDown={handleSearchKeyDown}
          role="combobox"
          ariaAutocomplete="list"
          ariaActiveDescendant={activeOptionId}
          ariaExpanded={isDropdownOpen}
          ariaControls="ag-ref-search-listbox"
        />

        {isDropdownOpen && (
          <div
            ref={listboxRef}
            id="ag-ref-search-listbox"
            className="ag-ref-search-results"
            role="listbox"
            aria-label="Matching indexed files"
          >
            {searchLoading && formattedResults.length === 0 && !searchError && (
              <div className="ag-ref-search-meta">Searching index…</div>
            )}
            {searchError && (
              <div className="ag-ref-search-meta is-error" role="alert">
                {searchError}
              </div>
            )}
            {!searchLoading && !searchError && matchedSearch && formattedResults.length === 0 && (
              <div className="ag-ref-search-meta">No matching indexed files.</div>
            )}
            {formattedResults.map((item, idx) => (
              <button
                key={item.relPath}
                id={`ag-ref-search-opt-${idx}`}
                type="button"
                role="option"
                aria-selected={idx === activeResultIdx}
                data-active={idx === activeResultIdx}
                className="ag-ref-search-item"
                onMouseEnter={() => setActiveResultIdx(idx)}
                onClick={() => {
                  onSelectSearchResult(item.relPath);
                  setSearchFocused(false);
                }}
                title={item.relPath}
              >
                <FileTypeIcon fileName={item.basename} />
                <span className="ag-ref-search-name">{item.basename}</span>
                {item.showPath && <span className="ag-ref-search-path">{item.dir}</span>}
              </button>
            ))}
            {matchedSearch && matchedSearch.totalMatches > formattedResults.length && (
              <div className="ag-ref-search-meta">
                +{matchedSearch.totalMatches - formattedResults.length} more matches
              </div>
            )}
            {matchedSearch?.truncated && (
              <div className="ag-ref-search-meta">
                Index capped at {matchedSearch.indexedFiles.toLocaleString()} files
              </div>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="ag-tree-notice" role="alert">
          <span>{error}</span>
        </div>
      )}

      {!focusPath || !focusSplit ? (
        <div className="ag-empty-card">
          <span>Select a file or search the index above</span>
          <span className="ag-empty-detail">
            Reference branches trace full dependency chains from the focused source file.
          </span>
        </div>
      ) : (
        <div className="ag-ref-scroll">
          {incomingRows.length > 0 && (
            <div className="ag-ref-section">
              <div className="ag-ref-section-label">
                <span>USED BY ({usedByDirectCount} direct)</span>
                {usedByDirectCount > DEFAULT_BRANCH_CAP && (
                  <button
                    type="button"
                    className="ag-ref-more-btn"
                    onClick={() => setShowAllUsedBy((prev) => !prev)}
                  >
                    {showAllUsedBy ? 'Show less' : `Show all (${usedByDirectCount})`}
                  </button>
                )}
              </div>
              {incomingRows.map((row) => renderBranchRow(row, 'incoming'))}
            </div>
          )}

          <div
            className={`ag-ref-focus-row ${focusActiveState !== 'idle' ? `ag-state-${focusActiveState}` : ''}`}
            tabIndex={0}
            aria-label={`Focused file ${focusPath}`}
            onDoubleClick={() => onOpenFile(focusPath)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onOpenFile(focusPath);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setContextMenu({ x: e.clientX, y: e.clientY, relPath: focusPath });
            }}
            title={`${focusPath} (Double-click or Enter to open in Orca)`}
          >
            <FocusRailSvg
              maxLane={maxLane}
              hasUsedBy={incomingRows.length > 0}
              hasImports={outgoingRows.length > 0}
              trunkColor={focusColor}
            />
            <FileTypeIcon
              fileName={focusSplit.name}
              isSecret={focusStatus?.isSecret}
              activeState={focusActiveState}
              isGuarded={focusStatus?.isGuarded}
            />
            <span className="ag-ref-name is-focus">{focusSplit.name}</span>
            {focusSplit.dir && <span className="ag-ref-path">{focusSplit.dir}</span>}
            {renderBadge(focusPath)}
          </div>

          {outgoingRows.length > 0 && (
            <div className="ag-ref-section">
              <div className="ag-ref-section-label">
                <span>IMPORTS ({importsDirectCount} direct)</span>
                {importsDirectCount > DEFAULT_BRANCH_CAP && (
                  <button
                    type="button"
                    className="ag-ref-more-btn"
                    onClick={() => setShowAllImports((prev) => !prev)}
                  >
                    {showAllImports ? 'Show less' : `Show all (${importsDirectCount})`}
                  </button>
                )}
              </div>
              {outgoingRows.map((row) => renderBranchRow(row, 'outgoing'))}
            </div>
          )}

          {!loading && incomingRows.length === 0 && outgoingRows.length === 0 && (
            <div className="ag-ref-empty-hint">
              No code references detected for this file.
            </div>
          )}
        </div>
      )}

      {contextMenu && (
        <TreeContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildMenuItems(contextMenu.relPath)}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}

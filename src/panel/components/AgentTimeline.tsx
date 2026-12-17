import { useEffect, useMemo, useRef, useState } from 'react';
import {
  evaluateContextUsage,
  formatContextLimit,
  formatContextTokens,
} from '../../shared/model-context.ts';
import {
  formatProviderLabel,
  type ActivityLogRow,
  type ActivityLogsPage,
  type AgentInfo,
  type PluginSettings,
  type TimelineEvent,
  type UsageSummaryPayload,
} from '../../shared/types.ts';
import { SearchBox } from './SearchBox.tsx';

type Props = {
  agents: AgentInfo[];
  timeline: TimelineEvent[];
  settings: PluginSettings;
  usageSummary?: UsageSummaryPayload | null;
  onQueryLogs?: (cursorTs?: number, cursorId?: number, query?: string) => Promise<ActivityLogsPage>;
};

type FilterKind = 'all' | 'file' | 'tool' | 'thinking' | 'status';

function formatRelative(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

export function AgentTimeline({
  agents,
  timeline,
  settings,
  usageSummary,
  onQueryLogs,
}: Props) {
  const [filter, setFilter] = useState<FilterKind>('all');
  const [viewMode, setViewMode] = useState<'live' | 'persisted'>('live');
  const [persistedRows, setPersistedRows] = useState<ActivityLogRow[]>([]);
  const [nextCursor, setNextCursor] = useState<[number, number] | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(false);

  const [query, setQuery] = useState('');
  const reqSeqRef = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      reqSeqRef.current += 1;
    },
    []
  );

  const loadPersistedLogs = async (reset: boolean, q: string = query) => {
    if (!onQueryLogs) return;
    const seq = ++reqSeqRef.current;
    const term = q.trim() || undefined;
    setLoadingLogs(true);
    try {
      const page = reset
        ? await onQueryLogs(undefined, undefined, term)
        : await onQueryLogs(nextCursor?.[0], nextCursor?.[1], term);
      if (seq !== reqSeqRef.current) return; // stale response (newer query / mode / workspace)
      const incomingRows = Array.isArray(page?.rows) ? page.rows : [];
      const nextCur = page?.nextCursor ?? null;
      setPersistedRows((prev) => (reset ? incomingRows : [...prev, ...incomingRows]));
      setNextCursor(nextCur);
    } catch {
      if (seq === reqSeqRef.current && reset) {
        setPersistedRows([]);
        setNextCursor(null);
      }
    } finally {
      if (seq === reqSeqRef.current) setLoadingLogs(false);
    }
  };

  const handleQueryChange = (value: string) => {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (viewMode !== 'persisted') return;
    if (value === '') {
      void loadPersistedLogs(true, '');
      return;
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      void loadPersistedLogs(true, value);
    }, 250);
  };

  const trimmedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    const safeTimeline = Array.isArray(timeline) ? timeline : [];
    const byKind = filter === 'all' ? safeTimeline : safeTimeline.filter((ev) => ev.kind === filter);
    if (!trimmedQuery) return byKind;
    return byKind.filter(
      (ev) =>
        (ev.title ?? '').toLowerCase().includes(trimmedQuery) ||
        (ev.detail?.toLowerCase().includes(trimmedQuery) ?? false) ||
        (ev.agentRole ?? '').toLowerCase().includes(trimmedQuery) ||
        (ev.kind ?? '').toLowerCase().includes(trimmedQuery)
    );
  }, [timeline, filter, trimmedQuery]);
  return (
    <div className="ag-timeline-root">
      {agents.length > 0 && (
        <div className="ag-agent-cards">
          {agents.map((ag) => {
            const ctxTokens = ag.contextTokens ?? 0;
            const outTokens = ag.outputTokens ?? 0;
            const agEval = evaluateContextUsage(ctxTokens, ag.model, settings);
            return (
              <div
                key={ag.id}
                className={`ag-agent-card ${ag.status === 'working' ? 'working' : ''}`}
                style={{ borderLeftColor: ag.color }}
              >
                <div className="ag-agent-card-head">
                  <span className="ag-agent-dot" style={{ backgroundColor: ag.color }} />
                  <strong className="ag-agent-card-role">{ag.role}</strong>
                  {ag.provider && (
                    <span className="ag-provider-pill">{formatProviderLabel(ag.provider)}</span>
                  )}
                  {ag.model && (
                    <span className="ag-model-pill" title={ag.model}>
                      {ag.model}
                    </span>
                  )}
                  <span className={`ag-status-pill ${ag.status}`}>
                    {ag.status === 'working' ? 'Working' : 'Idle'}
                  </span>
                  {ag.restored && <span className="ag-restored-pill">Restored</span>}
                </div>
                <div className="ag-agent-card-stats">
                  <span>{ag.turns ?? 0} turns</span>
                  <span>{ag.filesTouched ?? 0} files</span>
                  <span
                    className={`ag-agent-ctx level-${agEval.level}`}
                    title={`${ag.model ?? agEval.spec.family}: ${ctxTokens.toLocaleString()} / ${agEval.maxTokens.toLocaleString()} (${agEval.usedPct}%)`}
                  >
                    Ctx {formatContextTokens(ctxTokens)}/{formatContextLimit(agEval.maxTokens)}
                  </span>
                  <span>Out {formatContextTokens(outTokens)}</span>
                </div>
                {ag.lastThinking && (
                  <div className="ag-agent-card-thinking" title={ag.lastThinking}>
                    {ag.lastThinking}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="ag-timeline-toolbar">
        <span className="ag-timeline-heading">Mission Timeline</span>
        <SearchBox
          className="ag-timeline-search"
          value={query}
          onChange={handleQueryChange}
          placeholder="Search commands, files, thinking..."
          ariaLabel="Search timeline"
        />
        <div className="ag-timeline-filters">
          {onQueryLogs && (
            <button
              type="button"
              className={`ag-btn ${viewMode === 'persisted' ? 'active' : ''}`}
              onClick={() => {
                const next = viewMode === 'live' ? 'persisted' : 'live';
                setViewMode(next);
                if (debounceRef.current) clearTimeout(debounceRef.current);
                if (next === 'persisted') {
                  void loadPersistedLogs(true);
                } else {
                  reqSeqRef.current += 1;
                  setLoadingLogs(false);
                }
              }}
            >
              {viewMode === 'persisted' ? 'Live View' : 'Persisted Logs & Cost'}
            </button>
          )}
          {viewMode === 'live' &&
            (['all', 'file', 'tool', 'thinking', 'status'] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`ag-btn ${filter === k ? 'active' : ''}`}
                onClick={() => setFilter(k)}
              >
                {k === 'all' ? 'All' : k.charAt(0).toUpperCase() + k.slice(1)}
              </button>
            ))}
        </div>
      </div>

      {viewMode === 'persisted' ? (
        <div className="ag-timeline-list">
          {usageSummary?.today && usageSummary?.month && (
            <div className="ag-agent-card" style={{ marginBottom: 8 }}>
              <div className="ag-agent-card-head">
                <strong>Cost Summary</strong>
                <span className="ag-model-pill">Today ${(usageSummary.today.costUsd ?? 0).toFixed(4)}</span>
                <span className="ag-model-pill">Month ${(usageSummary.month.costUsd ?? 0).toFixed(4)}</span>
              </div>
              <div className="ag-agent-card-stats">
                {Object.entries(usageSummary.byProject ?? {}).map(([proj, b]) => (
                  <span key={proj}>
                    {proj}: ${(b.costUsd ?? 0).toFixed(4)} ({(b.tokensIn ?? 0) + (b.tokensOut ?? 0) + (b.cacheRead ?? 0) + (b.cacheWrite ?? 0)} tok)
                  </span>
                ))}
              </div>
            </div>
          )}
          {persistedRows.length === 0 ? (
            <div className="ag-empty-card">
              <strong>{loadingLogs ? 'Loading persisted logs...' : 'No persisted logs yet'}</strong>
            </div>
          ) : (
            persistedRows.map((row) => {
              const rawPayload = row.payload || row.title || '';
              const preview = rawPayload.length > 240 ? `${rawPayload.slice(0, 240)}…` : rawPayload;
              return (
                <div key={row.id} className="ag-timeline-item">
                  <span className="ag-timeline-time">{formatRelative(row.ts)}</span>
                  <span className="ag-kind-badge">{row.kind}</span>
                  <div className="ag-timeline-content">
                    <div className="ag-timeline-title" title={rawPayload.slice(0, 1000)}>
                      [{row.project || 'default'}] {preview}
                    </div>
                  </div>
                </div>
              );
            })
          )}
          {nextCursor && (
            <button
              type="button"
              className="ag-btn"
              disabled={loadingLogs}
              onClick={() => void loadPersistedLogs(false)}
            >
              {loadingLogs ? 'Loading...' : 'Load more'}
            </button>
          )}
        </div>
      ) : (
        <div className="ag-timeline-list">
        {filtered.length === 0 ? (
          <div className="ag-empty-card">
            <strong>{trimmedQuery ? 'No matching timeline events' : 'No timeline events yet'}</strong>
            <span>
              {trimmedQuery
                ? 'Nothing in the live timeline matches. Try the saved history.'
                : 'Reasoning updates, file actions, terminal commands, and spawned subagents will appear here in real time.'}
            </span>
          </div>
        ) : (
          filtered.map((ev) => (
            <div key={ev.id} className="ag-timeline-item">
              <span className="ag-timeline-time">{formatRelative(ev.timestamp)}</span>
              <span className="ag-agent-pill" style={{ borderColor: ev.agentColor }}>
                <span className="ag-agent-dot" style={{ backgroundColor: ev.agentColor }} />
                <span>{ev.agentRole}</span>
              </span>
              <span className={`ag-kind-badge kind-${ev.kind}`}>{ev.kind}</span>
              <div className="ag-timeline-content">
                <div className="ag-timeline-title">{ev.title}</div>
                {ev.detail && <div className="ag-timeline-detail">{ev.detail}</div>}
              </div>
            </div>
          ))
        )}
        {viewMode === 'live' && trimmedQuery && onQueryLogs && (
          <button
            type="button"
            className="ag-btn ag-search-db-cue"
            onClick={() => {
              setViewMode('persisted');
              void loadPersistedLogs(true);
            }}
          >
            Search older logs in DB
          </button>
        )}
        </div>
      )}
    </div>
  );
}

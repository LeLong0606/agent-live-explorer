import { useMemo, useState } from 'react';
import {
  evaluateContextUsage,
  formatContextLimit,
  formatContextTokens,
} from '../../shared/model-context.ts';
import {
  formatProviderLabel,
  type AgentInfo,
  type PluginSettings,
  type TimelineEvent,
} from '../../shared/types.ts';

type Props = {
  agents: AgentInfo[];
  timeline: TimelineEvent[];
  settings: PluginSettings;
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

export function AgentTimeline({ agents, timeline, settings }: Props) {
  const [filter, setFilter] = useState<FilterKind>('all');

  const filtered = useMemo(() => {
    if (filter === 'all') return timeline;
    return timeline.filter((ev) => ev.kind === filter);
  }, [timeline, filter]);

  return (
    <div className="ag-timeline-root">
      {agents.length > 0 && (
        <div className="ag-agent-cards">
          {agents.map((ag) => {
            const agEval = evaluateContextUsage(ag.contextTokens, ag.model, settings);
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
                  {ag.model && <span className="ag-model-pill">{ag.model}</span>}
                  <span className={`ag-status-pill ${ag.status}`}>
                    {ag.status === 'working' ? 'Working' : 'Idle'}
                  </span>
                </div>
                <div className="ag-agent-card-stats">
                  <span>{ag.turns} turns</span>
                  <span>{ag.filesTouched} files</span>
                  <span
                    className={`ag-agent-ctx level-${agEval.level}`}
                    title={`${ag.model ?? agEval.spec.family}: ${ag.contextTokens.toLocaleString()} / ${agEval.maxTokens.toLocaleString()} (${agEval.usedPct}%)`}
                  >
                    Ctx {formatContextTokens(ag.contextTokens)}/{formatContextLimit(agEval.maxTokens)}
                  </span>
                  <span>Out {formatContextTokens(ag.outputTokens)}</span>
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
        <div className="ag-timeline-filters">
          {(['all', 'file', 'tool', 'thinking', 'status'] as const).map((k) => (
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

      <div className="ag-timeline-list">
        {filtered.length === 0 ? (
          <div className="ag-empty-card">
            <strong>Chưa có sự kiện nào trong Timeline</strong>
            <span>
              Các lượt suy nghĩ, thao tác file, lệnh terminal và subagent mới sẽ xuất hiện theo thời gian thực.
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
      </div>
    </div>
  );
}

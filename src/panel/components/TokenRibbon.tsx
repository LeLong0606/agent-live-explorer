import type { AgentInfo, TokenMetrics } from '../../shared/types.ts';

type Props = {
  metrics: TokenMetrics;
  agents: AgentInfo[];
  contextWarnTokens?: number;
};

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function TokenRibbon({ metrics, agents, contextWarnTokens = 160_000 }: Props) {
  const working = agents.filter((a) => a.status === 'working');
  const leadAgent = working[0] ?? agents[0];
  const maxWindow = Math.max(200_000, contextWarnTokens);
  const ctxPct = Math.min(100, Math.round((metrics.contextTokens / maxWindow) * 100));
  const ctxLevel =
    metrics.contextTokens >= contextWarnTokens
      ? 'high'
      : ctxPct >= 60
        ? 'warn'
        : 'normal';

  return (
    <div className="ag-token-ribbon" role="status" aria-label="Agent Telemetry">
      <div
        className={`ag-metric-chip ctx-${ctxLevel}`}
        title={
          ctxLevel === 'high'
            ? `Context Window high (${metrics.contextTokens.toLocaleString()} tokens) — consider running /compact`
            : `Latest Context Window: ${metrics.contextTokens.toLocaleString()} tokens`
        }
      >
        <span className="ag-metric-label">Ctx</span>
        <span className="ag-metric-val">{formatCompact(metrics.contextTokens)}</span>
        <span className="ag-ctx-bar" aria-hidden="true">
          <span className={`ag-ctx-fill level-${ctxLevel}`} style={{ width: `${ctxPct}%` }} />
        </span>
        {ctxLevel === 'high' && (
          <span className="ag-compact-cue" title="Context near limit — run /compact">
            /compact
          </span>
        )}
      </div>

      <div
        className="ag-metric-chip"
        title={`Accumulated Cache Read: ${metrics.cacheReadTokens.toLocaleString()} tokens`}
      >
        <span className="ag-metric-label">Cache</span>
        <span className="ag-metric-val">{formatCompact(metrics.cacheReadTokens)}</span>
      </div>

      <div
        className="ag-metric-chip"
        title={`Accumulated Output: ${metrics.outputTokens.toLocaleString()} tokens`}
      >
        <span className="ag-metric-label">Out</span>
        <span className="ag-metric-val">{formatCompact(metrics.outputTokens)}</span>
      </div>

      <div className="ag-metric-chip" title="Total completed model turns">
        <span className="ag-metric-label">Turns</span>
        <span className="ag-metric-val">{metrics.totalTurns}</span>
      </div>

      {leadAgent?.lastThinking && (
        <div className="ag-thinking-ticker" title={leadAgent.lastThinking}>
          <span
            className="ag-agent-dot"
            style={{ backgroundColor: leadAgent.color }}
          />
          <span className="ag-thinking-text">{leadAgent.lastThinking}</span>
        </div>
      )}
    </div>
  );
}

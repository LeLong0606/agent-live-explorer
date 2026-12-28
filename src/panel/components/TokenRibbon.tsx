import {
  estimateContextPace,
  evaluateContextUsage,
  formatContextLimit,
  formatContextTokens,
} from '../../shared/model-context.ts';
import {
  formatProviderLabel,
  type AgentInfo,
  type PluginSettings,
  type TokenMetrics,
} from '../../shared/types.ts';

type Props = {
  metrics: TokenMetrics;
  agents: AgentInfo[];
  settings: PluginSettings;
};

export function TokenRibbon({ metrics, agents, settings }: Props) {
  const working = agents.filter((a) => a.status === 'working');
  const leadAgent = working[0] ?? agents[0];
  const focusAgent = working[0] ?? agents.find((a) => a.isMain) ?? agents[0];
  const activeModel =
    metrics.activeModel ?? agents.find((a) => a.isMain)?.model ?? agents[0]?.model;
  const ctxEval = evaluateContextUsage(metrics.contextTokens, activeModel, settings);
  const paceContextTokens =
    focusAgent && focusAgent.contextTokens > 0 ? focusAgent.contextTokens : metrics.contextTokens;
  const paceTurns = focusAgent && focusAgent.turns > 0 ? focusAgent.turns : metrics.totalTurns;
  const pace = estimateContextPace(paceContextTokens, paceTurns, ctxEval.compactTokens);

  const modelLabel = activeModel ?? ctxEval.spec.family;
  const providerLabel = formatProviderLabel(metrics.activeProvider);
  const modeLabel = ctxEval.mode === 'auto' ? 'Auto' : 'Manual';
  const sourceNote =
    ctxEval.spec.source === 'override'
      ? ' · Custom Limit'
      : ctxEval.spec.source === 'fallback'
        ? ' · Default 1M'
        : '';

  const paceLine = pace
    ? `Pace: ~${formatContextTokens(pace.avgPerTurn)}/turn · ${
        pace.turnsToCompact === 0
          ? ctxEval.contextTokens >= ctxEval.compactTokens
            ? 'at /compact threshold'
            : '<1 turn to /compact'
          : `~${pace.turnsToCompact} turns to /compact`
      }`
    : '';

  const ctxTooltip = [
    `${providerLabel ? `Provider: ${providerLabel} · ` : ''}Model: ${modelLabel}${sourceNote}`,
    `Context: ${metrics.contextTokens.toLocaleString()} / ${ctxEval.maxTokens.toLocaleString()} (${ctxEval.usedPct}%)`,
    `Alert (${modeLabel}): Warn ${formatContextTokens(ctxEval.warnTokens)} · /compact ${formatContextTokens(ctxEval.compactTokens)}`,
    paceLine,
    ctxEval.level === 'high' ? 'Near compact limit — consider running /compact.' : '',
  ]
    .filter(Boolean)
    .join('\n');

  const cacheReadLabel = formatContextTokens(metrics.cacheReadTokens);
  const cacheTooltip =
    metrics.latestCacheReadTokens > 0
      ? `Latest Cache Read: ${metrics.latestCacheReadTokens.toLocaleString()} tokens · Session Cache Read: ${metrics.cacheReadTokens.toLocaleString()} tokens`
      : `Session Cache Read: ${metrics.cacheReadTokens.toLocaleString()} tokens`;

  const barWidthPct = Math.min(100, ctxEval.usedPct);

  return (
    <div className="ag-token-ribbon" role="status" aria-label="Agent Telemetry">
      <div className={`ag-metric-chip ctx-${ctxEval.level}`} title={ctxTooltip}>
        <span className="ag-metric-label">Ctx</span>
        <span className="ag-metric-val">
          {formatContextTokens(metrics.contextTokens)}
          <span className="ag-metric-denom">/{formatContextLimit(ctxEval.maxTokens)}</span>
        </span>
        <span className="ag-ctx-bar" aria-hidden="true">
          <span
            className={`ag-ctx-fill level-${ctxEval.level}`}
            style={{ width: `${barWidthPct}%` }}
          />
          <span
            className="ag-ctx-tick warn"
            style={{ left: `${ctxEval.warnPct}%` }}
          />
          <span
            className="ag-ctx-tick compact"
            style={{ left: `${ctxEval.compactPct}%` }}
          />
        </span>
        {pace && pace.turnsToCompact > 0 && ctxEval.level === 'warn' && (
          <span
            className="ag-pace-pill"
            title={`Estimated ~${pace.turnsToCompact} turns until /compact (~${formatContextTokens(pace.avgPerTurn)}/turn)`}
          >
            ~{pace.turnsToCompact}t
          </span>
        )}
        {(ctxEval.level === 'high' || ctxEval.usedPct > 100) && (
          <span className="ag-compact-cue" title="Context near/over limit — run /compact">
            {ctxEval.usedPct > 100 ? `${ctxEval.usedPct}% /compact` : '/compact'}
          </span>
        )}
      </div>

      <div className="ag-metric-chip" title={cacheTooltip}>
        <span className="ag-metric-label">Cache</span>
        <span className="ag-metric-val">{cacheReadLabel}</span>
      </div>

      <div
        className="ag-metric-chip"
        title={`Accumulated Output: ${metrics.outputTokens.toLocaleString()} tokens`}
      >
        <span className="ag-metric-label">Out</span>
        <span className="ag-metric-val">{formatContextTokens(metrics.outputTokens)}</span>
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

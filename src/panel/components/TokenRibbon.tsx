import {
  evaluateContextUsage,
  formatContextLimit,
  formatContextTokens,
} from '../../shared/model-context.ts';
import {
  formatProviderLabel,
  type AgentInfo,
  type AgentProvider,
  type PluginSettings,
  type ProviderBillingInfo,
  type TokenMetrics,
  type UsageSummaryPayload,
} from '../../shared/types.ts';

type Props = {
  metrics: TokenMetrics;
  agents: AgentInfo[];
  settings: PluginSettings;
  usageSummary?: UsageSummaryPayload | null;
  providerBilling?: Record<string, ProviderBillingInfo>;
};

export function TokenRibbon({ metrics, agents, settings, usageSummary, providerBilling }: Props) {
  const working = agents.filter((a) => a.status === 'working');
  const leadAgent = working[0] ?? agents[0];
  const activeModel =
    metrics.activeModel ?? agents.find((a) => a.isMain)?.model ?? agents[0]?.model;
  const ctxEval = evaluateContextUsage(metrics.contextTokens, activeModel, settings);

  const modelLabel = activeModel ?? ctxEval.spec.family;
  const providerLabel = formatProviderLabel(metrics.activeProvider);
  const modeLabel = ctxEval.mode === 'auto' ? 'Auto' : 'Manual';
  const sourceNote =
    ctxEval.spec.source === 'override'
      ? ' · Custom Limit'
      : ctxEval.spec.source === 'fallback'
        ? ' · Default 1M'
        : '';

  const ctxTooltip = [
    `${providerLabel ? `Provider: ${providerLabel} · ` : ''}Model: ${modelLabel}${sourceNote}`,
    `Context: ${metrics.contextTokens.toLocaleString()} / ${ctxEval.maxTokens.toLocaleString()} (${ctxEval.usedPct}%)`,
    `Alert (${modeLabel}): Warn ${formatContextTokens(ctxEval.warnTokens)} · /compact ${formatContextTokens(ctxEval.compactTokens)}`,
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
  const billingLines = providerBilling
    ? Object.entries(providerBilling).map(([k, info]) => {
        const label = formatProviderLabel(k as AgentProvider) || k;
        const modeTag =
          info.mode === 'subscription'
            ? 'Subscription'
            : info.mode === 'api-gateway'
              ? 'API Gateway (~est)'
              : 'API (~est)';
        return `Detected · ${label}: ${modeTag} (${info.reason})`;
      })
    : [];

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

      {usageSummary?.today && usageSummary?.month && (
        <div
          className={`ag-metric-chip ${
            (settings.dailyBudgetUsd != null && (usageSummary.today.costUsd ?? 0) > settings.dailyBudgetUsd) ||
            (settings.monthlyBudgetUsd != null && (usageSummary.month.costUsd ?? 0) > settings.monthlyBudgetUsd)
              ? 'ctx-high'
              : ''
          }`}
          title={[
            `Today: $${(usageSummary.today.costUsd ?? 0).toFixed(4)} · Month: $${(usageSummary.month.costUsd ?? 0).toFixed(4)}`,
            (settings.subscriptionProviders?.length ?? 0) > 0
              ? `Subscription ($0): ${settings.subscriptionProviders!.join(', ')}`
              : 'All providers billed at API rates (~est)',
            ...billingLines,
            `DB: ${usageSummary.dataDir ?? ''}`,
          ].join('\n')}
        >
          <span className="ag-metric-label">Cost</span>
          <span className="ag-metric-val">
            ${(usageSummary.today.costUsd ?? 0).toFixed(2)}
            <span className="ag-metric-denom">d / ${(usageSummary.month.costUsd ?? 0).toFixed(2)}m</span>
          </span>
        </div>
      )}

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

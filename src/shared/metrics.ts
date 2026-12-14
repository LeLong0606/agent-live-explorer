import type { AgentInfo, TokenMetrics } from './types.ts';

/**
 * Pure aggregation of header metrics (Ctx / Cache / Out / Turns) over any subset of agents.
 * Used by the worker for the global view and by the panel for per-conversation views.
 */
export function computeTokenMetrics(agents: Iterable<AgentInfo>): TokenMetrics {
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let totalTurns = 0;

  let bestWorkingMain: AgentInfo | undefined;
  let bestIdleMain: AgentInfo | undefined;
  let bestAnyWithCtx: AgentInfo | undefined;
  let bestAnyMain: AgentInfo | undefined;

  for (const a of agents) {
    cacheReadTokens += a.cacheReadTokens;
    outputTokens += a.outputTokens;
    totalTurns += a.turns;

    if (a.isMain) {
      if (!bestAnyMain || a.lastActivityAt >= bestAnyMain.lastActivityAt) {
        bestAnyMain = a;
      }
      if (a.contextTokens > 0) {
        if (a.status === 'working') {
          if (!bestWorkingMain || a.lastActivityAt >= bestWorkingMain.lastActivityAt) {
            bestWorkingMain = a;
          }
        } else if (!bestIdleMain || a.lastActivityAt >= bestIdleMain.lastActivityAt) {
          bestIdleMain = a;
        }
      }
    }

    if (a.contextTokens > 0) {
      if (!bestAnyWithCtx || a.lastActivityAt >= bestAnyWithCtx.lastActivityAt) {
        bestAnyWithCtx = a;
      }
    }
  }

  const focusAgent = bestWorkingMain ?? bestIdleMain ?? bestAnyWithCtx ?? bestAnyMain;
  const contextTokens = focusAgent?.contextTokens ?? 0;
  const latestCacheReadTokens = focusAgent?.latestCacheReadTokens ?? 0;
  const activeModel = focusAgent?.model;
  const activeProvider = focusAgent?.provider;

  const cacheHitPct =
    contextTokens > 0
      ? Math.min(100, Math.round((latestCacheReadTokens / contextTokens) * 100))
      : 0;

  return {
    contextTokens,
    ...(activeModel ? { activeModel } : {}),
    ...(activeProvider ? { activeProvider } : {}),
    latestCacheReadTokens,
    cacheHitPct,
    cacheReadTokens,
    outputTokens,
    totalTurns,
  };
}

import type { OrcaWorkerApi } from 'orca/worker';
import {
  evaluateContextUsage,
  formatContextLimit,
  formatContextTokens,
} from '../shared/model-context.ts';
import {
  DEFAULT_PLUGIN_SETTINGS,
  type AgentInfo,
  type PluginSettings,
  type TokenMetrics,
} from '../shared/types.ts';

const STATUS_ITEM_ID = 'live-status';
const MAX_STATUS_TEXT_LEN = 64;
const MAX_TOOLTIP_LEN = 256;

export function formatCompactTokens(n: number): string {
  return formatContextTokens(n);
}

export function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}

export class StatusBarUpdater {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastPayloadKey = '';
  private settings: PluginSettings = { ...DEFAULT_PLUGIN_SETTINGS };

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly debounceMs = 500
  ) {}

  updateSettings(settings: PluginSettings): void {
    this.settings = { ...settings };
  }

  schedule(agents: AgentInfo[], metrics: TokenMetrics, activeFile?: string | null): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(agents, metrics, activeFile);
    }, this.debounceMs);
  }

  async flush(agents: AgentInfo[], metrics: TokenMetrics, activeFile?: string | null): Promise<void> {
    const working = agents.filter((a) => a.status === 'working');
    const workingCount = working.length;
    const activeModel =
      metrics.activeModel ?? agents.find((a) => a.isMain)?.model ?? agents[0]?.model;
    const ctxEval = evaluateContextUsage(metrics.contextTokens, activeModel, this.settings);
    const ctxLabel = `${formatContextTokens(metrics.contextTokens)}/${formatContextLimit(ctxEval.maxTokens)}`;

    let rawText = 'Agent Idle';
    let tone: 'neutral' | 'accent' = 'neutral';

    if (workingCount > 0) {
      tone = 'accent';
      const filePart = activeFile ? ` · ${activeFile.split('/').pop() ?? activeFile}` : '';
      rawText =
        metrics.contextTokens > 0
          ? `${workingCount} working · ${ctxLabel}${filePart}`
          : `${workingCount} working${filePart}`;
    } else if (metrics.totalTurns > 0 || metrics.contextTokens > 0) {
      rawText = `Idle · ${ctxLabel} · ${metrics.totalTurns}t`;
    }

    const text = truncateText(rawText, MAX_STATUS_TEXT_LEN);
    const workingNames = working.map((a) => a.role).join(', ') || 'None';
    const modelPart = activeModel ? ` (${activeModel})` : '';
    const tooltip = truncateText(
      `Working: ${workingNames} | Context: ${metrics.contextTokens.toLocaleString()} / ${ctxEval.maxTokens.toLocaleString()} (${ctxEval.usedPct}%)${modelPart} | Cache Hit: ${metrics.cacheHitPct}% | Output: ${metrics.outputTokens.toLocaleString()}`,
      MAX_TOOLTIP_LEN
    );

    const payloadKey = `${tone}|${text}|${tooltip}`;
    if (payloadKey === this.lastPayloadKey) return;
    this.lastPayloadKey = payloadKey;

    try {
      await this.orca.host.call('statusBar.update', {
        id: STATUS_ITEM_ID,
        text,
        icon: 'activity',
        tone,
        tooltip,
        visible: true,
      });
    } catch {
      // Ignore host statusBar errors during startup/shutdown
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

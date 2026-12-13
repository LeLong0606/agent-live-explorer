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

    let rawText = 'Antigravity Idle';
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

export class SmartNotifier {
  private readonly lastGuardedAt = new Map<string, number>();
  private workingStartedAt: number | null = null;
  private lastStatusNotifyAt: number | null = null;
  private enabled = true;
  private minRunDurationMs: number;
  private settings: PluginSettings = { ...DEFAULT_PLUGIN_SETTINGS };
  private lastEffectiveCompactTokens = 0;
  private contextWarned = false;

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly cooldownMs = 10_000,
    minRunDurationMs = 20_000
  ) {
    this.minRunDurationMs = minRunDurationMs;
  }

  updateSettings(settings: PluginSettings): void {
    this.enabled = settings.notificationsEnabled;
    this.minRunDurationMs = Math.max(1, settings.longRunThresholdSec) * 1000;
    const changed =
      settings.contextWarnMode !== this.settings.contextWarnMode ||
      settings.contextWarnTokens !== this.settings.contextWarnTokens ||
      settings.customContextMaxTokens !== this.settings.customContextMaxTokens;
    this.settings = { ...settings };
    if (changed) {
      this.contextWarned = false;
    }
  }

  resetWorkspace(): void {
    this.contextWarned = false;
    this.lastEffectiveCompactTokens = 0;
    this.workingStartedAt = null;
  }

  async checkContextThreshold(contextTokens: number, activeModel?: string): Promise<boolean> {
    const ctxEval = evaluateContextUsage(contextTokens, activeModel, this.settings);
    if (ctxEval.compactTokens !== this.lastEffectiveCompactTokens) {
      this.lastEffectiveCompactTokens = ctxEval.compactTokens;
      this.contextWarned = false;
    }
    if (contextTokens < ctxEval.compactTokens * 0.7) {
      this.contextWarned = false;
      return false;
    }
    if (!this.enabled || this.contextWarned || ctxEval.level !== 'high') {
      return false;
    }
    this.contextWarned = true;
    const modelSuffix = activeModel ? ` on ${activeModel}` : '';
    try {
      await this.orca.host.call('notifications.show', {
        title: 'Context Window High',
        body: `Reached ${formatContextTokens(contextTokens)} / ${formatContextLimit(ctxEval.maxTokens)} (${ctxEval.usedPct}%)${modelSuffix}. Consider running /compact.`,
      });
      return true;
    } catch {
      return false;
    }
  }

  async notifyGuardedPath(relPath: string, agentRole?: string, now = Date.now()): Promise<boolean> {
    if (!this.enabled) return false;
    const prev = this.lastGuardedAt.get(relPath);
    if (prev !== undefined && now - prev < this.cooldownMs) return false;
    this.lastGuardedAt.set(relPath, now);

    const prefix = agentRole ? `[${agentRole}] ` : '';
    try {
      await this.orca.host.call('notifications.show', {
        title: 'Guarded Path Touched',
        body: `${prefix}${relPath}`,
      });
      return true;
    } catch {
      return false;
    }
  }

  async onAgentStatusChanged(
    state: 'working' | 'blocked' | 'waiting' | 'done',
    agentName?: string,
    now = Date.now()
  ): Promise<boolean> {
    if (state === 'working') {
      if (this.workingStartedAt === null) {
        this.workingStartedAt = now;
      }
      return false;
    }

    const startedAt = this.workingStartedAt;
    if (state === 'done') {
      this.workingStartedAt = null;
      if (startedAt === null || now - startedAt < this.minRunDurationMs) {
        return false;
      }
    } else if (state === 'blocked') {
      this.workingStartedAt = null;
    } else {
      return false;
    }

    if (!this.enabled) return false;
    if (this.lastStatusNotifyAt !== null && now - this.lastStatusNotifyAt < this.cooldownMs) {
      return false;
    }
    this.lastStatusNotifyAt = now;

    const elapsedSec = startedAt !== null ? Math.round((now - startedAt) / 1000) : 0;
    const label = agentName ? `${agentName} ` : 'Agent ';
    const title = state === 'blocked' ? 'Antigravity Blocked' : 'Antigravity Finished';
    const body =
      state === 'blocked'
        ? `${label}needs input or approval.`
        : `${label}completed after ${elapsedSec}s.`;

    try {
      await this.orca.host.call('notifications.show', { title, body });
      return true;
    } catch {
      return false;
    }
  }
}

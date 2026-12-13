import type { OrcaWorkerApi } from 'orca/worker';
import type { AgentInfo, PluginSettings, TokenMetrics } from '../shared/types.ts';

const STATUS_ITEM_ID = 'live-status';
const MAX_STATUS_TEXT_LEN = 64;
const MAX_TOOLTIP_LEN = 256;

export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}

export class StatusBarUpdater {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastPayloadKey = '';

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly debounceMs = 500
  ) {}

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
    const ctxLabel = formatCompactTokens(metrics.contextTokens);

    let rawText = 'Antigravity Idle';
    let tone: 'neutral' | 'accent' = 'neutral';

    if (workingCount > 0) {
      tone = 'accent';
      const filePart = activeFile ? ` · ${activeFile.split('/').pop() ?? activeFile}` : '';
      rawText =
        metrics.contextTokens > 0
          ? `${workingCount} working · ${ctxLabel} ctx${filePart}`
          : `${workingCount} working${filePart}`;
    } else if (metrics.totalTurns > 0 || metrics.contextTokens > 0) {
      rawText = `Idle · ${ctxLabel} ctx · ${metrics.totalTurns}t`;
    }

    const text = truncateText(rawText, MAX_STATUS_TEXT_LEN);
    const workingNames = working.map((a) => a.role).join(', ') || 'None';
    const tooltip = truncateText(
      `Working: ${workingNames} | Context: ${metrics.contextTokens.toLocaleString()} | Cache Hit: ${metrics.cacheHitPct}% | Output: ${metrics.outputTokens.toLocaleString()}`,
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
  private contextWarnTokens = 160_000;
  private contextWarned = false;

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly cooldownMs = 10_000,
    minRunDurationMs = 20_000
  ) {
    this.minRunDurationMs = minRunDurationMs;
  }

  updateSettings(settings: PluginSettings): void {
    const nextWarn = Math.max(10_000, settings.contextWarnTokens);
    if (nextWarn !== this.contextWarnTokens) {
      this.contextWarned = false;
    }
    this.enabled = settings.notificationsEnabled;
    this.minRunDurationMs = Math.max(1, settings.longRunThresholdSec) * 1000;
    this.contextWarnTokens = nextWarn;
  }

  resetWorkspace(): void {
    this.contextWarned = false;
    this.workingStartedAt = null;
  }

  async checkContextThreshold(contextTokens: number): Promise<boolean> {
    if (contextTokens < this.contextWarnTokens * 0.7) {
      this.contextWarned = false;
      return false;
    }
    if (!this.enabled || this.contextWarned || contextTokens < this.contextWarnTokens) {
      return false;
    }
    this.contextWarned = true;
    try {
      await this.orca.host.call('notifications.show', {
        title: 'Context Window High',
        body: `Reached ${formatCompactTokens(contextTokens)} tokens. Consider running /compact.`,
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

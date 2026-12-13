import type {
  AgentInfo,
  FileActivityState,
  TimelineEvent,
  TokenMetrics,
} from '../shared/types.ts';

const MAIN_COLOR = '#f59e0b';
const SUBAGENT_PALETTE = [
  '#a855f7', // Purple
  '#06b6d4', // Cyan
  '#ec4899', // Pink
  '#10b981', // Emerald
  '#6366f1', // Indigo
  '#f97316', // Orange
];

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type PendingInvoke = {
  parentConvId: string;
  role: string;
  typeName: string;
  model?: string;
  createdAt: number;
};

const MAX_TIMELINE_EVENTS = 50;

export class SubagentRegistry {
  private readonly agents = new Map<string, AgentInfo>();
  private readonly pendingInvokes: PendingInvoke[] = [];
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly seenSteps = new Set<string>();
  private readonly touchedFilesByAgent = new Map<string, Set<string>>();
  private readonly timeline: TimelineEvent[] = [];
  private mainConvId: string | null = null;
  private subagentCounter = 0;
  private timelineCounter = 0;

  constructor(
    private readonly idleTimeoutMs = 8000,
    private readonly onChange?: () => void
  ) {}

  ensureAgent(convId: string, isMainHint = false): AgentInfo {
    const existing = this.agents.get(convId);
    if (existing) return existing;

    const now = Date.now();
    // Check if there is a very recent pending invoke that hasn't been bound yet
    const recentPendingIdx = !isMainHint
      ? this.pendingInvokes.findIndex((p) => p.parentConvId !== convId && now - p.createdAt <= 3000)
      : -1;

    let isMain = isMainHint;
    if (!this.mainConvId && recentPendingIdx === -1) {
      isMain = true;
      this.mainConvId = convId;
    }

    let role = isMain ? 'Main Agent' : `Subagent #${++this.subagentCounter}`;
    let typeName = isMain ? 'main' : 'subagent';
    let model: string | undefined;

    if (recentPendingIdx !== -1) {
      const [pending] = this.pendingInvokes.splice(recentPendingIdx, 1);
      role = pending.role || role;
      typeName = pending.typeName || typeName;
      model = pending.model;
      isMain = false;
    }

    const color = isMain
      ? MAIN_COLOR
      : SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length];

    const info: AgentInfo = {
      id: convId,
      role,
      typeName,
      ...(model ? { model } : {}),
      color,
      isMain,
      status: 'idle',
      lastActivityAt: now,
      startedAt: now,
      inputTokens: 0,
      contextTokens: 0,
      latestCacheReadTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      filesTouched: 0,
    };
    this.agents.set(convId, info);
    return info;
  }

  registerPendingInvoke(
    parentConvId: string,
    role: string,
    typeName: string,
    model?: string
  ): void {
    // Ensure parent is registered (likely Main if none yet)
    this.ensureAgent(parentConvId, this.mainConvId === null);
    this.pendingInvokes.push({
      parentConvId,
      role: role || 'Subagent',
      typeName: typeName || 'subagent',
      ...(model ? { model } : {}),
      createdAt: Date.now(),
    });
  }

  bindFromGenericOutput(parentConvId: string, content: string): AgentInfo | null {
    if (this.pendingInvokes.length === 0) return null;
    const match = content.match(UUID_REGEX);
    if (!match) return null;
    const targetConvId = match[0];
    if (targetConvId === parentConvId) return null;

    const idx = this.pendingInvokes.findIndex((p) => p.parentConvId === parentConvId);
    if (idx === -1) return null;
    const [pending] = this.pendingInvokes.splice(idx, 1);

    const existing = this.agents.get(targetConvId);
    if (existing) {
      existing.role = pending.role || existing.role;
      existing.typeName = pending.typeName || existing.typeName;
      if (pending.model && !existing.model) existing.model = pending.model;
      existing.isMain = false;
      this.onChange?.();
      return existing;
    }

    this.subagentCounter += 1;
    const now = Date.now();
    const info: AgentInfo = {
      id: targetConvId,
      role: pending.role || `Subagent #${this.subagentCounter}`,
      typeName: pending.typeName || 'subagent',
      ...(pending.model ? { model: pending.model } : {}),
      color: SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length],
      isMain: false,
      status: 'working',
      lastActivityAt: now,
      startedAt: now,
      inputTokens: 0,
      contextTokens: 0,
      latestCacheReadTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      filesTouched: 0,
    };
    this.agents.set(targetConvId, info);
    this.scheduleIdle(targetConvId);
    this.recordTimelineEvent({
      timestamp: now,
      agentId: info.id,
      agentRole: info.role,
      agentColor: info.color,
      kind: 'status',
      title: `Spawned ${info.role}`,
      ...(info.model ? { detail: info.model } : {}),
    });
    this.onChange?.();
    return info;
  }

  hasAgent(convId: string): boolean {
    return this.agents.has(convId);
  }

  touchAgent(convId: string, model?: string): AgentInfo {
    const info = this.ensureAgent(convId);
    info.status = 'working';
    info.lastActivityAt = Date.now();
    if (model) {
      info.model = model;
    }
    this.scheduleIdle(convId);
    return info;
  }

  recordTurnMetrics(
    convId: string,
    opts: {
      stepIndex?: number;
      model?: string;
      inputTokens?: number;
      cacheReadTokens?: number;
      outputTokens?: number;
      thinking?: string;
    }
  ): AgentInfo {
    const info = this.touchAgent(convId, opts.model);

    if (typeof opts.thinking === 'string') {
      const cleaned = opts.thinking.replace(/\s+/g, ' ').trim();
      if (cleaned) {
        info.lastThinking = cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
      }
    }

    if (typeof opts.stepIndex === 'number') {
      const stepKey = `${convId}:${opts.stepIndex}`;
      if (this.seenSteps.has(stepKey)) {
        return info;
      }
      this.seenSteps.add(stepKey);
    }

    const hasTokenData =
      typeof opts.inputTokens === 'number' ||
      typeof opts.cacheReadTokens === 'number' ||
      typeof opts.outputTokens === 'number';

    if (hasTokenData) {
      info.turns += 1;
      const turnInput =
        typeof opts.inputTokens === 'number' && opts.inputTokens >= 0 ? opts.inputTokens : 0;
      const turnCacheRead =
        typeof opts.cacheReadTokens === 'number' && opts.cacheReadTokens >= 0
          ? opts.cacheReadTokens
          : 0;
      const turnContext = turnInput + turnCacheRead;

      if (typeof opts.inputTokens === 'number' && opts.inputTokens >= 0) {
        info.inputTokens = turnInput;
      }
      if (typeof opts.cacheReadTokens === 'number' && opts.cacheReadTokens >= 0) {
        info.latestCacheReadTokens = turnCacheRead;
        info.cacheReadTokens += turnCacheRead;
      } else {
        info.latestCacheReadTokens = 0;
      }
      if (turnContext > 0) {
        info.contextTokens = turnContext;
      }
      if (typeof opts.outputTokens === 'number' && opts.outputTokens >= 0) {
        info.outputTokens += opts.outputTokens;
      }
    }

    if (info.lastThinking) {
      this.recordTimelineEvent({
        timestamp: Date.now(),
        agentId: info.id,
        agentRole: info.role,
        agentColor: info.color,
        kind: 'thinking',
        title: info.lastThinking,
      });
    }

    this.onChange?.();
    return info;
  }

  recordFileTouch(
    convId: string,
    relPath: string,
    verb = 'Modified',
    action?: FileActivityState
  ): void {
    const info = this.ensureAgent(convId);
    let set = this.touchedFilesByAgent.get(convId);
    if (!set) {
      set = new Set<string>();
      this.touchedFilesByAgent.set(convId, set);
    }
    set.add(relPath);
    info.filesTouched = set.size;
    info.activeFile = relPath;
    if (action) {
      info.activeAction = action;
    }
    this.recordTimelineEvent({
      timestamp: Date.now(),
      agentId: info.id,
      agentRole: info.role,
      agentColor: info.color,
      kind: 'file',
      title: `${verb} ${relPath}`,
    });
  }

  recordTimelineEvent(ev: Omit<TimelineEvent, 'id'>): void {
    this.timelineCounter += 1;
    const item: TimelineEvent = {
      id: `tl-${this.timelineCounter}`,
      timestamp: ev.timestamp,
      agentId: ev.agentId,
      agentRole: ev.agentRole,
      agentColor: ev.agentColor,
      kind: ev.kind,
      title: ev.title,
      ...(ev.detail ? { detail: ev.detail } : {}),
    };
    this.timeline.unshift(item);
    if (this.timeline.length > MAX_TIMELINE_EVENTS) {
      this.timeline.length = MAX_TIMELINE_EVENTS;
    }
  }

  getTokenMetrics(): TokenMetrics {
    let contextTokens = 0;
    let activeModel: string | undefined;
    let latestCacheReadTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let totalTurns = 0;

    const main = this.mainConvId ? this.agents.get(this.mainConvId) : undefined;
    if (main && main.contextTokens > 0) {
      contextTokens = main.contextTokens;
      activeModel = main.model;
      latestCacheReadTokens = main.latestCacheReadTokens;
    }

    let latestContext = 0;
    let latestCache = 0;
    let latestModel: string | undefined;
    let latestActivity = -1;
    for (const a of this.agents.values()) {
      cacheReadTokens += a.cacheReadTokens;
      outputTokens += a.outputTokens;
      totalTurns += a.turns;
      if (a.lastActivityAt > latestActivity && a.contextTokens > 0) {
        latestActivity = a.lastActivityAt;
        latestContext = a.contextTokens;
        latestCache = a.latestCacheReadTokens;
        latestModel = a.model;
      }
    }
    if (contextTokens === 0 && latestContext > 0) {
      contextTokens = latestContext;
      activeModel = latestModel;
      latestCacheReadTokens = latestCache;
    } else if (!activeModel && main?.model) {
      activeModel = main.model;
    }

    const cacheHitPct =
      contextTokens > 0
        ? Math.min(100, Math.round((latestCacheReadTokens / contextTokens) * 100))
        : 0;

    return {
      contextTokens,
      ...(activeModel ? { activeModel } : {}),
      latestCacheReadTokens,
      cacheHitPct,
      cacheReadTokens,
      outputTokens,
      totalTurns,
    };
  }

  getTimeline(): TimelineEvent[] {
    return this.timeline.map((t) => ({ ...t }));
  }

  private scheduleIdle(convId: string): void {
    const prev = this.idleTimers.get(convId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.idleTimers.delete(convId);
      const entry = this.agents.get(convId);
      if (entry && entry.status !== 'idle') {
        entry.status = 'idle';
        this.onChange?.();
      }
    }, this.idleTimeoutMs);
    this.idleTimers.set(convId, timer);
  }

  getAgents(): AgentInfo[] {
    return Array.from(this.agents.values())
      .map((a) => ({ ...a }))
      .sort((a, b) => {
        if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
        return b.lastActivityAt - a.lastActivityAt;
      });
  }

  reset(): void {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    this.agents.clear();
    this.pendingInvokes.length = 0;
    this.seenSteps.clear();
    this.touchedFilesByAgent.clear();
    this.timeline.length = 0;
    this.mainConvId = null;
    this.subagentCounter = 0;
    this.timelineCounter = 0;
  }

  dispose(): void {
    this.reset();
  }
}

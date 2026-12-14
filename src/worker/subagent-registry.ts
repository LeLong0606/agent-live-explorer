import type {
  AgentInfo,
  AgentProvider,
  FileActivityState,
  TimelineEvent,
  TokenMetrics,
} from '../shared/types.ts';

const PROVIDER_MAIN_COLORS: Record<AgentProvider, string> = {
  antigravity: '#f59e0b',
  'claude-code': '#d97757',
  codex: '#10b981',
};

const PROVIDER_MAIN_ROLES: Record<AgentProvider, string> = {
  antigravity: 'Main Agent',
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
};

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
  provider: AgentProvider;
  role: string;
  typeName: string;
  model?: string;
  createdAt: number;
};

const MAX_TIMELINE_EVENTS = 50;
const MAX_SEEN_STEPS = 2000;

function addBounded(set: Set<string>, value: string, maxSize: number): void {
  set.add(value);
  if (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export class SubagentRegistry {
  private readonly agents = new Map<string, AgentInfo>();
  private readonly pendingInvokes: PendingInvoke[] = [];
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly seenSteps = new Set<string>();
  private readonly touchedFilesByAgent = new Map<string, Set<string>>();
  private readonly timeline: TimelineEvent[] = [];
  private readonly mainConvIdByProvider = new Map<AgentProvider, string>();
  private subagentCounter = 0;
  private timelineCounter = 0;

  constructor(
    private readonly idleTimeoutMs = 8000,
    private readonly onChange?: () => void,
    private readonly onTimelinePersist?: (ev: TimelineEvent) => void
  ) {}

  ensureAgent(
    convId: string,
    isMainHint = false,
    provider: AgentProvider = 'antigravity',
    isSubagentHint = false
  ): AgentInfo {
    const existing = this.agents.get(convId);
    if (existing) {
      if (!existing.provider) existing.provider = provider;
      return existing;
    }

    const now = Date.now();
    // Check if there is a very recent pending invoke for the same provider
    const recentPendingIdx = !isMainHint
      ? this.pendingInvokes.findIndex(
          (p) =>
            p.provider === provider &&
            p.parentConvId !== convId &&
            now - p.createdAt <= 3000
        )
      : -1;

    let isMain = isMainHint && !isSubagentHint;
    if (!isSubagentHint && !this.mainConvIdByProvider.has(provider) && recentPendingIdx === -1) {
      isMain = true;
      this.mainConvIdByProvider.set(provider, convId);
    }

    let role = isMain ? PROVIDER_MAIN_ROLES[provider] : `Subagent #${++this.subagentCounter}`;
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
      ? PROVIDER_MAIN_COLORS[provider]
      : SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length];

    const info: AgentInfo = {
      id: convId,
      role,
      typeName,
      provider,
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
    model?: string,
    provider: AgentProvider = 'antigravity'
  ): void {
    this.ensureAgent(parentConvId, !this.mainConvIdByProvider.has(provider), provider);
    this.pendingInvokes.push({
      parentConvId,
      provider,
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
      existing.provider = pending.provider;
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
      provider: pending.provider,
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
      provider: pending.provider,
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

  touchAgent(
    convId: string,
    model?: string,
    provider: AgentProvider = 'antigravity',
    isSubagentHint = false
  ): AgentInfo {
    const info = this.ensureAgent(convId, false, provider, isSubagentHint);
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
      provider?: AgentProvider;
      isSubagent?: boolean;
      stepIndex?: number;
      stepKey?: string;
      model?: string;
      inputTokens?: number;
      cacheReadTokens?: number;
      contextTokens?: number;
      outputTokens?: number;
      thinking?: string;
    }
  ): AgentInfo {
    const provider = opts.provider ?? this.agents.get(convId)?.provider ?? 'antigravity';
    const info = this.touchAgent(convId, opts.model, provider, opts.isSubagent ?? false);

    if (typeof opts.thinking === 'string') {
      const cleaned = opts.thinking.replace(/\s+/g, ' ').trim();
      if (cleaned) {
        info.lastThinking = cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
      }
    }

    const dedupKey =
      typeof opts.stepKey === 'string' && opts.stepKey.length > 0
        ? `${convId}:k:${opts.stepKey}`
        : typeof opts.stepIndex === 'number'
          ? `${convId}:${opts.stepIndex}`
          : null;

    if (dedupKey) {
      if (this.seenSteps.has(dedupKey)) {
        return info;
      }
      addBounded(this.seenSteps, dedupKey, MAX_SEEN_STEPS);
    }

    const hasTokenData =
      typeof opts.inputTokens === 'number' ||
      typeof opts.cacheReadTokens === 'number' ||
      typeof opts.contextTokens === 'number' ||
      typeof opts.outputTokens === 'number';

    if (hasTokenData) {
      info.turns += 1;
      const turnInput =
        typeof opts.inputTokens === 'number' && opts.inputTokens >= 0 ? opts.inputTokens : 0;
      const turnCacheRead =
        typeof opts.cacheReadTokens === 'number' && opts.cacheReadTokens >= 0
          ? opts.cacheReadTokens
          : 0;
      // Allow providers (Claude/Codex) to pass exact API context total without double-counting cached tokens
      const turnContext =
        typeof opts.contextTokens === 'number' && opts.contextTokens >= 0
          ? opts.contextTokens
          : turnInput + turnCacheRead;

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
        provider: info.provider,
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
    action?: FileActivityState,
    provider?: AgentProvider,
    isSubagentHint = false
  ): void {
    const resolvedProvider = provider ?? this.agents.get(convId)?.provider ?? 'antigravity';
    const info = this.ensureAgent(convId, false, resolvedProvider, isSubagentHint);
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
      provider: info.provider,
      kind: 'file',
      title: `${verb} ${relPath}`,
    });
  }

  recordTimelineEvent(ev: Omit<TimelineEvent, 'id'>, explicitId?: string): void {
    const id = explicitId || `tl-${ev.agentId}-${ev.kind}-${ev.timestamp}-${++this.timelineCounter}`;
    if (this.timeline.some((t) => t.id === id)) return;
    const item: TimelineEvent = {
      id,
      timestamp: ev.timestamp,
      agentId: ev.agentId,
      agentRole: ev.agentRole,
      agentColor: ev.agentColor,
      ...(ev.provider ? { provider: ev.provider } : {}),
      kind: ev.kind,
      title: ev.title,
      ...(ev.detail ? { detail: ev.detail } : {}),
    };
    this.timeline.unshift(item);
    if (this.timeline.length > MAX_TIMELINE_EVENTS) {
      this.timeline.length = MAX_TIMELINE_EVENTS;
    }
    this.onTimelinePersist?.(item);
  }

  hydrateAgents(agents: Array<Partial<AgentInfo> & { id: string; updatedAt?: number }>): void {
    const now = Date.now();
    for (const ag of agents) {
      if (this.agents.has(ag.id)) continue;
      const inputTokens = Number.isFinite(ag.inputTokens) ? Number(ag.inputTokens) : 0;
      const outputTokens = Number.isFinite(ag.outputTokens) ? Number(ag.outputTokens) : 0;
      const cacheReadTokens = Number.isFinite(ag.cacheReadTokens) ? Number(ag.cacheReadTokens) : 0;
      const latestCacheReadTokens = Number.isFinite(ag.latestCacheReadTokens)
        ? Number(ag.latestCacheReadTokens)
        : 0;
      const contextTokens = Number.isFinite(ag.contextTokens)
        ? Number(ag.contextTokens)
        : inputTokens + cacheReadTokens;
      const startedAt = Number.isFinite(ag.startedAt) ? Number(ag.startedAt) : now;
      const lastActivityAt = Number.isFinite(ag.lastActivityAt)
        ? Number(ag.lastActivityAt)
        : Number.isFinite(ag.updatedAt)
          ? Number(ag.updatedAt)
          : startedAt;
      this.agents.set(ag.id, {
        id: ag.id,
        role: ag.role || 'Agent',
        typeName: ag.typeName || 'agent',
        ...(ag.provider ? { provider: ag.provider } : {}),
        ...(ag.model ? { model: ag.model } : {}),
        color: ag.color || '#f59e0b',
        isMain: Boolean(ag.isMain),
        status: 'idle',
        startedAt,
        lastActivityAt,
        turns: Number.isFinite(ag.turns) ? Number(ag.turns) : 0,
        filesTouched: Number.isFinite(ag.filesTouched) ? Number(ag.filesTouched) : 0,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        latestCacheReadTokens,
        contextTokens,
        ...(ag.lastThinking ? { lastThinking: ag.lastThinking } : {}),
      });
    }
    this.onChange?.();
  }

  hydrateTimeline(events: TimelineEvent[]): void {
    for (const ev of events) {
      if (!ev.id || this.timeline.some((t) => t.id === ev.id)) continue;
      this.timeline.push(ev);
    }
    this.timeline.sort((a, b) => b.timestamp - a.timestamp);
    if (this.timeline.length > MAX_TIMELINE_EVENTS) {
      this.timeline.length = MAX_TIMELINE_EVENTS;
    }
    this.onChange?.();
  }

  getTokenMetrics(): TokenMetrics {
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let totalTurns = 0;

    let bestWorkingMain: AgentInfo | undefined;
    let bestIdleMain: AgentInfo | undefined;
    let bestAnyWithCtx: AgentInfo | undefined;
    let bestAnyMain: AgentInfo | undefined;

    for (const a of this.agents.values()) {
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
    this.mainConvIdByProvider.clear();
    this.subagentCounter = 0;
    this.timelineCounter = 0;
  }

  dispose(): void {
    this.reset();
  }
}

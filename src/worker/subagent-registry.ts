import type { AgentInfo } from '../shared/types.ts';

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

export class SubagentRegistry {
  private readonly agents = new Map<string, AgentInfo>();
  private readonly pendingInvokes: PendingInvoke[] = [];
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private mainConvId: string | null = null;
  private subagentCounter = 0;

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
    const info: AgentInfo = {
      id: targetConvId,
      role: pending.role || `Subagent #${this.subagentCounter}`,
      typeName: pending.typeName || 'subagent',
      ...(pending.model ? { model: pending.model } : {}),
      color: SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length],
      isMain: false,
      status: 'working',
      lastActivityAt: Date.now(),
    };
    this.agents.set(targetConvId, info);
    this.scheduleIdle(targetConvId);
    this.onChange?.();
    return info;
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
    this.mainConvId = null;
    this.subagentCounter = 0;
  }

  dispose(): void {
    this.reset();
  }
}

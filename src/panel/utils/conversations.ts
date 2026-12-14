import { computeTokenMetrics } from '../../shared/metrics.ts';
import {
  formatProviderLabel,
  type AgentInfo,
  type AgentProvider,
  type CommandWindowEntry,
  type FileActivityState,
  type FileStatusEntry,
  type TimelineEvent,
  type TokenMetrics,
} from '../../shared/types.ts';

export type ConversationSummary = {
  rootConvId: string;
  provider?: AgentProvider;
  label: string;
  status: 'working' | 'idle';
  lastActivityAt: number;
  agentCount: number;
};

export type FollowState = {
  mode: 'auto' | 'pinned';
  pinnedId: string | null;
  autoId: string | null;
  lastSwitchAt: number;
};

export const INITIAL_FOLLOW: FollowState = {
  mode: 'auto',
  pinnedId: null,
  autoId: null,
  lastSwitchAt: 0,
};

/** Quiet window before an auto-followed working chat may be replaced. */
export const AUTO_QUIET_MS = 2500;
/** Minimum time between two automatic switches. */
export const AUTO_COOLDOWN_MS = 3000;

export function rootOfAgent(a: AgentInfo): string {
  return a.rootConvId ?? a.id;
}

/** Short, human-friendly tail of an opaque conversation id. */
export function shortConvId(rootConvId: string): string {
  const stripped = rootConvId.replace(/^[a-z][a-z-]*:/i, '');
  const uuid = stripped.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return (uuid ? uuid[0] : stripped).slice(0, 6);
}

export function buildConversations(agents: AgentInfo[]): ConversationSummary[] {
  const byRoot = new Map<string, AgentInfo[]>();
  for (const a of agents) {
    const root = rootOfAgent(a);
    const list = byRoot.get(root);
    if (list) list.push(a);
    else byRoot.set(root, [a]);
  }
  const out: ConversationSummary[] = [];
  for (const [rootConvId, members] of byRoot) {
    const main = members.find((m) => m.id === rootConvId) ?? members.find((m) => m.isMain) ?? members[0];
    const provider = main.provider;
    out.push({
      rootConvId,
      ...(provider ? { provider } : {}),
      label: `${formatProviderLabel(provider) || 'Chat'} ${shortConvId(rootConvId)}`,
      status: members.some((m) => m.status === 'working') ? 'working' : 'idle',
      lastActivityAt: Math.max(...members.map((m) => m.lastActivityAt)),
      agentCount: members.length,
    });
  }
  return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

/**
 * Anti-thrash auto-follow. Returns the SAME object when nothing changes so React skips re-render.
 * Pinned mode never changes automatically (a pinned chat that goes idle stays pinned).
 */
export function resolveAutoFollow(
  state: FollowState,
  conversations: ConversationSummary[],
  now: number
): FollowState {
  if (state.mode === 'pinned') return state;

  const best =
    conversations.find((c) => c.status === 'working') ?? conversations[0] ?? null;

  if (!best) {
    return state.autoId === null ? state : { ...state, autoId: null };
  }

  const current = state.autoId
    ? (conversations.find((c) => c.rootConvId === state.autoId) ?? null)
    : null;

  if (!current) {
    return { ...state, autoId: best.rootConvId, lastSwitchAt: now };
  }
  if (best.rootConvId === current.rootConvId) return state;

  // A restored/idle chat never blocks a chat that just started working
  if (current.status === 'idle' && best.status === 'working') {
    return { ...state, autoId: best.rootConvId, lastSwitchAt: now };
  }
  const currentStillBusy = current.status === 'working' && now - current.lastActivityAt < AUTO_QUIET_MS;
  if (currentStillBusy) return state;
  if (now - state.lastSwitchAt < AUTO_COOLDOWN_MS) return state;
  if (best.lastActivityAt <= current.lastActivityAt) return state;

  return { ...state, autoId: best.rootConvId, lastSwitchAt: now };
}

export function activeRootOf(state: FollowState): string | null {
  return state.mode === 'pinned' ? state.pinnedId : state.autoId;
}

const PINNED_PRIORITY: Record<FileActivityState, number> = {
  deleting: 5,
  creating: 4,
  writing: 3,
  reading: 2,
  recently_modified: 1,
  idle: 0,
};

export type ConversationView = {
  agents: AgentInfo[];
  commands: CommandWindowEntry[];
  timeline: TimelineEvent[];
  statuses: Record<string, FileStatusEntry>;
  pinnedFiles: FileStatusEntry[];
  tokenMetrics: TokenMetrics;
};

/**
 * Pure per-conversation projection. With no active root (nothing running) everything is shown unfiltered.
 * File entries without an owner (`rootConvId` undefined, e.g. fs-watch) stay visible in every view.
 */
export function filterForConversation(
  activeRoot: string | null,
  input: {
    agents: AgentInfo[];
    commands: CommandWindowEntry[];
    timeline: TimelineEvent[];
    statuses: Record<string, FileStatusEntry>;
    fileStatuses?: FileStatusEntry[];
    pinnedFiles: FileStatusEntry[];
    tokenMetrics: TokenMetrics;
  },
  fileFilterRoot: string | null = activeRoot
): ConversationView {
  const agents = activeRoot
    ? input.agents.filter((a) => rootOfAgent(a) === activeRoot)
    : input.agents;
  const commands = activeRoot
    ? input.commands.filter((c) => c.rootConvId === activeRoot)
    : input.commands;
  const timeline = activeRoot
    ? input.timeline.filter((t) => t.rootConvId === activeRoot)
    : input.timeline;
  const tokenMetrics = activeRoot ? computeTokenMetrics(agents) : input.tokenMetrics;

  let statuses = input.statuses;
  let pinnedFiles = input.pinnedFiles;
  if (fileFilterRoot && input.fileStatuses) {
    const visible = input.fileStatuses.filter(
      (e) => !e.rootConvId || e.rootConvId === fileFilterRoot
    );
    statuses = {};
    for (const e of visible) {
      const prev = statuses[e.relPath];
      if (!prev || e.updatedAt >= prev.updatedAt) statuses[e.relPath] = e;
    }
    pinnedFiles = [...visible]
      .sort((a, b) => {
        const d = PINNED_PRIORITY[b.state] - PINNED_PRIORITY[a.state];
        return d !== 0 ? d : b.updatedAt - a.updatedAt;
      })
      .slice(0, 30);
  }

  return {
    agents,
    commands,
    timeline,
    statuses,
    pinnedFiles,
    tokenMetrics,
  };
}

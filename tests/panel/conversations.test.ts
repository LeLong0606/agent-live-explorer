import { describe, expect, it } from 'vitest';
import type { AgentInfo, FileStatusEntry } from '../../src/shared/types.ts';
import {
  AUTO_COOLDOWN_MS,
  INITIAL_FOLLOW,
  buildConversations,
  filterForConversation,
  resolveAutoFollow,
} from '../../src/panel/utils/conversations.ts';

function agent(partial: Partial<AgentInfo> & { id: string }): AgentInfo {
  return {
    role: 'Claude Code',
    typeName: 'main',
    provider: 'claude-code',
    color: '#d97757',
    isMain: true,
    status: 'idle',
    lastActivityAt: 0,
    startedAt: 0,
    inputTokens: 0,
    contextTokens: 0,
    latestCacheReadTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    turns: 0,
    filesTouched: 0,
    ...partial,
  };
}

const EMPTY_METRICS = {
  contextTokens: 0,
  latestCacheReadTokens: 0,
  cacheHitPct: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTurns: 0,
};

describe('conversation switcher logic', () => {
  const agents = [
    agent({ id: 'claude:a', rootConvId: 'claude:a', status: 'working', lastActivityAt: 10_000, contextTokens: 1000, turns: 1 }),
    agent({ id: 'claude:a-sub', rootConvId: 'claude:a', isMain: false, lastActivityAt: 9000 }),
    agent({ id: 'claude:b', rootConvId: 'claude:b', lastActivityAt: 5000, contextTokens: 9000, turns: 3 }),
  ];

  it('groups agents by rootConvId and sorts by recent activity', () => {
    const convs = buildConversations(agents);
    expect(convs.map((c) => c.rootConvId)).toEqual(['claude:a', 'claude:b']);
    expect(convs[0].agentCount).toBe(2);
    expect(convs[0].status).toBe('working');
  });

  it('auto-follow picks the working chat, then does not thrash while it is busy or cooling down', () => {
    const convs = buildConversations(agents);
    const first = resolveAutoFollow(INITIAL_FOLLOW, convs, 10_500);
    expect(first.autoId).toBe('claude:a');

    const rival = buildConversations([
      agent({ id: 'claude:a', rootConvId: 'claude:a', status: 'working', lastActivityAt: 10_400 }),
      agent({ id: 'claude:b', rootConvId: 'claude:b', status: 'working', lastActivityAt: 10_450 }),
    ]);
    // current chat still busy (< 2.5s quiet) -> stays
    expect(resolveAutoFollow(first, rival, 10_600)).toBe(first);

    // an idle (e.g. restored) chat never blocks a chat that just started working -> immediate switch
    const quiet = buildConversations([
      agent({ id: 'claude:a', rootConvId: 'claude:a', status: 'idle', lastActivityAt: 10_400 }),
      agent({ id: 'claude:b', rootConvId: 'claude:b', status: 'working', lastActivityAt: 12_000 }),
    ]);
    expect(resolveAutoFollow(first, quiet, 12_100).autoId).toBe('claude:b');

    // both idle: a newer chat only wins after the cooldown since the last switch
    const bothIdle = buildConversations([
      agent({ id: 'claude:a', rootConvId: 'claude:a', status: 'idle', lastActivityAt: 10_400 }),
      agent({ id: 'claude:b', rootConvId: 'claude:b', status: 'idle', lastActivityAt: 12_000 }),
    ]);
    expect(resolveAutoFollow(first, bothIdle, 10_600)).toBe(first);
    expect(resolveAutoFollow(first, bothIdle, 10_500 + AUTO_COOLDOWN_MS + 1).autoId).toBe('claude:b');
  });

  it('pinned mode never changes automatically', () => {
    const pinned = { mode: 'pinned' as const, pinnedId: 'claude:b', autoId: 'claude:b', lastSwitchAt: 0 };
    expect(resolveAutoFollow(pinned, buildConversations(agents), 99_999)).toBe(pinned);
  });

  it('filters views per conversation and keeps unowned fs entries visible', () => {
    const mk = (relPath: string, rootConvId?: string): FileStatusEntry => ({
      relPath,
      state: 'writing',
      isGuarded: false,
      isSecret: false,
      lastToolName: 't',
      lastSource: 'transcript',
      updatedAt: 1,
      startedAt: 1,
      ...(rootConvId ? { rootConvId } : {}),
    });
    const view = filterForConversation('claude:b', {
      agents,
      commands: [],
      timeline: [
        { id: '1', timestamp: 1, agentId: 'claude:a', agentRole: 'x', agentColor: '#fff', kind: 'tool', title: 'a', rootConvId: 'claude:a' },
        { id: '2', timestamp: 2, agentId: 'claude:b', agentRole: 'x', agentColor: '#fff', kind: 'tool', title: 'b', rootConvId: 'claude:b' },
      ],
      statuses: {},
      fileStatuses: [mk('a.ts', 'claude:a'), mk('b.ts', 'claude:b'), mk('fs.ts')],
      pinnedFiles: [],
      tokenMetrics: EMPTY_METRICS,
    });
    expect(view.agents.map((a) => a.id)).toEqual(['claude:b']);
    expect(view.timeline.map((t) => t.id)).toEqual(['2']);
    expect(Object.keys(view.statuses).sort()).toEqual(['b.ts', 'fs.ts']);
    expect(view.tokenMetrics.contextTokens).toBe(9000);

    // Auto mode (fileFilterRoot = null) keeps all workspace files visible
    const autoFileView = filterForConversation(
      'claude:b',
      {
        agents,
        commands: [],
        timeline: [],
        statuses: { 'a.ts': mk('a.ts', 'claude:a'), 'b.ts': mk('b.ts', 'claude:b'), 'fs.ts': mk('fs.ts') },
        fileStatuses: [mk('a.ts', 'claude:a'), mk('b.ts', 'claude:b'), mk('fs.ts')],
        pinnedFiles: [mk('a.ts', 'claude:a'), mk('b.ts', 'claude:b'), mk('fs.ts')],
        tokenMetrics: EMPTY_METRICS,
      },
      null
    );
    expect(Object.keys(autoFileView.statuses).sort()).toEqual(['a.ts', 'b.ts', 'fs.ts']);
    expect(autoFileView.pinnedFiles).toHaveLength(3);
  });
});

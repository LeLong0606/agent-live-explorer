import { describe, expect, it } from 'vitest';
import { SubagentRegistry } from '../../src/worker/subagent-registry.ts';

describe('SubagentRegistry', () => {
  it('assigns Main Agent to first transcript and binds invoked subagent role by UUID', () => {
    const reg = new SubagentRegistry();
    const main = reg.touchAgent('aaaaaaaa-1111-2222-3333-444444444444');
    expect(main.isMain).toBe(true);
    expect(main.role).toBe('Main Agent');

    reg.registerPendingInvoke(main.id, 'Codebase Researcher', 'research');
    const sub = reg.bindFromGenericOutput(
      main.id,
      'Subagent launched with conversationId: bbbbbbbb-1111-2222-3333-444444444444'
    );

    expect(sub).not.toBeNull();
    expect(sub?.isMain).toBe(false);
    expect(sub?.role).toBe('Codebase Researcher');
    expect(sub?.color).not.toBe(main.color);
  });

  it('gives provisional Subagent #N name and reconciles if bound later', () => {
    const reg = new SubagentRegistry();
    const main = reg.touchAgent('11111111-1111-2222-3333-444444444444');
    reg.registerPendingInvoke(main.id, 'Database Debugger', 'debugger');

    const sub = reg.touchAgent('22222222-1111-2222-3333-444444444444');
    expect(sub.isMain).toBe(false);
    expect(sub.role).toBe('Database Debugger');
  });

  it('tracks LLM model attribution on Main Agent and Subagents', () => {
    const reg = new SubagentRegistry();
    const main = reg.touchAgent('aaaaaaaa-1111-2222-3333-444444444444', 'gemini-4-neon-medium');
    expect(main.model).toBe('gemini-4-neon-medium');

    reg.registerPendingInvoke(main.id, 'Code Reviewer', 'code-reviewer', 'pro');
    const sub = reg.bindFromGenericOutput(
      main.id,
      'conversationId: cccccccc-1111-2222-3333-444444444444'
    );
    expect(sub?.model).toBe('pro');

    reg.touchAgent('cccccccc-1111-2222-3333-444444444444', 'gemini-3-pro-high');
    expect(reg.getAgents().find((a) => a.id.startsWith('cccccccc'))?.model).toBe(
      'gemini-3-pro-high'
    );
  });

  it('deduplicates turn metrics by step_index, tracks latest contextTokens, and caps timeline at 50', () => {
    const reg = new SubagentRegistry();
    const convId = 'aaaaaaaa-1111-2222-3333-444444444444';

    reg.recordTurnMetrics(convId, {
      stepIndex: 1,
      model: 'gemini-3-pro',
      inputTokens: 12000,
      cacheReadTokens: 8000,
      outputTokens: 450,
      thinking: '  Inspecting   file   structure  ',
    });

    // Duplicate step_index should not double-count
    reg.recordTurnMetrics(convId, {
      stepIndex: 1,
      inputTokens: 12000,
      cacheReadTokens: 8000,
      outputTokens: 450,
    });

    reg.recordTurnMetrics(convId, {
      stepIndex: 2,
      inputTokens: 15500,
      cacheReadTokens: 10000,
      outputTokens: 300,
    });

    const metrics = reg.getTokenMetrics();
    // contextTokens = latest inputTokens (15500) + latest cacheReadTokens (10000)
    expect(metrics.contextTokens).toBe(25500);
    expect(metrics.activeModel).toBe('gemini-3-pro');
    expect(metrics.latestCacheReadTokens).toBe(10000);
    expect(metrics.cacheHitPct).toBe(39);
    expect(metrics.cacheReadTokens).toBe(18000);
    expect(metrics.outputTokens).toBe(750);
    expect(metrics.totalTurns).toBe(2);

    // Subagent running another model must not hijack Main Agent's activeModel in global TokenMetrics
    reg.registerPendingInvoke('aaaaaaaa-1111-2222-3333-444444444444', 'Flash Helper', 'research', undefined, 'antigravity');
    reg.recordTurnMetrics('bbbbbbbb-1111-2222-3333-444444444444', {
      stepIndex: 1,
      model: 'gemini-2.5-flash-lite',
      inputTokens: 4000,
      cacheReadTokens: 1000,
      outputTokens: 120,
    });
    expect(reg.getTokenMetrics().activeModel).toBe('gemini-3-pro');
    expect(reg.getTokenMetrics().contextTokens).toBe(25500);

    const agent = reg.getAgents()[0];
    expect(agent.contextTokens).toBe(25500);
    expect(agent.lastThinking).toBe('Inspecting file structure');

    reg.recordFileTouch(convId, 'src/a.ts', 'Modified', 'writing');
    reg.recordFileTouch(convId, 'src/a.ts', 'Modified', 'writing');
    reg.recordFileTouch(convId, 'src/b.ts', 'Created', 'creating');
    expect(reg.getAgents()[0].filesTouched).toBe(2);
    expect(reg.getAgents()[0].activeFile).toBe('src/b.ts');
    expect(reg.getAgents()[0].activeAction).toBe('creating');

    for (let i = 0; i < 60; i++) {
      reg.recordTimelineEvent({
        timestamp: Date.now() + i,
        agentId: convId,
        agentRole: 'Main Agent',
        agentColor: '#f59e0b',
        kind: 'tool',
        title: `Event ${i}`,
      });
    }
    expect(reg.getTimeline().length).toBe(50);
  });

  it('tracks independent Main Agents per provider and respects explicit contextTokens & string stepKey', () => {
    const reg = new SubagentRegistry();

    reg.recordTurnMetrics('ag-session-1', {
      provider: 'antigravity',
      stepIndex: 1,
      model: 'gemini-4-neon-medium',
      inputTokens: 10_000,
      cacheReadTokens: 90_000,
      outputTokens: 300,
    });
    expect(reg.getTokenMetrics().activeProvider).toBe('antigravity');
    expect(reg.getTokenMetrics().contextTokens).toBe(100_000);

    // Claude Code Main Agent starts working in same workspace with string message.id dedup
    reg.recordTurnMetrics('claude-session-1', {
      provider: 'claude-code',
      stepKey: 'msg_01ABC',
      model: 'claude-sonnet-4-6',
      inputTokens: 12_000,
      cacheReadTokens: 48_000,
      contextTokens: 60_000,
      outputTokens: 200,
    });
    // Duplicate streaming chunk with same stepKey must be ignored
    reg.recordTurnMetrics('claude-session-1', {
      provider: 'claude-code',
      stepKey: 'msg_01ABC',
      model: 'claude-sonnet-4-6',
      inputTokens: 12_000,
      cacheReadTokens: 48_000,
      contextTokens: 60_000,
      outputTokens: 200,
    });

    const claudeAgent = reg.getAgents().find((a) => a.id === 'claude-session-1');
    expect(claudeAgent?.isMain).toBe(true);
    expect(claudeAgent?.role).toBe('Claude Code');
    expect(claudeAgent?.turns).toBe(1);

    // Codex Main Agent uses OpenAI formula where cached_input_tokens is a subset of input_tokens
    reg.recordTurnMetrics('codex-session-1', {
      provider: 'codex',
      stepKey: 'turn-1',
      model: 'gpt-5-codex',
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      contextTokens: 100_000,
      outputTokens: 450,
    });
    const codexAgent = reg.getAgents().find((a) => a.id === 'codex-session-1');
    expect(codexAgent?.isMain).toBe(true);
    expect(codexAgent?.role).toBe('Codex CLI');
    expect(codexAgent?.contextTokens).toBe(100_000);
    expect(reg.getTokenMetrics().activeProvider).toBe('codex');
    expect(reg.getTokenMetrics().activeModel).toBe('gpt-5-codex');
    expect(reg.getTokenMetrics().cacheHitPct).toBe(80);
  });

  it('hydrates DB-shaped agents safely with finite contextTokens and idle status', () => {
    const reg = new SubagentRegistry(8000);
    reg.hydrateAgents([
      {
        id: 'db-ag-1',
        role: 'Claude Code',
        typeName: 'agent',
        color: '#d97757',
        isMain: true,
        status: 'working',
        startedAt: 1000,
        updatedAt: 2000,
        turns: 3,
        filesTouched: 2,
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 800,
      },
    ]);
    const ag = reg.getAgents().find((a) => a.id === 'db-ag-1');
    expect(ag).toBeDefined();
    expect(ag?.status).toBe('idle');
    expect(ag?.contextTokens).toBe(0);
    expect(ag?.latestCacheReadTokens).toBe(0);
    expect(ag?.lastActivityAt).toBe(2000);
  });
});

describe('SubagentRegistry per-conversation roots', () => {
  it('gives each concurrent same-provider conversation its own main agent and caps timeline per root', () => {
    const reg = new SubagentRegistry();
    const a = reg.touchAgent('claude:aaa', 'claude-sonnet-4-6', 'claude-code');
    const b = reg.touchAgent('claude:bbb', 'claude-sonnet-4-6', 'claude-code');
    expect(a.isMain).toBe(true);
    expect(b.isMain).toBe(true);
    expect(a.rootConvId).toBe('claude:aaa');
    expect(b.rootConvId).toBe('claude:bbb');

    reg.registerParent('claude:aaa-sub', 'claude:aaa');
    const sub = reg.touchAgent('claude:aaa-sub', undefined, 'claude-code', true);
    expect(sub.isMain).toBe(false);
    expect(sub.rootConvId).toBe('claude:aaa');
    expect(reg.resolveRootConvId('claude:aaa-sub')).toBe('claude:aaa');

    for (let i = 0; i < 60; i++) {
      reg.recordTimelineEvent({
        timestamp: 1000 + i,
        agentId: 'claude:aaa',
        agentRole: 'Claude Code',
        agentColor: '#d97757',
        kind: 'tool',
        title: `A${i}`,
      });
    }
    reg.recordTimelineEvent({
      timestamp: 5000,
      agentId: 'claude:bbb',
      agentRole: 'Claude Code',
      agentColor: '#d97757',
      kind: 'tool',
      title: 'B0',
    });
    const tl = reg.getTimeline();
    expect(tl.filter((t) => t.rootConvId === 'claude:aaa')).toHaveLength(50);
    expect(tl.filter((t) => t.rootConvId === 'claude:bbb')).toHaveLength(1);
  });

  it('survives parent cycles when resolving the root', () => {
    const reg = new SubagentRegistry();
    reg.registerParent('x', 'y');
    reg.registerParent('y', 'x');
    expect(['x', 'y']).toContain(reg.resolveRootConvId('x'));
  });
});

describe('SubagentRegistry restored agents', () => {
  it('hydrates agents as restored/idle under their root and clears the flag on live activity', () => {
    const reg = new SubagentRegistry();
    reg.hydrateAgents([
      { id: 'claude:main', rootConvId: 'claude:main', role: 'Claude Code', isMain: true, turns: 4, updatedAt: 5000 },
      { id: 'claude:sub', rootConvId: 'claude:main', role: 'Reviewer', isMain: false, turns: 1, updatedAt: 4000 },
    ]);
    const [main, sub] = [
      reg.getAgents().find((a) => a.id === 'claude:main')!,
      reg.getAgents().find((a) => a.id === 'claude:sub')!,
    ];
    expect(main.restored).toBe(true);
    expect(main.status).toBe('idle');
    expect(main.rootConvId).toBe('claude:main');
    expect(sub.rootConvId).toBe('claude:main');
    expect(reg.resolveRootConvId('claude:sub')).toBe('claude:main');

    reg.touchAgent('claude:main', 'claude-sonnet-4-6', 'claude-code');
    const live = reg.getAgents().find((a) => a.id === 'claude:main')!;
    expect(live.status).toBe('working');
    expect(live.restored).toBeUndefined();
    expect(reg.getAgents().find((a) => a.id === 'claude:sub')!.restored).toBe(true);
  });

  it('keeps the restored main agent as the single main of its root', () => {
    const reg = new SubagentRegistry();
    reg.hydrateAgents([{ id: 'claude:main', rootConvId: 'claude:main', role: 'Claude Code', isMain: true }]);
    const again = reg.touchAgent('claude:main', undefined, 'claude-code');
    expect(again.isMain).toBe(true);
    expect(reg.getAgents().filter((a) => a.isMain)).toHaveLength(1);
  });
});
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
});

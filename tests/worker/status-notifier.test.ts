import type { OrcaWorkerApi } from 'orca/worker';
import { describe, expect, it, vi } from 'vitest';
import { type AgentInfo, type TokenMetrics } from '../../src/shared/types.ts';
import { StatusBarUpdater } from '../../src/worker/status-notifier.ts';

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: 'main-1',
    role: 'Main Agent',
    typeName: 'main',
    color: '#f59e0b',
    isMain: true,
    status: 'working',
    lastActivityAt: 1000,
    startedAt: 1000,
    inputTokens: 12000,
    contextTokens: 16000,
    latestCacheReadTokens: 4000,
    cacheReadTokens: 4000,
    outputTokens: 300,
    turns: 2,
    filesTouched: 1,
    ...overrides,
  };
}

describe('StatusBarUpdater', () => {
  it('truncates status bar text to <= 64 chars and sets accent tone when working', async () => {
    const callSpy = vi.fn().mockResolvedValue({ ok: true });
    const mockOrca = { host: { call: callSpy } } as unknown as OrcaWorkerApi;
    const updater = new StatusBarUpdater(mockOrca, 0);

    const metrics: TokenMetrics = {
      contextTokens: 52400,
      activeModel: 'gemini-4-neon-medium',
      latestCacheReadTokens: 48000,
      cacheHitPct: 92,
      cacheReadTokens: 100000,
      outputTokens: 800,
      totalTurns: 4,
    };

    await updater.flush(
      [makeAgent({ model: 'gemini-4-neon-medium' })],
      metrics,
      'src/very/deeply/nested/folder/structure/extremely-long-component-filename.tsx'
    );

    expect(callSpy).toHaveBeenCalledTimes(1);
    const [method, payload] = callSpy.mock.calls[0];
    expect(method).toBe('statusBar.update');
    expect(payload.id).toBe('live-status');
    expect(payload.tone).toBe('accent');
    expect(payload.text).toContain('52.4k/1M');
    expect(payload.tooltip).toContain('gemini-4-neon-medium');
    expect(payload.text.length).toBeLessThanOrEqual(64);
  });
});

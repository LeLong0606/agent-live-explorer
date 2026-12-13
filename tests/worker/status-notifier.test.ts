import type { OrcaWorkerApi } from 'orca/worker';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PLUGIN_SETTINGS, type AgentInfo, type TokenMetrics } from '../../src/shared/types.ts';
import { SmartNotifier, StatusBarUpdater } from '../../src/worker/status-notifier.ts';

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

describe('StatusBarUpdater & SmartNotifier', () => {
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

  it('enforces 10s cooldown on guarded path notifications and >= 20s threshold on done notifications', async () => {
    const callSpy = vi.fn().mockResolvedValue({ delivered: true });
    const mockOrca = { host: { call: callSpy } } as unknown as OrcaWorkerApi;
    const notifier = new SmartNotifier(mockOrca, 10_000, 20_000);

    // Guarded path cooldown
    expect(await notifier.notifyGuardedPath('.env', 'Main Agent', 1000)).toBe(true);
    expect(await notifier.notifyGuardedPath('.env', 'Main Agent', 5000)).toBe(false);
    expect(await notifier.notifyGuardedPath('.env', 'Main Agent', 12_000)).toBe(true);

    // Short run (< 20s) should not notify
    await notifier.onAgentStatusChanged('working', 'Antigravity', 20_000);
    expect(await notifier.onAgentStatusChanged('done', 'Antigravity', 30_000)).toBe(false);

    // Long run (>= 20s) should notify
    await notifier.onAgentStatusChanged('working', 'Antigravity', 40_000);
    expect(await notifier.onAgentStatusChanged('done', 'Antigravity', 65_000)).toBe(true);

    expect(callSpy).toHaveBeenCalledTimes(3);
  });

  it('notifies once when context crosses model-aware Auto threshold and resets after /compact', async () => {
    const callSpy = vi.fn().mockResolvedValue({ delivered: true });
    const mockOrca = { host: { call: callSpy } } as unknown as OrcaWorkerApi;
    const notifier = new SmartNotifier(mockOrca, 10_000, 20_000);

    // Gemini 4 (1M): Auto compact alert fires at 450k, NOT at 302k
    expect(await notifier.checkContextThreshold(302_000, 'gemini-4-neon-medium')).toBe(false);
    expect(await notifier.checkContextThreshold(455_000, 'gemini-4-neon-medium')).toBe(true);
    expect(await notifier.checkContextThreshold(470_000, 'gemini-4-neon-medium')).toBe(false);

    // After /compact drops context below 70% of 450k, alert re-arms
    expect(await notifier.checkContextThreshold(180_000, 'gemini-4-neon-medium')).toBe(false);
    expect(await notifier.checkContextThreshold(460_000, 'gemini-4-neon-medium')).toBe(true);

    // Claude 200k: Auto compact alert fires at 160k
    expect(await notifier.checkContextThreshold(165_000, 'claude-sonnet-4')).toBe(true);

    // Manual override (200k) applies even on Gemini
    notifier.updateSettings({
      ...DEFAULT_PLUGIN_SETTINGS,
      contextWarnMode: 'manual',
      contextWarnTokens: 200_000,
    });
    expect(await notifier.checkContextThreshold(205_000, 'gemini-4-neon-medium')).toBe(true);

    expect(callSpy).toHaveBeenCalledTimes(4);
    expect(callSpy.mock.calls[0][1].body).toContain('455k / 1M');
    expect(callSpy.mock.calls[0][1].body).toContain('gemini-4-neon-medium');
  });
});

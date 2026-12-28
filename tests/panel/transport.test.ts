import { describe, expect, it, vi } from 'vitest';
import { OrcaTransport, isRateLimitError } from '../../src/panel/transport.ts';

describe('OrcaTransport scheduler, dedup & rate-limit recovery', () => {
  it('detects Too many requests / 429 rate-limit errors reliably', () => {
    expect(isRateLimitError(new Error('Too many requests'))).toBe(true);
    expect(isRateLimitError(new Error('HTTP 429 Rate limit exceeded'))).toBe(true);
    expect(isRateLimitError(new Error('ENOENT: missing file'))).toBe(false);
  });

  it('deduplicates concurrent getSnapshot and listWorkspaces calls (single-flight)', async () => {
    let calls = 0;
    const transport = new OrcaTransport(async (method) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { method, calls };
    });

    const [a, b, c] = await Promise.all([
      transport.getSnapshot(),
      transport.getSnapshot(),
      transport.listWorkspaces(),
    ]);

    expect(calls).toBe(2);
    expect(a).toBe(b);
    expect((c as unknown as { method: string }).method).toBe('listWorkspaces');
  });

  it('caps concurrent requests at 4 to prevent flooding the Orca bridge', async () => {
    let active = 0;
    let peak = 0;
    const transport = new OrcaTransport(async (_method, payload) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return { relPath: (payload as { relPath: string }).relPath, children: [] };
    });

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) => transport.expandDir(`dir-${idx}`))
    );

    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  it('backs off on Too many requests and succeeds on automatic retry', async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const transport = new OrcaTransport(async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('Too many requests');
        }
        return { ok: true, workspaceRoot: '/repo' };
      });

      const pending = transport.getSnapshot();
      await vi.advanceTimersByTimeAsync(1_600);
      const result = await pending;
      expect(attempt).toBe(2);
      expect((result as unknown as { ok: boolean }).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

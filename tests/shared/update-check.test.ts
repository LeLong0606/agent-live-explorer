import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchLatestVersion, isNewerSemver } from '../../src/shared/update-check.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('update-check', () => {
  it('compares major.minor.patch semver tuples accurately', () => {
    expect(isNewerSemver('0.12.4', '0.12.3')).toBe(true);
    expect(isNewerSemver('v0.13.0', '0.12.9')).toBe(true);
    expect(isNewerSemver('1.0.0', '0.99.99')).toBe(true);

    expect(isNewerSemver('0.12.3', '0.12.3')).toBe(false);
    expect(isNewerSemver('0.12.2', '0.12.3')).toBe(false);
    expect(isNewerSemver('0.11.9', '0.12.0')).toBe(false);
    expect(isNewerSemver('invalid', '0.12.3')).toBe(false);
  });

  it('returns latest version when npm registry responds 200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ version: '0.12.4' }),
      })
    );
    await expect(fetchLatestVersion('https://registry.npmjs.org/agent-live-explorer/latest')).resolves.toBe(
      '0.12.4'
    );
  });

  it('fails silently (returns null) on HTTP errors or network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }));
    await expect(fetchLatestVersion()).resolves.toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(fetchLatestVersion()).resolves.toBeNull();
  });
});

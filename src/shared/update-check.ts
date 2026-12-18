export const NPM_LATEST_URL = 'https://registry.npmjs.org/agent-live-explorer/latest';
export const UPDATE_INSTALL_CMD = 'npx agent-live-explorer@latest';

/**
 * Parse a `major.minor.patch` tuple from a semver string (ignoring leading `v` and pre-release).
 */
function parseSemverTuple(raw: string): [number, number, number] | null {
  const cleaned = String(raw || '').trim().replace(/^v/i, '').split('-')[0].split('+')[0];
  const parts = cleaned.split('.');
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return [nums[0], nums[1], nums[2]];
}

/**
 * Returns true if `latest` is strictly newer than `current` (major.minor.patch).
 */
export function isNewerSemver(latest: string, current: string): boolean {
  const a = parseSemverTuple(latest);
  const b = parseSemverTuple(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

/**
 * Fetch the latest published version from npm registry with a short timeout.
 * Always fails silently (returns `null`) when offline or on non-2xx responses.
 */
export async function fetchLatestVersion(
  registryUrl = NPM_LATEST_URL,
  timeoutMs = 5000
): Promise<string | null> {
  try {
    const res = await fetch(registryUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: unknown };
    return typeof data?.version === 'string' && data.version.trim()
      ? data.version.trim()
      : null;
  } catch {
    return null;
  }
}

export interface KVNamespace {
  get<T = string>(key: string, type: 'json'): Promise<T | null>;
}

export interface Env {
  ACCESS_KEYS: KVNamespace;
  GH_PAT: string;
  GITHUB_REPO?: string;
}

export interface AccessKeyRecord {
  owner: string;
  createdAt: number;
  expiresAt?: number | null;
  revoked?: boolean;
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ASSET_RE =
  /^(?:SHA256SUMS\.txt|agent-live-explorer-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-(?:windows-x64|macos-arm64|macos-x64|linux-x64)\.zip)$/;

export function validateRequestPath(
  pathname: string
): { version: string; asset: string } | null {
  const match = /^\/v\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (!match) return null;
  const [, version, asset] = match;
  if (!VERSION_RE.test(version) || !ASSET_RE.test(asset)) {
    return null;
  }
  return { version, asset };
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonError(405, 'Method not allowed');
      }

      const url = new URL(request.url);
      const parsed = validateRequestPath(url.pathname);
      if (!parsed) {
        return jsonError(404, 'Not found');
      }

      const auth = request.headers.get('Authorization') || '';
      const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
      const code = bearer?.[1]?.trim();
      if (!code) {
        return jsonError(401, 'Missing access code');
      }

      const record = await env.ACCESS_KEYS.get<AccessKeyRecord>(code, 'json');
      if (!record || record.revoked === true) {
        return jsonError(401, 'Invalid or revoked access code');
      }
      if (typeof record.expiresAt === 'number' && Date.now() > record.expiresAt) {
        return jsonError(401, 'Access code expired');
      }

      const ghPat = (env.GH_PAT || '').trim();
      if (!ghPat) {
        return jsonError(500, 'Server misconfigured: missing GH_PAT');
      }

      const repo = env.GITHUB_REPO || 'LeLong0606/agent-live-explorer';
      const releaseRes = await fetch(
        `https://api.github.com/repos/${repo}/releases/tags/v${parsed.version}`,
        {
          headers: {
            Authorization: `Bearer ${ghPat}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'ale-release-gate',
            'X-GitHub-Api-Version': '2022-11-28',
          },
        }
      );

      if (!releaseRes.ok) {
        return jsonError(releaseRes.status === 404 ? 404 : 502, `Release lookup failed (${releaseRes.status})`);
      }

      const release = (await releaseRes.json()) as {
        assets?: Array<{ id: number; name: string }>;
      };
      const asset = release.assets?.find((a) => a.name === parsed.asset);
      if (!asset) {
        return jsonError(404, 'Asset not found');
      }

      const assetRes = await fetch(
        `https://api.github.com/repos/${repo}/releases/assets/${asset.id}`,
        {
          headers: {
            Authorization: `Bearer ${ghPat}`,
            Accept: 'application/octet-stream',
            'User-Agent': 'ale-release-gate',
            'X-GitHub-Api-Version': '2022-11-28',
          },
        }
      );

      if (!assetRes.ok || !assetRes.body) {
        return jsonError(502, `Failed to stream release asset (${assetRes.status})`);
      }

      const contentType = parsed.asset.endsWith('.zip')
        ? 'application/zip'
        : 'text/plain; charset=utf-8';

      return new Response(request.method === 'HEAD' ? null : assetRes.body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      return jsonError(500, err instanceof Error ? err.message : String(err));
    }
  },
};

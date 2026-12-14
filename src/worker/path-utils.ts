import fs from 'node:fs';
import path from 'node:path';

/**
 * Normalizes a filesystem path to a canonical forward-slash form with
 * an uppercase Windows drive letter (e.g. `D:/Workspaces/sample-app/src/app.ts`).
 * Also strips Windows extended-length prefixes (`\\?\`, `\\?\UNC\`) and converts
 * Git-Bash style drive paths (`/c/Users/...`) to `C:/Users/...`.
 */
export function normalizeWindowsPath(inputPath: string): string {
  let raw = inputPath;
  if (/^\\\\\?\\UNC\\/i.test(raw)) {
    raw = `\\\\${raw.slice(8)}`;
  } else if (/^(?:\\\\\?\\|\/\/\?\/)/.test(raw)) {
    raw = raw.slice(4);
  }
  const gitBash = raw.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
  if (gitBash) {
    raw = `${gitBash[1].toUpperCase()}:/${gitBash[2] ?? ''}`;
  }
  const resolved = path.win32.resolve(raw);
  const slashed = resolved.replace(/\\/g, '/');
  if (/^[a-z]:\//.test(slashed)) {
    return slashed[0].toUpperCase() + slashed.slice(1);
  }
  return slashed;
}

const CANON_CACHE_MAX = 512;
const CANON_CACHE_TTL_MS = 30_000;
const CANON_MAX_WALK_UP = 8;
const canonCache = new Map<string, { value: string; at: number }>();

export function clearCanonicalPathCache(): void {
  canonCache.clear();
}

function resolveCanonical(norm: string): string {
  let cur = norm;
  const tail: string[] = [];
  for (let i = 0; i <= CANON_MAX_WALK_UP; i += 1) {
    try {
      const real = fs.realpathSync.native(cur);
      const joined = tail.length > 0 ? path.win32.join(real, ...tail.slice().reverse()) : real;
      return normalizeWindowsPath(joined);
    } catch {
      // Not resolvable (missing file/drive): retry with the parent directory
    }
    const parent = path.posix.dirname(cur);
    if (parent === cur) break;
    tail.push(path.posix.basename(cur));
    cur = parent;
  }
  return norm;
}

/**
 * Normalizes and resolves junctions/symlinks/8.3 short names to the real location (Windows only).
 * Non-existent targets (new/deleted files) resolve through their nearest existing ancestor.
 * Results are cached (bounded, short TTL) so hot polling loops do not hit the filesystem repeatedly.
 * Never throws; falls back to the lexically normalized path.
 */
export function canonicalizePath(inputPath: string): string {
  const norm = normalizeWindowsPath(inputPath);
  if (process.platform !== 'win32') return norm;
  const key = norm.toLowerCase();
  const now = Date.now();
  const hit = canonCache.get(key);
  if (hit && now - hit.at < CANON_CACHE_TTL_MS) return hit.value;
  const value = resolveCanonical(norm);
  if (canonCache.size >= CANON_CACHE_MAX) {
    const oldest = canonCache.keys().next().value;
    if (oldest !== undefined) canonCache.delete(oldest);
  }
  canonCache.set(key, { value, at: now });
  return value;
}
/**
 * Checks whether `targetPath` is strictly inside `workspaceRoot`.
 * Blocks `..` traversal, sibling prefix collisions (e.g. `F:/repo-other`), and cross-drive paths.
 */
export function isInsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
  if (!targetPath || !workspaceRoot) return false;
  const normTarget = canonicalizePath(targetPath);
  const normRoot = canonicalizePath(workspaceRoot);

  const isWinPath = /^[A-Za-z]:\//.test(normRoot);
  const cmpTarget = process.platform === 'win32' || isWinPath ? normTarget.toLowerCase() : normTarget;
  const cmpRoot = process.platform === 'win32' || isWinPath ? normRoot.toLowerCase() : normRoot;

  if (cmpTarget === cmpRoot) return false;
  const prefix = cmpRoot.endsWith('/') ? cmpRoot : `${cmpRoot}/`;
  return cmpTarget.startsWith(prefix);
}

/**
 * Returns the workspace-relative POSIX path, or `null` if outside `workspaceRoot`.
 */
export function toWorkspaceRelative(targetPath: string, workspaceRoot: string): string | null {
  if (!isInsideWorkspace(targetPath, workspaceRoot)) return null;
  const normTarget = canonicalizePath(targetPath);
  const normRoot = canonicalizePath(workspaceRoot);
  const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  return normTarget.slice(prefix.length);
}

/**
 * Converts a simple glob pattern (`*`, `**`, `?`) into a case-insensitive RegExp.
 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += '$';
  return new RegExp(regex, 'i');
}

/**
 * Matches a workspace-relative path against a glob pattern.
 * Patterns without `/` match either the full relative path or the basename.
 */
export function matchGlobPattern(relPath: string, pattern: string): boolean {
  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const cleanPat = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const re = globToRegExp(cleanPat);
  if (re.test(cleanRel)) return true;
  if (!cleanPat.includes('/')) {
    const base = path.posix.basename(cleanRel);
    return re.test(base);
  }
  return false;
}

export function isGuardedPath(relPath: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchGlobPattern(relPath, pattern));
}

const SECRET_PATTERNS = ['.env', '.env.*', '*.pem', '*.key', 'id_rsa*'];

export function isSecretPath(relPath: string): boolean {
  return SECRET_PATTERNS.some((pattern) => matchGlobPattern(relPath, pattern));
}

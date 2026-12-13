import path from 'node:path';

/**
 * Normalizes a filesystem path to a canonical forward-slash form with
 * an uppercase Windows drive letter (e.g. `D:/Workspaces/sample-app/src/app.ts`).
 */
export function normalizeWindowsPath(inputPath: string): string {
  const resolved = path.win32.resolve(inputPath);
  const slashed = resolved.replace(/\\/g, '/');
  if (/^[a-z]:\//.test(slashed)) {
    return slashed[0].toUpperCase() + slashed.slice(1);
  }
  return slashed;
}

/**
 * Checks whether `targetPath` is strictly inside `workspaceRoot`.
 * Blocks `..` traversal, sibling prefix collisions (e.g. `F:/repo-other`), and cross-drive paths.
 */
export function isInsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
  if (!targetPath || !workspaceRoot) return false;
  const normTarget = normalizeWindowsPath(targetPath);
  const normRoot = normalizeWindowsPath(workspaceRoot);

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
  const normTarget = normalizeWindowsPath(targetPath);
  const normRoot = normalizeWindowsPath(workspaceRoot);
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

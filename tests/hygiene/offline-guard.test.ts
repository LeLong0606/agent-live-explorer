import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function collectFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe('Offline & Lightweight Plugin Guard', () => {
  const srcFiles = collectFiles(path.join(REPO_ROOT, 'src')).filter((f) =>
    /\.(ts|tsx|js|mjs|css)$/.test(f)
  );
  const rustFiles = collectFiles(path.join(REPO_ROOT, 'crates', 'ale-core', 'src')).filter((f) =>
    f.endsWith('.rs')
  );

  it('has zero runtime network fetch() calls in src/', () => {
    const offenders: string[] = [];
    for (const file of srcFiles) {
      const text = fs.readFileSync(file, 'utf8');
      if (/\bfetch\s*\(/.test(text)) {
        offenders.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('has zero remote HTTP/HTTPS endpoints in src/ or crates/ale-core/src/ runtime code', () => {
    const offenders: string[] = [];
    const stripRustTests = (src: string) => {
      const idx = src.indexOf('#[cfg(test)]');
      return idx === -1 ? src : src.slice(0, idx);
    };
    for (const file of [...srcFiles, ...rustFiles]) {
      let text = fs.readFileSync(file, 'utf8');
      if (file.endsWith('.rs')) text = stripRustTests(text);
      const matches = text.match(/https?:\/\/[^\s'"`)\]]+/gi) ?? [];
      const nonLoopback = matches.filter(
        (u) => !/^https?:\/\/(127\.0\.0\.1|localhost|www\.w3\.org)\b/i.test(u)
      );
      if (nonLoopback.length > 0) {
        offenders.push(`${path.relative(REPO_ROOT, file)}: ${nonLoopback.join(', ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('has zero dead chokidar or diff package dependencies or imports', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.chokidar).toBeUndefined();
    expect(pkg.dependencies?.diff).toBeUndefined();
    expect(pkg.devDependencies?.['@types/diff']).toBeUndefined();

    const importOffenders: string[] = [];
    for (const file of srcFiles) {
      const text = fs.readFileSync(file, 'utf8');
      if (/from\s+['"](?:chokidar|diff)['"]/.test(text)) {
        importOffenders.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(importOffenders).toEqual([]);
  });
});

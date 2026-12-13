import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VIETNAMESE_DIACRITIC_RE =
  /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđĐ]/;
const PERSONAL_LEAK_RE =
  /Users[\\/]LONG|Agent17|EroVNS|Mod_antigravity|F:[\\/]Agent Live Explorer/i;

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

describe('International OSS Hygiene Gate', () => {
  const checkedFiles = [
    ...collectFiles(path.join(REPO_ROOT, 'src')),
    ...collectFiles(path.join(REPO_ROOT, 'scripts')),
    ...collectFiles(path.join(REPO_ROOT, 'tests')).filter(
      (f) => !f.endsWith('oss-hygiene.test.ts')
    ),
    path.join(REPO_ROOT, 'install.sh'),
    path.join(REPO_ROOT, 'install.bat'),
    path.join(REPO_ROOT, 'orca-plugin.json'),
    path.join(REPO_ROOT, 'package.json'),
    path.join(REPO_ROOT, 'README.md'),
    path.join(REPO_ROOT, 'SECURITY.md'),
    path.join(REPO_ROOT, 'CHANGELOG.md'),
    path.join(REPO_ROOT, 'CONTRIBUTING.md'),
  ].filter((f) => fs.existsSync(f));

  it('contains zero Vietnamese strings in source, installers, manifests, or tests', () => {
    const offenders: string[] = [];
    for (const file of checkedFiles) {
      const text = fs.readFileSync(file, 'utf8');
      if (VIETNAMESE_DIACRITIC_RE.test(text)) {
        offenders.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero personal machine paths or private identifiers', () => {
    const offenders: string[] = [];
    for (const file of checkedFiles) {
      const text = fs.readFileSync(file, 'utf8');
      if (PERSONAL_LEAK_RE.test(text)) {
        offenders.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

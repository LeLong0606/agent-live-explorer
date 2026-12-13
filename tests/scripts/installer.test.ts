import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PS1_PATH = path.join(REPO_ROOT, 'scripts', 'install.ps1');
const BAT_PATH = path.join(REPO_ROOT, 'install.bat');
const SH_PATH = path.join(REPO_ROOT, 'install.sh');
const GITATTR_PATH = path.join(REPO_ROOT, '.gitattributes');
const IS_WINDOWS = process.platform === 'win32';

describe('One-Click Orca IDE Auto-Installer', () => {
  it('install.bat wraps scripts\\install.ps1 with ExecutionPolicy Bypass and non-interactive skip-pause', () => {
    const content = fs.readFileSync(BAT_PATH, 'utf8');
    expect(content).toContain('-NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\\install.ps1"');
    expect(content).toContain('--check-only');
    expect(content).toContain('--no-pause');
    expect(content).toContain('--help');
  });

  it('install.sh uses POSIX bash shebang, strict LF-only line endings, and interactive consent gate', () => {
    const raw = fs.readFileSync(SH_PATH);
    expect(raw.includes(0x0d)).toBe(false);

    const text = raw.toString('utf8');
    expect(text.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(text).toContain('local.agent-live-explorer');
    expect(text).toContain('local.antigravity-live-explorer');
    expect(text).toContain('STAGE_DIR=');
    expect(text).toContain('trap cleanup_stage EXIT');
    expect(text).toContain('--dev');
    expect(text).toContain('--uninstall');
    expect(text).toContain('--check-only');
    expect(text).toContain('--orca-path');
    expect(text).toContain('--approve');
    expect(text).toContain('read -r -p');
  });

  it('.gitattributes locks LF for shell scripts and CRLF for Windows batch files', () => {
    const text = fs.readFileSync(GITATTR_PATH, 'utf8');
    expect(text).toMatch(/\*\.sh\s+text\s+eol=lf/);
    expect(text).toMatch(/\*\.bat\s+text\s+eol=crlf/);
  });

  it.skipIf(!IS_WINDOWS)('scripts/install.ps1 parses with zero PowerShell 5.1 AST syntax errors', () => {
    const psCmd =
      `$errors = $null; ` +
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${PS1_PATH.replace(/'/g, "''")}', [ref]$null, [ref]$errors); ` +
      `if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }; ` +
      `Write-Output 'AST_OK'`;

    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      { encoding: 'utf8' },
    );
    expect(out).toContain('AST_OK');
  }, 15_000);

  it.skipIf(!IS_WINDOWS)('scripts/install.ps1 prints usage cleanly for both -Help and --help', () => {
    for (const flag of ['-Help', '--help']) {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1_PATH, flag],
        { encoding: 'utf8' },
      );
      expect(out).toContain('--dev');
      expect(out).toContain('--uninstall');
      expect(out).toContain('--check-only');
      expect(out).toContain('--orca-path');
    }
  }, 15_000);

  it.skipIf(!IS_WINDOWS)('scripts/install.ps1 --check-only resolves custom --orca-path with spaces and cleans legacy key', () => {
    const psContent = fs.readFileSync(PS1_PATH, 'utf8');
    expect(psContent).toContain('local.agent-live-explorer');
    expect(psContent).toContain('local.antigravity-live-explorer');
    expect(psContent).toContain('agent-live-explorer-stage-');

    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca installer test '));
    try {
      const fakeBinDir = path.join(fakeRoot, 'resources', 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const fakeOrcaExe = path.join(fakeBinDir, 'orca.exe');
      fs.writeFileSync(fakeOrcaExe, '');

      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          PS1_PATH,
          '--check-only',
          '--no-pause',
          '--orca-path',
          fakeRoot,
        ],
        { encoding: 'utf8' },
      );

      expect(out).toContain(fakeOrcaExe);
      expect(out).toContain('Check-only completed.');
    } finally {
      fs.rmSync(fakeRoot, { recursive: true, force: true });
    }
  }, 15_000);
});

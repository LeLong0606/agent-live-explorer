import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLabGridWtArgs,
  buildPersistentPaneScript,
  buildTrueColorHighlighterSnippet,
  NativePopupManager,
  type LabSlotLaunch,
  type LaunchLabFn,
} from '../../src/worker/native-popup-manager.ts';

const testTempRoots: string[] = [];

function makeTestTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-test-labroot-'));
  testTempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (testTempRoots.length > 0) {
    const dir = testTempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeLabLauncher() {
  const launches: LabSlotLaunch[][] = [];
  const launchLabFn: LaunchLabFn = (slots, onDone) => {
    launches.push(slots);
    onDone(true);
  };
  return { launchLabFn, launches };
}

describe('NativePopupManager (Persistent 2x2 Lab Grid)', () => {
  it('builds a single compound Windows Terminal 2x2 split-pane command under Windows arg limit', () => {
    const slots: LabSlotLaunch[] = [0, 1, 2, 3].map((slot) => ({
      slot,
      title: `Bay ${slot + 1}`,
      scriptPath: `C:\\Temp\\ag-live-lab\\pane-${slot}.ps1`,
    }));
    const args = buildLabGridWtArgs(slots);

    expect(args.slice(0, 2)).toEqual(['-w', 'new']);
    expect(args).toContain('new-tab');
    expect(args).toContain('-V');
    expect(args).toContain('-H');
    expect(args).toContain('move-focus');
    expect(args).toContain('left');
    expect(args).toContain('-File');
    expect(args.filter((a) => a === 'new-tab')).toHaveLength(1);
    expect(args.filter((a) => a === 'split-pane')).toHaveLength(3);
    expect(args.join(' ').length).toBeLessThan(2000);

    const namedArgs = buildLabGridWtArgs(slots, 'ag-lab-123-1');
    expect(namedArgs.slice(0, 2)).toEqual(['-w', 'ag-lab-123-1']);
  });

  it('launches 2x2 lab grid only once and enqueues frames round-robin into slot-*.jsonl', () => {
    const { launchLabFn, launches } = makeFakeLabLauncher();
    const tempRoot = makeTestTempRoot();
    const mgr = new NativePopupManager({ enabled: true, maxWindows: 4, tempRoot, launchLabFn });

    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(true);

    // Only 1 terminal launch for all 5 events!
    expect(launches).toHaveLength(1);
    expect(launches[0]).toHaveLength(4);

    const sessionDir = mgr.getSessionDir()!;
    expect(fs.existsSync(path.join(sessionDir, 'pane-0.ps1'))).toBe(true);
    expect(fs.existsSync(path.join(sessionDir, 'pane-3.ps1'))).toBe(true);
    expect(fs.readFileSync(path.join(sessionDir, 'slot-0.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(fs.readFileSync(path.join(sessionDir, 'slot-1.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(fs.readFileSync(path.join(sessionDir, 'slot-2.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(fs.readFileSync(path.join(sessionDir, 'slot-3.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);

    mgr.killAll();
    expect(fs.existsSync(path.join(sessionDir, 'exit.signal'))).toBe(true);
  });

  it('auto-closes lab grid cleanly via exit.signal after idle holdSeconds and resets on new frame', () => {
    vi.useFakeTimers();
    try {
      const { launchLabFn } = makeFakeLabLauncher();
      const tempRoot = makeTestTempRoot();
      const mgr = new NativePopupManager({
        enabled: true,
        maxWindows: 4,
        holdSeconds: 5,
        tempRoot,
        launchLabFn,
      });

      expect(mgr.spawnTestPopup()).toBe(true);
      const sessionDir = mgr.getSessionDir()!;
      expect(mgr.getActiveCount()).toBe(4);

      // Advance 3s, then enqueue another frame -> should reset 5s idle timer
      vi.advanceTimersByTime(3000);
      expect(fs.existsSync(path.join(sessionDir, 'exit.signal'))).toBe(false);
      expect(mgr.spawnTestPopup()).toBe(true);

      vi.advanceTimersByTime(3000);
      expect(fs.existsSync(path.join(sessionDir, 'exit.signal'))).toBe(false);

      // Finish remaining 2s -> idle close triggers
      vi.advanceTimersByTime(2100);
      expect(fs.existsSync(path.join(sessionDir, 'exit.signal'))).toBe(true);
      expect(mgr.getActiveCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('spawns nothing when disabled', () => {
    const { launchLabFn, launches } = makeFakeLabLauncher();
    const mgr = new NativePopupManager({ enabled: false, launchLabFn });
    expect(mgr.spawnTestPopup()).toBe(false);
    expect(launches).toHaveLength(0);
  });

  it('never writes secret .env content into slot JSONL files', () => {
    const { launchLabFn } = makeFakeLabLauncher();
    const tempRoot = makeTestTempRoot();
    const mgr = new NativePopupManager({ enabled: true, tempRoot, launchLabFn });

    mgr.spawnCodePopup({
      relPath: '.env.local',
      lines: ['SECRET_API_KEY=super_secret_12345'],
      isGuarded: true,
      isSecret: true,
    });

    const sessionDir = mgr.getSessionDir()!;
    const rawSlot0 = fs.readFileSync(path.join(sessionDir, 'slot-0.jsonl'), 'utf8');
    expect(rawSlot0).not.toContain('super_secret_12345');
    expect(rawSlot0).toContain('[REDACTED]');
    mgr.killAll();
  });

  it('produces valid PowerShell AST and does not duplicate keywords like import/from', () => {
    const script = buildPersistentPaneScript({
      slot: 0,
      maxSlots: 4,
      queueFilePath: path.join(os.tmpdir(), 'slot-0.jsonl'),
      pidFilePath: path.join(os.tmpdir(), 'pane-0.pid'),
      exitSignalPath: path.join(os.tmpdir(), 'exit.signal'),
    });

    expect(script).toContain('exit 0');
    expect(script).toContain('(?:const|let|');

    const tmpScript = path.join(os.tmpdir(), `ag-ast-lab-${Date.now()}.ps1`);
    const tmpEval = path.join(os.tmpdir(), `ag-kw-eval-${Date.now()}.ps1`);
    fs.writeFileSync(tmpScript, script, 'utf8');

    const evalScript = [
      buildTrueColorHighlighterSnippet(),
      `$captured = Write-TrueColorCode "import { execFile } from 'node:child_process';" "" *>&1 | Out-String`,
      `# Strip ANSI escapes`,
      `$plain = [regex]::Replace($captured, "\\x1b\\[[0-9;]*m", "").Trim()`,
      `Write-Output $plain`,
    ].join('\n');
    fs.writeFileSync(tmpEval, evalScript, 'utf8');

    try {
      const astCmd = `$errs = $null; [System.Management.Automation.Language.Parser]::ParseFile('${tmpScript.replace(/'/g, "''")}', [ref]$null, [ref]$errs) | Out-Null; if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }`;
      execFileSync('powershell.exe', ['-NoProfile', '-Command', astCmd], { stdio: 'pipe' });

      const rendered = execFileSync('powershell.exe', ['-NoProfile', '-File', tmpEval], {
        encoding: 'utf8',
      });
      expect(rendered.trim()).toBe("import { execFile } from 'node:child_process';");
      expect(rendered).not.toContain('importimport');
      expect(rendered).not.toContain('fromfrom');
    } finally {
      fs.unlinkSync(tmpScript);
      fs.unlinkSync(tmpEval);
    }
  });
});

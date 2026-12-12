import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildPowerShellPopupScript,
  buildWtArgs,
  NativePopupManager,
  type LaunchPopupFn,
} from '../../src/worker/native-popup-manager.ts';

function makeFakeLauncher() {
  const calls: Array<{ slot: number; title: string; encodedCommand: string }> = [];

  const launchFn: LaunchPopupFn = (slot, title, encodedCommand, onDone) => {
    calls.push({ slot, title, encodedCommand });
    onDone(true);
  };

  return { launchFn, calls };
}

describe('NativePopupManager', () => {
  it('builds Windows Terminal 2x2 split-pane args for slots 0..3', () => {
    expect(buildWtArgs(0, 'T1', 'B64')).toContain('new-tab');
    expect(buildWtArgs(1, 'T2', 'B64')).toContain('-V');
    expect(buildWtArgs(2, 'T3', 'B64')).toContain('-H');
    const s3 = buildWtArgs(3, 'T4', 'B64');
    expect(s3).toContain('move-focus');
    expect(s3).toContain('left');
    expect(s3).toContain('-H');
  });

  it('enforces hard cap of 4 concurrent panes and assigns unique slots 0..3', () => {
    const { launchFn, calls } = makeFakeLauncher();
    const mgr = new NativePopupManager({ enabled: true, maxWindows: 4, launchFn });

    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(true);
    expect(mgr.spawnTestPopup()).toBe(false);
    expect(calls.map((c) => c.slot)).toEqual([0, 1, 2, 3]);
    expect(mgr.getActiveCount()).toBe(4);
    mgr.killAll();
  });

  it('spawns nothing when disabled', () => {
    const { launchFn, calls } = makeFakeLauncher();
    const mgr = new NativePopupManager({ enabled: false, launchFn });
    expect(mgr.spawnTestPopup()).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('never embeds secret .env content in the encoded PowerShell script', () => {
    const { launchFn, calls } = makeFakeLauncher();
    const mgr = new NativePopupManager({ enabled: true, launchFn });

    mgr.spawnCodePopup({
      relPath: '.env.local',
      lines: ['SECRET_API_KEY=super_secret_12345'],
      isGuarded: true,
      isSecret: true,
    });

    const decoded = Buffer.from(calls[0].encodedCommand, 'base64').toString('utf16le');
    expect(decoded).not.toContain('super_secret_12345');
    expect(decoded).toContain('[REDACTED]');
    mgr.killAll();
  });

  it('uses 24-bit ANSI TrueColor without slow Add-Type/MoveWindow', () => {
    const script = buildPowerShellPopupScript({
      title: "test'title",
      color: 'Green',
      lines: ["+ const msg = 'hello'; // comment"],
      slot: 2,
      maxSlots: 4,
    });
    expect(script).toContain("''hello''");
    expect(script).toContain("test''title");
    expect(script).toContain('38;2;');
    expect(script).toContain('[Pane 3/4]');
    expect(script).not.toContain('Add-Type');
    expect(script).not.toContain('MoveWindow');
  });

  it('kills pane PIDs from pid files on killAll()', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { launchFn } = makeFakeLauncher();
    const mgr = new NativePopupManager({ enabled: true, launchFn });

    mgr.spawnTestPopup();
    mgr.spawnTestPopup();
    fs.writeFileSync(path.join(os.tmpdir(), 'ag-live-pane-0.pid'), '11111', 'utf8');
    fs.writeFileSync(path.join(os.tmpdir(), 'ag-live-pane-1.pid'), '22222', 'utf8');

    const killed = mgr.killAll();
    expect(killed).toBe(2);
    expect(killSpy).toHaveBeenCalledWith(11111);
    expect(killSpy).toHaveBeenCalledWith(22222);
    expect(mgr.getActiveCount()).toBe(0);
    killSpy.mockRestore();
  });

  it('produces 100% valid PowerShell syntax verified by PowerShell AST Parser', () => {
    const script = buildPowerShellPopupScript({
      title: '[CODE] demo/pane-1.ts',
      subtitle: 'Main Agent · gemini-4-neon-medium',
      color: 'Green',
      lines: [
        `+ const msg = "hello 'world'"; // comment`,
        `- const old = 'foo';`,
      ],
      slot: 0,
      maxSlots: 4,
    });

    if (process.platform === 'win32') {
      const tmp = path.join(os.tmpdir(), `ag-ast-check-${Date.now()}.ps1`);
      fs.writeFileSync(tmp, script, 'utf8');
      try {
        const out = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${tmp.replace(/'/g, "''")}', [ref]$null, [ref]$errs); Write-Output $errs.Count`,
          ],
          { encoding: 'utf8' }
        ).trim();
        expect(out).toBe('0');
      } finally {
        fs.unlinkSync(tmp);
      }
    }
  });
});

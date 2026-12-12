import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type PopupColor = 'Green' | 'Yellow' | 'Cyan' | 'Red';

export type LaunchPopupFn = (
  slot: number,
  title: string,
  encodedCommand: string,
  onDone: (ok: boolean) => void
) => void;

export type NativePopupManagerOptions = {
  enabled?: boolean;
  maxWindows?: number;
  holdSeconds?: number;
  launchFn?: LaunchPopupFn;
  onError?: (msg: string) => void;
};

function escapePsSingleQuotes(value: string): string {
  return value.replace(/'/g, "''");
}

export function buildWtArgs(slot: number, title: string, encodedCommand: string): string[] {
  const paneTarget = [
    '--title',
    title,
    '--suppressApplicationTitle',
    'powershell.exe',
    '-NoProfile',
    '-EncodedCommand',
    encodedCommand,
  ];

  if (slot === 0) {
    return ['-w', 'antigravity-live', '--size', '140,38', 'new-tab', ...paneTarget];
  }
  if (slot === 1) {
    return ['-w', 'antigravity-live', 'split-pane', '-V', ...paneTarget];
  }
  if (slot === 2) {
    return ['-w', 'antigravity-live', 'split-pane', '-H', ...paneTarget];
  }
  return [
    '-w',
    'antigravity-live',
    'move-focus',
    'left',
    ';',
    'split-pane',
    '-H',
    ...paneTarget,
  ];
}

export function buildPowerShellPopupScript(params: {
  title: string;
  subtitle?: string;
  color: PopupColor;
  lines: string[];
  slot?: number;
  maxSlots?: number;
  holdSeconds?: number;
  pidFilePath?: string;
}): string {
  const safeTitle = escapePsSingleQuotes(params.title.slice(0, 100));
  const safeSubtitle = escapePsSingleQuotes((params.subtitle ?? 'Antigravity Live').slice(0, 90));
  const hold = Math.max(1, Math.min(20, params.holdSeconds ?? 8));
  const slot = Math.max(0, Math.min(7, params.slot ?? 0));
  const maxSlots = Math.max(1, Math.min(8, params.maxSlots ?? 4));

  const safeLines = params.lines
    .slice(0, 40)
    .map((line) => `'${escapePsSingleQuotes(line.replace(/[\r\n]+/g, ' ').slice(0, 200))}'`);

  if (safeLines.length === 0) {
    safeLines.push("'...done'");
  }

  const pidWriteLine = params.pidFilePath
    ? `try { [System.IO.File]::WriteAllText('${escapePsSingleQuotes(params.pidFilePath)}', "$PID") } catch {}`
    : '';
  const pidCleanupLine = params.pidFilePath
    ? `try { Remove-Item -LiteralPath '${escapePsSingleQuotes(params.pidFilePath)}' -Force -ErrorAction SilentlyContinue } catch {}`
    : '';

  return [
    pidWriteLine,
    `$E = [char]27`,
    `$Q = [char]34`,
    `$SQ = [char]39`,
    `$RST = "$E[0m"`,
    `$C_CYAN = "$E[38;2;56;189;248m"`,
    `$C_YELLOW = "$E[38;2;250;204;21m"`,
    `$C_PURPLE = "$E[38;2;192;132;252m"`,
    `$C_STR = "$E[38;2;253;224;71m"`,
    `$C_GREEN = "$E[38;2;74;222;128m"`,
    `$C_RED = "$E[38;2;248;113;113m"`,
    `$C_GRAY = "$E[38;2;113;113;122m"`,
    `$C_TEXT = "$E[38;2;226;232;240m"`,
    `$BG_ADD = "$E[48;2;20;48;32m"`,
    `$BG_DEL = "$E[48;2;58;24;28m"`,
    `Clear-Host`,
    `$border = '============================================================'`,
    `Write-Host "$C_CYAN$border$RST"`,
    `Write-Host "$C_YELLOW  ${safeTitle}$C_GRAY  [Pane ${slot + 1}/${maxSlots}]$RST"`,
    `Write-Host "$C_PURPLE  ${safeSubtitle}$RST"`,
    `Write-Host "$C_CYAN$border$RST"`,
    `Write-Host ""`,
    `$kw = '\\b(const|let|var|function|async|await|return|import|export|from|if|else|for|while|class|def|try|catch|type|interface|new|true|false|null)\\b'`,
    `$tokenPattern = "(\\/\\/.*$|#.*$|$SQ[^$SQ]*$SQ|$Q[^$Q]*$Q|$kw|\\b\\d+(?:\\.\\d+)?\\b)"`,
    `function Write-TrueColorCode([string]$codeText, [string]$bgPrefix) {`,
    `  $parts = [regex]::Split($codeText, $tokenPattern)`,
    `  $out = $bgPrefix`,
    `  foreach ($p in $parts) {`,
    `    if (-not $p) { continue }`,
    `    if ($p -match '^(\\/\\/|#)') { $out += "$C_GRAY$p" }`,
    `    elseif ($p.StartsWith([string]$SQ) -or $p.StartsWith([string]$Q)) { $out += "$C_STR$p" }`,
    `    elseif ($p -match "^$kw$") { $out += "$C_PURPLE$p" }`,
    `    elseif ($p -match '^\\d+(\\.\\d+)?$') { $out += "$C_CYAN$p" }`,
    `    else { $out += "$C_TEXT$p" }`,
    `  }`,
    `  Write-Host "$out$RST"`,
    `}`,
    `$lines = @(\n  ${safeLines.join(',\n  ')}\n)`,
    `foreach ($l in $lines) {`,
    `  $t = Get-Date -Format 'HH:mm:ss.fff'`,
    `  if ($l.StartsWith('- ')) {`,
    `    Write-Host "$C_GRAY[$t] $BG_DEL$C_RED$l$RST"`,
    `  } elseif ($l.StartsWith('[SECURITY]') -or $l.StartsWith('[REDACTED]')) {`,
    `    Write-Host "$C_GRAY[$t] $BG_DEL$C_RED$l$RST"`,
    `  } elseif ($l.StartsWith('[AGENT:') -or $l.StartsWith('[SUBAGENT]')) {`,
    `    Write-Host "$C_GRAY[$t] $C_CYAN$l$RST"`,
    `  } elseif ($l.StartsWith('[DONE]') -or $l.StartsWith('[TEST]')) {`,
    `    Write-Host "$C_GRAY[$t] $C_GREEN$l$RST"`,
    `  } elseif ($l.StartsWith('+ ')) {`,
    `    Write-Host "$C_GRAY[$t] $BG_ADD$C_GREEN+ $RST" -NoNewline`,
    `    Write-TrueColorCode $l.Substring(2) $BG_ADD`,
    `  } else {`,
    `    Write-Host "$C_GRAY[$t] $RST" -NoNewline`,
    `    Write-TrueColorCode $l ""`,
    `  }`,
    `  Start-Sleep -Milliseconds 65`,
    `}`,
    `Write-Host ""`,
    `Write-Host "$C_GREEN[####################] 100% DONE$RST"`,
    `Write-Host "$C_GRAY[ANTIGRAVITY] Auto-closing in ${hold}s...$RST"`,
    `Start-Sleep -Seconds ${hold}`,
    pidCleanupLine,
  ]
    .filter((s) => s.length > 0)
    .join('\n');
}

export function encodePowerShellUtf16(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function defaultLaunchPopup(
  slot: number,
  title: string,
  encodedCommand: string,
  onDone: (ok: boolean) => void
): void {
  const wtArgs = buildWtArgs(slot, title, encodedCommand);
  execFile('wt.exe', wtArgs, { windowsHide: true }, (err) => {
    if (!err) {
      onDone(true);
      return;
    }
    // Fallback if wt.exe is missing on older Windows
    const launcherCmd = `Start-Process powershell.exe -ArgumentList '-NoProfile','-EncodedCommand','${encodedCommand}' -WindowStyle Normal`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', launcherCmd],
      { windowsHide: true },
      (fbErr) => {
        onDone(!fbErr);
      }
    );
  });
}

export class NativePopupManager {
  private enabled: boolean;
  private maxWindows: number;
  private readonly holdSeconds: number;
  private readonly launchFn: LaunchPopupFn;
  private readonly onError?: (msg: string) => void;
  private readonly slots = new Map<
    number,
    { title: string; pidFilePath: string; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(options: NativePopupManagerOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.maxWindows = Math.max(1, Math.min(8, options.maxWindows ?? 4));
    this.holdSeconds = options.holdSeconds ?? 8;
    this.launchFn = options.launchFn ?? defaultLaunchPopup;
    this.onError = options.onError;
  }

  updateConfig(enabled: boolean, maxWindows?: number): void {
    this.enabled = enabled;
    if (typeof maxWindows === 'number' && Number.isFinite(maxWindows)) {
      this.maxWindows = Math.max(1, Math.min(8, maxWindows));
    }
  }

  getActiveCount(): number {
    return this.slots.size;
  }

  private allocateSlot(): number | null {
    for (let s = 0; s < this.maxWindows; s += 1) {
      if (!this.slots.has(s)) {
        return s;
      }
    }
    return null;
  }

  spawnCodePopup(params: {
    relPath: string;
    agentRole?: string;
    agentModel?: string;
    lines: string[];
    isGuarded: boolean;
    isSecret: boolean;
  }): boolean {
    const role = params.agentRole ?? 'Main Agent';
    const modelTag = params.agentModel ? ` · ${params.agentModel}` : '';
    const safeLines = params.isSecret
      ? [
          `[SECURITY] Guarded secret file: ${params.relPath}`,
          `[REDACTED] Content hidden for safety`,
        ]
      : [
          `[AGENT:${role}${modelTag}] Modifying ${params.relPath}`,
          ...params.lines.slice(0, 38),
          `[DONE] ${params.relPath} updated.`,
        ];

    const color: PopupColor = params.isSecret || params.isGuarded ? 'Red' : 'Green';
    return this.spawnScriptWindow(
      `[CODE] ${params.relPath}`,
      `${role}${modelTag}`,
      color,
      safeLines
    );
  }

  spawnTestPopup(): boolean {
    const nextIdx = this.slots.size + 1;
    return this.spawnScriptWindow(
      `[CODE] demo/pane-${nextIdx}.ts`,
      'Main Agent · gemini-4-neon-medium',
      'Green',
      [
        `[AGENT:Main Agent · gemini-4-neon-medium] Modifying demo/pane-${nextIdx}.ts`,
        `- const layout = 'overlap'; // old floating windows`,
        `+ const layout = 'fancy-2x2'; // Windows Terminal auto-grid`,
        `+ export async function streamPane(slot = ${nextIdx}) {`,
        `+   const msg = "TrueColor 24-bit ANSI syntax stream";`,
        `+   return { slot, layout, msg };`,
        `+ }`,
        `[DONE] demo/pane-${nextIdx}.ts updated.`,
      ]
    );
  }

  private spawnScriptWindow(
    title: string,
    subtitle: string,
    color: PopupColor,
    lines: string[]
  ): boolean {
    if (!this.enabled) return false;
    const slot = this.allocateSlot();
    if (slot === null) return false;

    const pidFilePath = path.join(os.tmpdir(), `ag-live-pane-${slot}.pid`);
    const script = buildPowerShellPopupScript({
      title,
      subtitle,
      color,
      lines,
      slot,
      maxSlots: this.maxWindows,
      holdSeconds: this.holdSeconds,
      pidFilePath,
    });
    const encoded = encodePowerShellUtf16(script);
    const expectedLifeMs = this.holdSeconds * 1000 + lines.length * 75 + 2500;

    const timer = setTimeout(() => {
      this.slots.delete(slot);
    }, expectedLifeMs);

    this.slots.set(slot, { title, pidFilePath, timer });

    try {
      this.launchFn(slot, title, encoded, (ok) => {
        if (!ok) {
          clearTimeout(timer);
          this.slots.delete(slot);
          this.onError?.(`Failed to launch Windows Terminal pane for slot ${slot}`);
        }
      });
      return true;
    } catch (err) {
      clearTimeout(timer);
      this.slots.delete(slot);
      this.onError?.(`spawnScriptWindow threw: ${String(err)}`);
      return false;
    }
  }

  killAll(): number {
    let killed = 0;
    for (const [slot, entry] of Array.from(this.slots.entries())) {
      clearTimeout(entry.timer);
      this.slots.delete(slot);
      try {
        const rawPid = fs.readFileSync(entry.pidFilePath, 'utf8').trim();
        const pid = Number.parseInt(rawPid, 10);
        if (Number.isFinite(pid) && pid > 0) {
          process.kill(pid);
          killed += 1;
        }
      } catch {
        // Pane may have already exited
      }
      try {
        fs.unlinkSync(entry.pidFilePath);
      } catch {
        // Ignore cleanup errors
      }
    }
    return killed;
  }
}

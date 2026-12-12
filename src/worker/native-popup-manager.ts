import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type PopupColor = 'Green' | 'Yellow' | 'Cyan' | 'Red';

export type LabSlotLaunch = {
  slot: number;
  title: string;
  encodedCommand: string;
};

export type LaunchLabFn = (slots: LabSlotLaunch[], onDone: (ok: boolean) => void) => void;

export type NativePopupManagerOptions = {
  enabled?: boolean;
  maxWindows?: number;
  holdSeconds?: number;
  launchLabFn?: LaunchLabFn;
  onError?: (msg: string) => void;
};

type LabFramePayload = {
  title: string;
  subtitle: string;
  color: PopupColor;
  lines: string[];
};

function escapePsSingleQuotes(value: string): string {
  return value.replace(/'/g, "''");
}

export function encodePowerShellUtf16(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function buildLabGridWtArgs(slots: LabSlotLaunch[]): string[] {
  const args: string[] = ['-w', 'antigravity-live'];

  slots.forEach((item, idx) => {
    const paneTarget = [
      '--title',
      item.title,
      '--suppressApplicationTitle',
      'powershell.exe',
      '-NoProfile',
      '-EncodedCommand',
      item.encodedCommand,
    ];

    if (idx === 0) {
      args.push('--size', '145,40', 'new-tab', ...paneTarget);
    } else if (idx === 1) {
      args.push(';', 'split-pane', '-V', ...paneTarget);
    } else if (idx === 2) {
      args.push(';', 'split-pane', '-H', ...paneTarget);
    } else if (idx === 3) {
      args.push(';', 'move-focus', 'left', ';', 'split-pane', '-H', ...paneTarget);
    } else {
      args.push(';', 'split-pane', '-V', ...paneTarget);
    }
  });

  return args;
}

export function buildTrueColorHighlighterSnippet(): string {
  return [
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
    `$kw = '\\b(?:const|let|var|function|async|await|return|import|export|from|if|else|for|while|class|def|try|catch|type|interface|new|true|false|null)\\b'`,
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
  ].join('\n');
}

export function buildPersistentPaneScript(params: {
  slot: number;
  maxSlots: number;
  queueFilePath: string;
  pidFilePath: string;
  exitSignalPath: string;
}): string {
  const slotNum = params.slot + 1;
  const safeQueue = escapePsSingleQuotes(params.queueFilePath);
  const safePid = escapePsSingleQuotes(params.pidFilePath);
  const safeExit = escapePsSingleQuotes(params.exitSignalPath);

  return [
    `try { [System.IO.File]::WriteAllText('${safePid}', "$PID") } catch {}`,
    buildTrueColorHighlighterSnippet(),
    `function Draw-LabHeader([string]$titleText, [string]$subText, [string]$badgeColor, [string]$badgeText) {`,
    `  Clear-Host`,
    `  $H = [string][char]0x2500`,
    `  $V = [string][char]0x2502`,
    `  $TL = [string][char]0x256D`,
    `  $TR = [string][char]0x256E`,
    `  $BL = [string][char]0x2570`,
    `  $BR = [string][char]0x256F`,
    `  $bar = $H * 58`,
    `  Write-Host "$C_CYAN$TL$bar$TR$RST"`,
    `  Write-Host "$C_CYAN$V$RST \${badgeColor}[$badgeText]$RST \${C_YELLOW}$titleText$C_GRAY  [BAY 0${slotNum}/0${params.maxSlots}]$RST"`,
    `  Write-Host "$C_CYAN$V$RST $C_PURPLE$subText$RST"`,
    `  Write-Host "$C_CYAN$BL$bar$BR$RST"`,
    `  Write-Host ""`,
    `}`,
    `Draw-LabHeader "ANTIGRAVITY LAB MONITOR" "Awaiting agent stream..." $C_GRAY "STANDBY"`,
    `$cursorLine = 0`,
    `while ($true) {`,
    `  if (Test-Path -LiteralPath '${safeExit}') {`,
    `    try { Remove-Item -LiteralPath '${safePid}' -Force -ErrorAction SilentlyContinue } catch {}`,
    `    exit 0`,
    `  }`,
    `  if (Test-Path -LiteralPath '${safeQueue}') {`,
    `    $rawLines = @()`,
    `    try { $rawLines = [System.IO.File]::ReadAllLines('${safeQueue}') } catch {}`,
    `    while ($cursorLine -lt $rawLines.Count) {`,
    `      if (Test-Path -LiteralPath '${safeExit}') {`,
    `        try { Remove-Item -LiteralPath '${safePid}' -Force -ErrorAction SilentlyContinue } catch {}`,
    `        exit 0`,
    `      }`,
    `      $jsonLine = $rawLines[$cursorLine]`,
    `      $cursorLine += 1`,
    `      if (-not $jsonLine -or -not $jsonLine.Trim()) { continue }`,
    `      try { $frame = $jsonLine | ConvertFrom-Json } catch { continue }`,
    `      $badgeCol = if ($frame.color -eq 'Red') { $C_RED } else { $C_GREEN }`,
    `      Draw-LabHeader ([string]$frame.title) ([string]$frame.subtitle) $badgeCol "LIVE"`,
    `      foreach ($l in $frame.lines) {`,
    `        $s = [string]$l`,
    `        $t = Get-Date -Format 'HH:mm:ss.fff'`,
    `        if ($s.StartsWith('- ')) {`,
    `          Write-Host "\${C_GRAY}[$t] $BG_DEL$C_RED$s$RST"`,
    `        } elseif ($s.StartsWith('[SECURITY]') -or $s.StartsWith('[REDACTED]')) {`,
    `          Write-Host "\${C_GRAY}[$t] $BG_DEL$C_RED$s$RST"`,
    `        } elseif ($s.StartsWith('[AGENT:') -or $s.StartsWith('[SUBAGENT]')) {`,
    `          Write-Host "\${C_GRAY}[$t] $C_CYAN$s$RST"`,
    `        } elseif ($s.StartsWith('[DONE]') -or $s.StartsWith('[TEST]')) {`,
    `          Write-Host "\${C_GRAY}[$t] $C_GREEN$s$RST"`,
    `        } elseif ($s.StartsWith('+ ')) {`,
    `          Write-Host "\${C_GRAY}[$t] $BG_ADD$C_GREEN+ $RST" -NoNewline`,
    `          Write-TrueColorCode $s.Substring(2) $BG_ADD`,
    `        } else {`,
    `          Write-Host "\${C_GRAY}[$t] $RST" -NoNewline`,
    `          Write-TrueColorCode $s ""`,
    `        }`,
    `        Start-Sleep -Milliseconds 45`,
    `      }`,
    `      Write-Host ""`,
    `      Write-Host "\${C_GREEN}[####################] 100% DONE · READY FOR NEXT$RST"`,
    `    }`,
    `  }`,
    `  Start-Sleep -Milliseconds 200`,
    `}`,
  ].join('\n');
}

function defaultLaunchLab(slots: LabSlotLaunch[], onDone: (ok: boolean) => void): void {
  const wtArgs = buildLabGridWtArgs(slots);
  execFile('wt.exe', wtArgs, { windowsHide: true }, (err) => {
    if (!err) {
      onDone(true);
      return;
    }
    const primary = slots[0];
    if (!primary) {
      onDone(false);
      return;
    }
    const launcherCmd = `Start-Process powershell.exe -ArgumentList '-NoProfile','-EncodedCommand','${primary.encodedCommand}' -WindowStyle Normal`;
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
  private readonly launchLabFn: LaunchLabFn;
  private readonly onError?: (msg: string) => void;
  private sessionDir: string | null = null;
  private labLaunched = false;
  private labLaunchedAt = 0;
  private nextSlot = 0;
  private sessionSeq = 0;

  constructor(options: NativePopupManagerOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.maxWindows = Math.max(1, Math.min(4, options.maxWindows ?? 4));
    this.launchLabFn = options.launchLabFn ?? defaultLaunchLab;
    this.onError = options.onError;
  }

  updateConfig(enabled: boolean, maxWindows?: number): void {
    this.enabled = enabled;
    if (typeof maxWindows === 'number' && Number.isFinite(maxWindows)) {
      this.maxWindows = Math.max(1, Math.min(4, maxWindows));
    }
    if (!enabled) {
      this.killAll();
    }
  }

  getActiveCount(): number {
    return this.isLabAlive() ? this.maxWindows : 0;
  }

  getSessionDir(): string | null {
    return this.sessionDir;
  }

  private isLabAlive(): boolean {
    if (!this.labLaunched || !this.sessionDir) return false;
    if (Date.now() - this.labLaunchedAt < 4000) return true;

    for (let s = 0; s < this.maxWindows; s += 1) {
      const pidFile = path.join(this.sessionDir, `pane-${s}.pid`);
      try {
        const raw = fs.readFileSync(pidFile, 'utf8').trim();
        const pid = Number.parseInt(raw, 10);
        if (Number.isFinite(pid) && pid > 0) {
          process.kill(pid, 0);
          return true;
        }
      } catch {
        // Check next pane PID
      }
    }
    return false;
  }

  private ensureLabSession(): boolean {
    if (!this.enabled) return false;
    if (this.isLabAlive()) return true;

    this.sessionSeq += 1;
    const dir = path.join(os.tmpdir(), `ag-live-lab-${process.pid}-${this.sessionSeq}`);
    fs.mkdirSync(dir, { recursive: true });
    this.sessionDir = dir;
    this.nextSlot = 0;

    const exitSignalPath = path.join(dir, 'exit.signal');
    const slots: LabSlotLaunch[] = [];

    for (let s = 0; s < this.maxWindows; s += 1) {
      const queueFilePath = path.join(dir, `slot-${s}.jsonl`);
      const pidFilePath = path.join(dir, `pane-${s}.pid`);
      fs.writeFileSync(queueFilePath, '', 'utf8');
      const script = buildPersistentPaneScript({
        slot: s,
        maxSlots: this.maxWindows,
        queueFilePath,
        pidFilePath,
        exitSignalPath,
      });
      slots.push({
        slot: s,
        title: `[LAB ${s + 1}/${this.maxWindows}] Antigravity`,
        encodedCommand: encodePowerShellUtf16(script),
      });
    }

    this.labLaunched = true;
    this.labLaunchedAt = Date.now();

    try {
      this.launchLabFn(slots, (ok) => {
        if (!ok) {
          this.labLaunched = false;
          this.onError?.('Failed to launch Persistent 2x2 Lab Grid');
        }
      });
      return true;
    } catch (err) {
      this.labLaunched = false;
      this.onError?.(`ensureLabSession threw: ${String(err)}`);
      return false;
    }
  }

  private enqueueFrame(frame: LabFramePayload): boolean {
    if (!this.ensureLabSession() || !this.sessionDir) return false;

    const slot = this.nextSlot % this.maxWindows;
    this.nextSlot = (slot + 1) % this.maxWindows;

    const queueFilePath = path.join(this.sessionDir, `slot-${slot}.jsonl`);
    const safeFrame: LabFramePayload = {
      title: frame.title.slice(0, 100),
      subtitle: frame.subtitle.slice(0, 90),
      color: frame.color,
      lines: frame.lines.slice(0, 38).map((l) => l.replace(/[\r\n]+/g, ' ').slice(0, 200)),
    };

    try {
      fs.appendFileSync(queueFilePath, `${JSON.stringify(safeFrame)}\n`, 'utf8');
      return true;
    } catch (err) {
      this.onError?.(`enqueueFrame failed: ${String(err)}`);
      return false;
    }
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
          ...params.lines.slice(0, 35),
          `[DONE] ${params.relPath} updated.`,
        ];

    const color: PopupColor = params.isSecret || params.isGuarded ? 'Red' : 'Green';
    return this.enqueueFrame({
      title: `[CODE] ${params.relPath}`,
      subtitle: `${role}${modelTag}`,
      color,
      lines: safeLines,
    });
  }

  spawnTestPopup(): boolean {
    const bay = (this.nextSlot % this.maxWindows) + 1;
    return this.enqueueFrame({
      title: `[CODE] lab/bay-0${bay}.ts`,
      subtitle: 'Main Agent · gemini-4-neon-medium',
      color: 'Green',
      lines: [
        `[AGENT:Main Agent · gemini-4-neon-medium] Streaming bay-0${bay}.ts`,
        `- const mode = 'popup-spam';`,
        `+ import { LabGrid } from './lab-grid';`,
        `+ export function monitorBay(id = ${bay}) {`,
        `+   return { bay: id, status: "LIVE", exitCode: 0 };`,
        `+ }`,
        `[DONE] lab/bay-0${bay}.ts updated.`,
      ],
    });
  }

  killAll(): number {
    if (!this.sessionDir) return 0;
    const dir = this.sessionDir;
    const count = this.labLaunched ? this.maxWindows : 0;

    try {
      fs.writeFileSync(path.join(dir, 'exit.signal'), 'EXIT\n', 'utf8');
    } catch {
      // Ignore write error
    }

    this.labLaunched = false;
    this.sessionDir = null;
    this.nextSlot = 0;

    const cleanupTimer = setTimeout(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }, 1200);
    cleanupTimer.unref?.();

    return count;
  }
}

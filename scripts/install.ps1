# Agent Live Explorer - Automated Windows Installer for Orca IDE
# Compatible with Windows PowerShell 5.1+ (no PowerShell 7 or Node.js required when dist/ exists)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
  # Ignore if stdout is redirected
}

$PLUGIN_KEY = 'local.agent-live-explorer'
$LEGACY_PLUGIN_KEY = 'local.antigravity-live-explorer'
$PANEL_ID = 'live-explorer'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir

# Parse CLI flags (supports both --kebab-case and -PascalCase)
$ModeDev = $false
$ModeUninstall = $false
$ModeCheckOnly = $false
$ModeHelp = $false
$NoPause = $false
$CustomOrcaPath = $null
$ExplicitApprove = $null

for ($i = 0; $i -lt $args.Count; $i++) {
  $tok = [string]$args[$i]
  switch -Regex ($tok) {
    '^(?i)(--dev|-dev)$' { $ModeDev = $true; break }
    '^(?i)(--uninstall|-uninstall)$' { $ModeUninstall = $true; break }
    '^(?i)(--check-only|-checkonly)$' { $ModeCheckOnly = $true; break }
    '^(?i)(--no-pause|-nopause)$' { $NoPause = $true; break }
    '^(?i)(--help|-help|-h|/\?)$' { $ModeHelp = $true; break }
    '^(?i)(--orca-path|-orcapath)$' {
      if ($i + 1 -lt $args.Count) {
        $i++
        $CustomOrcaPath = [string]$args[$i]
      }
      break
    }
    '^(?i)(--orca-path|-orcapath)=(.+)$' {
      $CustomOrcaPath = $Matches[2]
      break
    }
    '^(?i)(--approve|-approve)$' {
      if ($i + 1 -lt $args.Count) {
        $i++
        $ExplicitApprove = [string]$args[$i]
      }
      break
    }
    '^(?i)(--approve|-approve)=(.+)$' {
      $ExplicitApprove = $Matches[2]
      break
    }
    default {
      Write-Host "[WARN] Ignoring unrecognized argument: $tok" -ForegroundColor Yellow
    }
  }
}

function Show-Usage {
  Write-Host ''
  Write-Host 'Agent Live Explorer - Orca IDE Auto-Installer (Windows)' -ForegroundColor Cyan
  Write-Host '==============================================================' -ForegroundColor DarkGray
  Write-Host ''
  Write-Host 'Usage:'
  Write-Host '  install.bat                     Install into Orca (recommended - safe to delete extracted folder)'
  Write-Host '  install.bat --dev               Load in developer mode (links directly to this source folder)'
  Write-Host '  install.bat --uninstall         Uninstall the plugin from Orca'
  Write-Host '  install.bat --check-only        Scan for Orca and verify environment without making changes'
  Write-Host '  install.bat --orca-path <path>  Specify custom path to Orca.exe, orca.exe, or Orca folder'
  Write-Host '  install.bat --no-pause          Exit immediately without waiting for keypress'
  Write-Host '  install.bat --help              Show this help message'
  Write-Host ''
}

if ($ModeHelp) {
  Show-Usage
  exit 0
}

$UseColor = ([string]::IsNullOrEmpty($env:NO_COLOR)) -and (-not [Console]::IsOutputRedirected)

function Write-ColorLine([string]$Msg, [string]$Color = '') {
  if ($UseColor -and -not [string]::IsNullOrEmpty($Color)) {
    Write-Host $Msg -ForegroundColor $Color
  } else {
    Write-Host $Msg
  }
}

function Write-Step([string]$Msg) {
  Write-ColorLine "  [..]  $Msg" 'Cyan'
}

function Write-Ok([string]$Msg) {
  Write-ColorLine "  [OK]  $Msg" 'Green'
}

function Write-Warn([string]$Msg) {
  Write-ColorLine "  [!!]  $Msg" 'Yellow'
}

function Write-Err([string]$Msg) {
  Write-ColorLine "  [ERR] $Msg" 'Red'
}

function Write-Card([string]$Title, [string[]]$Lines, [string]$BorderColor = 'DarkCyan', [string]$TitleColor = 'Cyan') {
  Write-Host ''
  Write-ColorLine '  +----------------------------------------------------------' $BorderColor
  Write-ColorLine "  |  $Title" $TitleColor
  Write-ColorLine '  +----------------------------------------------------------' $BorderColor
  foreach ($line in $Lines) {
    Write-ColorLine "  |  $line" 'Gray'
  }
  Write-ColorLine '  +----------------------------------------------------------' $BorderColor
  Write-Host ''
}

$PluginVersion = 'unknown'
try {
  $manifestPath = Join-Path $RepoRoot 'orca-plugin.json'
  if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
    $m = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($m -and -not [string]::IsNullOrWhiteSpace($m.version)) {
      $PluginVersion = [string]$m.version
    }
  }
} catch {
  # Keep fallback version
}

$CoreExePath = Join-Path $RepoRoot 'bin\ale-core.exe'
$EngineLabel = if (Test-Path -LiteralPath $CoreExePath -PathType Leaf) { 'ale-core.exe (Rust Native)' } else { 'JS Fallback (bin\ale-core.exe not bundled)' }
$DataDir = Join-Path $env:USERPROFILE '.orca\plugin-data\agent-live-explorer'
try {
  $Host.UI.RawUI.WindowTitle = "Agent Live Explorer v$PluginVersion - Orca Installer"
} catch {
  # Ignore if host does not support WindowTitle
}

function Resolve-OrcaFromCandidate([string]$Candidate) {
  if ([string]::IsNullOrWhiteSpace($Candidate)) { return $null }
  $clean = $Candidate.Trim().Trim('"')
  if ([string]::IsNullOrWhiteSpace($clean)) { return $null }

  # Strip trailing icon index from Registry DisplayIcon (e.g. "C:\...\Orca.exe,0")
  if ($clean -match '^(.+?\.exe),\d+$') {
    $clean = $Matches[1]
  }

  if (Test-Path -LiteralPath $clean -PathType Leaf) {
    $leaf = Split-Path -Leaf $clean
    if ($leaf -ieq 'orca.exe') {
      $parent = Split-Path -Parent $clean
      $parentName = Split-Path -Leaf $parent
      if ($parentName -ieq 'bin') {
        return $clean
      }
      # GUI Orca.exe -> check resources\bin\orca.exe beside it
      $beside = Join-Path $parent 'resources\bin\orca.exe'
      if (Test-Path -LiteralPath $beside -PathType Leaf) {
        return $beside
      }
      return $clean
    }
    $dir = Split-Path -Parent $clean
    $cli = Join-Path $dir 'resources\bin\orca.exe'
    if (Test-Path -LiteralPath $cli -PathType Leaf) { return $cli }
  } elseif (Test-Path -LiteralPath $clean -PathType Container) {
    $probes = @(
      (Join-Path $clean 'resources\bin\orca.exe'),
      (Join-Path $clean 'bin\orca.exe'),
      (Join-Path $clean 'orca.exe')
    )
    foreach ($p in $probes) {
      if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
    }
  }
  return $null
}

function Find-OrcaCli([string]$ExplicitPath) {
  # 1. Explicit --orca-path
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    $hit = Resolve-OrcaFromCandidate $ExplicitPath
    if ($hit) { return $hit }
    Write-Warn "orca.exe was not found at custom path: $ExplicitPath"
  }

  # 2. PATH lookup
  $cmd = Get-Command orca -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
    return $cmd.Source
  }

  # 3. Standard Windows installation directories
  $standardCandidates = @()
  if ($env:LOCALAPPDATA) {
    $standardCandidates += (Join-Path $env:LOCALAPPDATA 'Programs\orca\resources\bin\orca.exe')
    $standardCandidates += (Join-Path $env:LOCALAPPDATA 'Programs\Orca\resources\bin\orca.exe')
  }
  if ($env:ProgramFiles) {
    $standardCandidates += (Join-Path $env:ProgramFiles 'orca\resources\bin\orca.exe')
    $standardCandidates += (Join-Path $env:ProgramFiles 'Orca\resources\bin\orca.exe')
  }
  $pf86 = ${env:ProgramFiles(x86)}
  if ($pf86) {
    $standardCandidates += (Join-Path $pf86 'orca\resources\bin\orca.exe')
    $standardCandidates += (Join-Path $pf86 'Orca\resources\bin\orca.exe')
  }
  foreach ($c in $standardCandidates) {
    if (Test-Path -LiteralPath $c -PathType Leaf) { return $c }
  }

  # 4. Windows Registry Uninstall keys
  $regPaths = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  foreach ($rp in $regPaths) {
    try {
      $items = Get-ItemProperty -Path $rp -ErrorAction SilentlyContinue | Where-Object {
        $_.DisplayName -and ($_.DisplayName -like '*Orca*')
      }
      foreach ($item in $items) {
        if ($item.InstallLocation) {
          $hit = Resolve-OrcaFromCandidate $item.InstallLocation
          if ($hit) { return $hit }
        }
        if ($item.DisplayIcon) {
          $hit = Resolve-OrcaFromCandidate $item.DisplayIcon
          if ($hit) { return $hit }
        }
      }
    } catch {
      # Ignore registry permission errors
    }
  }

  return $null
}

function Find-OrcaGuiExe([string]$OrcaCliPath) {
  if ([string]::IsNullOrWhiteSpace($OrcaCliPath)) { return $null }
  $binDir = Split-Path -Parent $OrcaCliPath
  $resDir = Split-Path -Parent $binDir
  $rootDir = Split-Path -Parent $resDir
  $guiCandidates = @(
    (Join-Path $rootDir 'Orca.exe'),
    (Join-Path $rootDir 'orca.exe')
  )
  foreach ($g in $guiCandidates) {
    if (Test-Path -LiteralPath $g -PathType Leaf) { return $g }
  }
  return $null
}

function Invoke-OrcaRaw([string]$OrcaCliPath, [string[]]$OrcaArgs) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $raw = & $OrcaCliPath @OrcaArgs 2>&1
    $code = $LASTEXITCODE
    $text = ($raw | ForEach-Object { $_.ToString() }) -join "`n"
    return [PSCustomObject]@{
      ExitCode = $code
      Output   = $text
    }
  } catch {
    return [PSCustomObject]@{
      ExitCode = 1
      Output   = $_.Exception.Message
    }
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

function Try-ParseJson([string]$Text) {
  if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
  $trimmed = $Text.Trim()
  $startIdx = $trimmed.IndexOf('{')
  if ($startIdx -lt 0) { return $null }
  $jsonPart = $trimmed.Substring($startIdx)
  try {
    return ($jsonPart | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Get-InstalledPlugins([string]$OrcaCliPath) {
  $res = Invoke-OrcaRaw $OrcaCliPath @('plugin', 'list', '--json')
  if ($res.ExitCode -ne 0) { return $null }
  $parsed = Try-ParseJson $res.Output
  if ($parsed -and $parsed.ok -and $parsed.result -and $parsed.result.plugins) {
    return @($parsed.result.plugins)
  }
  return @()
}

function Ensure-OrcaRunning([string]$OrcaCliPath) {
  $plugins = Get-InstalledPlugins $OrcaCliPath
  if ($null -ne $plugins) {
    return $plugins
  }

  Write-Warn 'Orca Desktop is not running. Attempting to launch Orca Desktop...'
  $guiExe = Find-OrcaGuiExe $OrcaCliPath
  if ($guiExe) {
    Start-Process -FilePath $guiExe | Out-Null
    Write-Step 'Waiting for Orca Desktop runtime (up to 20s)...'
    for ($sec = 1; $sec -le 20; $sec++) {
      Start-Sleep -Seconds 1
      $plugins = Get-InstalledPlugins $OrcaCliPath
      if ($null -ne $plugins) {
        Write-Ok "Orca Desktop ready after ${sec}s."
        return $plugins
      }
    }
  }

  Write-Err 'Could not connect to the Orca Desktop runtime.'
  Write-Host '       Please open Orca Desktop first, then re-run install.bat.' -ForegroundColor Yellow
  exit 1
}

function Ensure-DistReady([string]$Root) {
  $workerPath = Join-Path $Root 'dist\worker.js'
  $panelPath = Join-Path $Root 'dist\panel.html'
  $manifestPath = Join-Path $Root 'orca-plugin.json'

  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Write-Err "orca-plugin.json not found in: $Root"
    exit 1
  }

  if ((Test-Path -LiteralPath $workerPath -PathType Leaf) -and (Test-Path -LiteralPath $panelPath -PathType Leaf)) {
    Write-Ok 'Prebuilt dist/ bundle found (Node.js not required).'
    return
  }

  if ($ModeCheckOnly) {
    Write-Warn 'Missing dist/ build artifacts (run npm install && npm run build).'
    return
  }

  Write-Warn 'dist/ bundle missing. Checking for npm to build automatically...'
  $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
  if (-not $npmCmd) {
    Write-Err 'dist/ is missing and Node.js/npm is not installed.'
    Write-Host '       Download a prebuilt release archive or install Node.js >= 20 and retry.' -ForegroundColor Yellow
    exit 1
  }

  Push-Location -LiteralPath $Root
  try {
    Write-Step 'Running npm install...'
    & npm install
    if ($LASTEXITCODE -ne 0) { Write-Err 'npm install failed.'; exit 1 }
    Write-Step 'Running npm run build...'
    & npm run build
    if ($LASTEXITCODE -ne 0) { Write-Err 'npm run build failed.'; exit 1 }
    Write-Ok 'Built dist/ bundle successfully.'
  } finally {
    Pop-Location
  }
}

$modeTag = if ($ModeDev) { 'Developer (--dev)' } elseif ($ModeUninstall) { 'Uninstall' } elseif ($ModeCheckOnly) { 'Check-Only' } else { 'Standard (1-Click)' }
Write-Host ''
Write-ColorLine '  +----------------------------------------------------------' 'DarkCyan'
Write-ColorLine "  |  AGENT LIVE EXPLORER  v$PluginVersion  [$modeTag]" 'Cyan'
Write-ColorLine '  |  Real-time Explorer | Rust Core | Local Cost & Logs' 'DarkGray'
Write-ColorLine '  +----------------------------------------------------------' 'DarkCyan'
Write-ColorLine "  |  Source : $RepoRoot" 'DarkGray'
Write-ColorLine "  |  Engine : $EngineLabel" 'DarkGray'
Write-Host ''

# Step 1: Auto-discover Orca CLI
Write-Step '[1/5] Environment   Scanning for Orca IDE installation...'
$orcaCli = Find-OrcaCli $CustomOrcaPath

if (-not $orcaCli -and -not $ModeCheckOnly) {
  Write-Warn 'Could not auto-detect Orca IDE in PATH, standard folders, or Registry.'
  $manual = Read-Host 'Paste the path to your Orca folder or orca.exe (press Enter to cancel)'
  if (-not [string]::IsNullOrWhiteSpace($manual)) {
    $orcaCli = Resolve-OrcaFromCandidate $manual
  }
}

if (-not $orcaCli) {
  Write-Card 'ORCA IDE NOT FOUND' @(
    'Problem : Could not locate Orca CLI in PATH, standard folders, or Registry.',
    'Fix 1   : Install Orca IDE from https://orca.dev',
    'Fix 2   : Re-run with: install.bat --orca-path "C:\Path\To\Orca"'
  ) 'Red' 'Red'
  exit 1
}
Write-Ok "Found Orca CLI: $orcaCli"

# Step 2: Check-only mode exits cleanly after reporting environment
Ensure-DistReady $RepoRoot

if ($ModeCheckOnly) {
  $listCheck = Get-InstalledPlugins $orcaCli
  $runtimeState = 'Not running (IPC unavailable)'
  if ($null -ne $listCheck) {
    $existing = $listCheck | Where-Object { $_.pluginKey -eq $PLUGIN_KEY } | Select-Object -First 1
    if ($existing) {
      $runtimeState = "Active ($($existing.pluginKey) $($existing.version), status: $($existing.status), isDev: $($existing.isDev))"
    } else {
      $runtimeState = 'Active (plugin not installed yet)'
    }
  }
  Write-Card 'ENVIRONMENT CHECK' @(
    "Version  : v$PluginVersion",
    "Orca CLI : $orcaCli",
    "Runtime  : $runtimeState",
    "Engine   : $EngineLabel",
    "Data Dir : $DataDir"
  ) 'DarkCyan' 'Cyan'
  Write-Ok 'Check-only completed.'
  exit 0
}

# Step 3: Ensure Orca Desktop is running
Write-Step '[2/5] Runtime       Checking Orca Desktop runtime...'
$installedPlugins = Ensure-OrcaRunning $orcaCli
$existingPlugin = $installedPlugins | Where-Object { $_.pluginKey -eq $PLUGIN_KEY } | Select-Object -First 1

# Handle --uninstall
if ($ModeUninstall) {
  Write-Step "Uninstalling $PLUGIN_KEY..."
  if (-not $existingPlugin) {
    Write-Warn "Plugin $PLUGIN_KEY is not currently installed in Orca."
    exit 0
  }
  if ($existingPlugin.isDev) {
    $devTarget = if ($existingPlugin.source -and $existingPlugin.source.path) { [string]$existingPlugin.source.path } else { $RepoRoot }
    $unRes = Invoke-OrcaRaw $orcaCli @('plugin', 'dev', 'unload', $devTarget)
  } else {
    $unRes = Invoke-OrcaRaw $orcaCli @('plugin', 'uninstall', $PLUGIN_KEY)
  }
  if ($unRes.ExitCode -ne 0) {
    Write-Err "Uninstall failed (exit $($unRes.ExitCode)):"
    Write-Host $unRes.Output
    exit $unRes.ExitCode
  }
  Write-Card 'UNINSTALLED' @(
    "Plugin   : $PLUGIN_KEY removed from Orca",
    "Data Dir : $DataDir",
    'Note     : Your local SQLite DB, logs, and cost history were preserved.',
    "Cleanup  : Remove-Item -Recurse -Force `"$DataDir`" (to wipe)"
  ) 'DarkYellow' 'Yellow'
  exit 0
}

# Step 4: Validate manifest and enable plugin system
Write-Step '[3/5] Validate      Validating manifest & enabling plugin system...'
$valRes = Invoke-OrcaRaw $orcaCli @('plugin', 'validate', $RepoRoot)
if ($valRes.ExitCode -ne 0) {
  Write-Err 'Manifest validation failed for orca-plugin.json:'
  Write-Host $valRes.Output
  exit $valRes.ExitCode
}
Write-Ok 'Manifest orca-plugin.json is valid.'

$sysRes = Invoke-OrcaRaw $orcaCli @('plugin', 'system', 'on')
if ($sysRes.ExitCode -ne 0) {
  Write-Warn "Could not enable plugin system automatically (exit $($sysRes.ExitCode)); continuing..."
}

# Auto-clean legacy plugin (local.antigravity-live-explorer) to avoid duplicate panels in Orca
$legacyPlugin = $installedPlugins | Where-Object { $_.pluginKey -eq $LEGACY_PLUGIN_KEY } | Select-Object -First 1
if ($legacyPlugin) {
  Write-Warn "Detected legacy plugin ($LEGACY_PLUGIN_KEY) -> removing automatically to avoid duplicates..."
  if ($legacyPlugin.isDev) {
    $legacyTarget = if ($legacyPlugin.source -and $legacyPlugin.source.path) { [string]$legacyPlugin.source.path } else { $RepoRoot }
    $null = Invoke-OrcaRaw $orcaCli @('plugin', 'dev', 'unload', $legacyTarget)
  } else {
    $null = Invoke-OrcaRaw $orcaCli @('plugin', 'uninstall', $LEGACY_PLUGIN_KEY)
  }
}

# Resolve mode conflict if already installed in opposite mode (dev vs production)
if ($existingPlugin) {
  if ($ModeDev -and -not $existingPlugin.isDev) {
    Write-Warn 'Existing standard install detected -> removing before switching to --dev...'
    $null = Invoke-OrcaRaw $orcaCli @('plugin', 'uninstall', $PLUGIN_KEY)
  } elseif (-not $ModeDev -and $existingPlugin.isDev) {
    Write-Warn 'Existing --dev load detected -> unloading before standard install...'
    $devTarget = if ($existingPlugin.source -and $existingPlugin.source.path) { [string]$existingPlugin.source.path } else { $RepoRoot }
    $null = Invoke-OrcaRaw $orcaCli @('plugin', 'dev', 'unload', $devTarget)
  }
}

# Step 5: Install (or dev load) with transparent human consent on exit code 3
# Production install stages only minimal runtime files (orca-plugin.json + package.json + dist/)
# so Orca's 2000-entry limit is never tripped by node_modules/ or .git/
$stageDir = $null
try {
  $installTarget = $RepoRoot
  if (-not $ModeDev) {
    $stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agent-live-explorer-stage-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'orca-plugin.json') -Destination $stageDir -Force
    $pkgFile = Join-Path $RepoRoot 'package.json'
    if (Test-Path -LiteralPath $pkgFile -PathType Leaf) {
      Copy-Item -LiteralPath $pkgFile -Destination $stageDir -Force
    }
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'dist') -Destination $stageDir -Recurse -Force
    $binDir = Join-Path $RepoRoot 'bin'
    if (Test-Path -LiteralPath $binDir -PathType Container) {
      Copy-Item -LiteralPath $binDir -Destination $stageDir -Recurse -Force
    }
    $installTarget = $stageDir
  }

  $actionArgs = if ($ModeDev) { @('plugin', 'dev', 'load', $installTarget, '--json') } else { @('plugin', 'install', $installTarget, '--json') }
  $initialArgs = if (-not [string]::IsNullOrWhiteSpace($ExplicitApprove)) { $actionArgs + @('--approve', $ExplicitApprove) } else { $actionArgs }
  $modeLabel = if ($ModeDev) { 'Developer mode (dev load)' } else { 'Standard mode (install)' }
  Write-Step "[4/5] Install       Installing plugin [$modeLabel]..."

  $instRes = Invoke-OrcaRaw $orcaCli $initialArgs

  if ($instRes.ExitCode -eq 3) {
    $errJson = Try-ParseJson $instRes.Output
    $fingerprint = $null
    if ($errJson -and $errJson.error -and $errJson.error.data -and $errJson.error.data.approvalFingerprint) {
      $fingerprint = [string]$errJson.error.data.approvalFingerprint
    } elseif ($instRes.Output -match '(ap1-[0-9a-f]+)') {
      $fingerprint = $Matches[1]
    }

    Write-Host ''
    Write-Host '--------------------------------------------------------------' -ForegroundColor Yellow
    Write-Host '  ORCA REQUIRES APPROVAL FOR THIS PLUGIN (TRUSTED-WORKER)' -ForegroundColor Yellow
    Write-Host '--------------------------------------------------------------' -ForegroundColor Yellow
    if ($errJson -and $errJson.error -and $errJson.error.data -and $errJson.error.data.grants) {
      $grants = $errJson.error.data.grants
      if ($grants.executionDescription) {
        Write-Host "  * Execution: $($grants.executionDescription)"
      }
      if ($grants.capabilities) {
        foreach ($cap in $grants.capabilities) {
          Write-Host "  * [$($cap.kind)] $($cap.description)"
        }
      }
    } else {
      Write-Host $instRes.Output
    }
    if ($fingerprint) {
      Write-Host "  * Fingerprint: $fingerprint" -ForegroundColor DarkYellow
    }
    Write-Host '--------------------------------------------------------------' -ForegroundColor Yellow
    Write-Host ''

    if (-not $fingerprint) {
      Write-Err 'Could not extract approval fingerprint from Orca output.'
      exit 1
    }

    $confirm = Read-Host 'Approve these permissions and install the plugin into Orca? [Y/n]'
    if ($confirm -match '^(?i)(n|no)$') {
      Write-Warn 'Installation cancelled. No changes were made.'
      exit 0
    }

    Write-Step 'Approving permissions and completing installation...'
    $approveArgs = $actionArgs + @('--approve', $fingerprint)
    $instRes = Invoke-OrcaRaw $orcaCli $approveArgs
  }

  if ($instRes.ExitCode -ne 0) {
    Write-Err "Plugin installation failed (exit $($instRes.ExitCode)):"
    Write-Host $instRes.Output
    exit $instRes.ExitCode
  }
} finally {
  if ($stageDir -and (Test-Path -LiteralPath $stageDir)) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Write-Ok "Successfully installed $PLUGIN_KEY into Orca IDE!"

# Step 6: Open plugin panel in Orca right sidebar
Write-Step '[5/5] Verify        Opening the Agent Live panel in Orca...'
$openRes = Invoke-OrcaRaw $orcaCli @('plugin', 'open', $PLUGIN_KEY, '--panel', $PANEL_ID)
if ($openRes.ExitCode -eq 0) {
  Write-Ok 'Panel "Agent Live" is now open in the Orca right sidebar.'
} else {
  Write-Warn 'Plugin installed. Open any workspace in Orca and select the "Agent Live" tab in the right sidebar.'
}

Write-Card 'INSTALLED SUCCESSFULLY' @(
  "Version   : v$PluginVersion",
  "Plugin    : $PLUGIN_KEY",
  "Engine    : $EngineLabel",
  "Data Dir  : $DataDir (preserved across reinstalls)",
  'Next Step : Open Orca IDE -> Right Sidebar -> Agent Live'
) 'Green' 'Green'

Write-Host ''
Write-Ok 'INSTALLATION COMPLETE! You may close this window.'
exit 0

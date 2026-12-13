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
      Write-Host "[WARN] Bo qua tham so khong xac dinh: $tok" -ForegroundColor Yellow
    }
  }
}

function Show-Usage {
  Write-Host ''
  Write-Host 'Agent Live Explorer - Orca IDE Auto-Installer (Windows)' -ForegroundColor Cyan
  Write-Host '==============================================================' -ForegroundColor DarkGray
  Write-Host ''
  Write-Host 'Cach dung:'
  Write-Host '  install.bat                     Cai dat chuan vao Orca (khuyen dung - xoa thu muc tai ve van chay)'
  Write-Host '  install.bat --dev               Cai che do Dev (lien ket truc tiep thu muc source)'
  Write-Host '  install.bat --uninstall         Go cai dat plugin khoi Orca'
  Write-Host '  install.bat --check-only        Chi quet tim Orca va kiem tra moi truong (khong cai dat)'
  Write-Host '  install.bat --orca-path <path>  Chi dinh thu cong duong dan Orca.exe / orca.exe / thu muc Orca'
  Write-Host '  install.bat --no-pause          Khong dung cho phim khi ket thuc'
  Write-Host '  install.bat --help              Hien huong dan nay'
  Write-Host ''
}

if ($ModeHelp) {
  Show-Usage
  exit 0
}

function Write-Step([string]$Msg) {
  Write-Host "[INFO] $Msg" -ForegroundColor Cyan
}

function Write-Ok([string]$Msg) {
  Write-Host "[OK]   $Msg" -ForegroundColor Green
}

function Write-Warn([string]$Msg) {
  Write-Host "[WARN] $Msg" -ForegroundColor Yellow
}

function Write-Err([string]$Msg) {
  Write-Host "[ERR]  $Msg" -ForegroundColor Red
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
    Write-Warn "Khong tim thay orca.exe tai duong dan chi dinh: $ExplicitPath"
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
  # Typical layout: <OrcaRoot>\resources\bin\orca.exe -> <OrcaRoot>\Orca.exe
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

  Write-Warn 'Orca Desktop chua chay. Dang thu khoi dong Orca Desktop...'
  $guiExe = Find-OrcaGuiExe $OrcaCliPath
  if ($guiExe) {
    Start-Process -FilePath $guiExe | Out-Null
    Write-Step 'Dang cho Orca Desktop san sang (toi da 20 giay)...'
    for ($sec = 1; $sec -le 20; $sec++) {
      Start-Sleep -Seconds 1
      $plugins = Get-InstalledPlugins $OrcaCliPath
      if ($null -ne $plugins) {
        Write-Ok "Orca Desktop da san sang sau ${sec}s."
        return $plugins
      }
    }
  }

  Write-Err 'Khong ket noi duoc toi Orca Desktop runtime.'
  Write-Host '       Hay mo ung dung Orca Desktop truoc, sau do chay lai install.bat.' -ForegroundColor Yellow
  exit 1
}

function Ensure-DistReady([string]$Root) {
  $workerPath = Join-Path $Root 'dist\worker.js'
  $panelPath = Join-Path $Root 'dist\panel.html'
  $manifestPath = Join-Path $Root 'orca-plugin.json'

  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Write-Err "Khong tim thay orca-plugin.json tai: $Root"
    exit 1
  }

  if ((Test-Path -LiteralPath $workerPath -PathType Leaf) -and (Test-Path -LiteralPath $panelPath -PathType Leaf)) {
    Write-Ok 'Da co san ban build dist/ (khong can Node.js).'
    return
  }

  if ($ModeCheckOnly) {
    Write-Warn 'Thieu thu muc dist/ (can chay npm install && npm run build).'
    return
  }

  Write-Warn 'Chua thay thu muc dist/. Dang kiem tra npm de tu dong build...'
  $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
  if (-not $npmCmd) {
    Write-Err 'Khong co dist/ va may chua cai Node.js/npm.'
    Write-Host '       Hay tai ban release co san dist/ hoac cai Node.js >= 20 roi chay lai.' -ForegroundColor Yellow
    exit 1
  }

  Push-Location -LiteralPath $Root
  try {
    Write-Step 'Chay npm install...'
    & npm install
    if ($LASTEXITCODE -ne 0) { Write-Err 'npm install that bai.'; exit 1 }
    Write-Step 'Chay npm run build...'
    & npm run build
    if ($LASTEXITCODE -ne 0) { Write-Err 'npm run build that bai.'; exit 1 }
    Write-Ok 'Da build xong dist/.'
  } finally {
    Pop-Location
  }
}

Write-Host ''
Write-Host '==============================================================' -ForegroundColor DarkCyan
Write-Host '  Agent Live Explorer - Orca IDE Auto-Installer' -ForegroundColor Cyan
Write-Host '==============================================================' -ForegroundColor DarkCyan
Write-Host "Thu muc plugin: $RepoRoot" -ForegroundColor DarkGray
Write-Host ''

# Step 1: Auto-discover Orca CLI
Write-Step 'Buoc 1/5: Dang quet tim Orca IDE tren may...'
$orcaCli = Find-OrcaCli $CustomOrcaPath

if (-not $orcaCli -and -not $ModeCheckOnly) {
  Write-Warn 'Khong tu dong tim thay Orca IDE tai PATH, thu muc chuan hay Registry.'
  $manual = Read-Host 'Dan duong dan thu muc cai Orca (hoac orca.exe), nhan Enter de huy'
  if (-not [string]::IsNullOrWhiteSpace($manual)) {
    $orcaCli = Resolve-OrcaFromCandidate $manual
  }
}

if (-not $orcaCli) {
  Write-Err 'Khong tim thay Orca IDE tren may nay.'
  Write-Host '       Tai Orca IDE tai: https://orca.dev' -ForegroundColor Yellow
  Write-Host '       Hoac chay lai voi: install.bat --orca-path "D:\DuongDan\Orca"' -ForegroundColor Yellow
  exit 1
}
Write-Ok "Tim thay Orca CLI: $orcaCli"

# Step 2: Check-only mode exits cleanly after reporting environment
Ensure-DistReady $RepoRoot

if ($ModeCheckOnly) {
  $listCheck = Get-InstalledPlugins $orcaCli
  if ($null -ne $listCheck) {
    $existing = $listCheck | Where-Object { $_.pluginKey -eq $PLUGIN_KEY } | Select-Object -First 1
    if ($existing) {
      Write-Ok "Orca Runtime dang chay. Plugin hien tai: $($existing.pluginKey) $($existing.version) (status: $($existing.status), isDev: $($existing.isDev))."
    } else {
      Write-Ok 'Orca Runtime dang chay. Plugin chua duoc cai dat.'
    }
  } else {
    Write-Warn 'Orca Desktop chua mo (hoac runtime bi chan truy cap).'
  }
  Write-Ok 'Check-only hoan tat.'
  exit 0
}

# Step 3: Ensure Orca Desktop is running
Write-Step 'Buoc 2/5: Dang kiem tra Orca Desktop runtime...'
$installedPlugins = Ensure-OrcaRunning $orcaCli
$existingPlugin = $installedPlugins | Where-Object { $_.pluginKey -eq $PLUGIN_KEY } | Select-Object -First 1

# Handle --uninstall
if ($ModeUninstall) {
  Write-Step "Dang go cai dat $PLUGIN_KEY..."
  if (-not $existingPlugin) {
    Write-Warn "Plugin $PLUGIN_KEY chua duoc cai dat trong Orca."
    exit 0
  }
  if ($existingPlugin.isDev) {
    $devTarget = if ($existingPlugin.source -and $existingPlugin.source.path) { [string]$existingPlugin.source.path } else { $RepoRoot }
    $unRes = Invoke-OrcaRaw $orcaCli @('plugin', 'dev', 'unload', $devTarget)
  } else {
    $unRes = Invoke-OrcaRaw $orcaCli @('plugin', 'uninstall', $PLUGIN_KEY)
  }
  if ($unRes.ExitCode -ne 0) {
    Write-Err "Go cai dat that bai (exit $($unRes.ExitCode)):"
    Write-Host $unRes.Output
    exit $unRes.ExitCode
  }
  Write-Ok "Da go sach plugin $PLUGIN_KEY khoi Orca."
  exit 0
}

# Step 4: Validate manifest and enable plugin system
Write-Step 'Buoc 3/5: Kiem tra hop le manifest & bat he thong plugin Orca...'
$valRes = Invoke-OrcaRaw $orcaCli @('plugin', 'validate', $RepoRoot)
if ($valRes.ExitCode -ne 0) {
  Write-Err 'Manifest orca-plugin.json khong hop le:'
  Write-Host $valRes.Output
  exit $valRes.ExitCode
}
Write-Ok 'Manifest orca-plugin.json hop le.'

$sysRes = Invoke-OrcaRaw $orcaCli @('plugin', 'system', 'on')
if ($sysRes.ExitCode -ne 0) {
  Write-Warn "Khong bat duoc plugin system tu dong (exit $($sysRes.ExitCode)), tiep tuc thu cai..."
}

# Auto-clean legacy plugin (local.antigravity-live-explorer) to avoid duplicate panels in Orca
$legacyPlugin = $installedPlugins | Where-Object { $_.pluginKey -eq $LEGACY_PLUGIN_KEY } | Select-Object -First 1
if ($legacyPlugin) {
  Write-Warn "Phat hien phien ban cu ($LEGACY_PLUGIN_KEY) -> dang tu dong go bo de tranh trung lap..."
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
    Write-Warn 'Phat hien ban cai chuan dang ton tai -> go ban cu truoc khi chuyen sang --dev...'
    $null = Invoke-OrcaRaw $orcaCli @('plugin', 'uninstall', $PLUGIN_KEY)
  } elseif (-not $ModeDev -and $existingPlugin.isDev) {
    Write-Warn 'Phat hien ban --dev dang ton tai -> go ban --dev truoc khi cai ban chuan...'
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
    $installTarget = $stageDir
  }

  $actionArgs = if ($ModeDev) { @('plugin', 'dev', 'load', $installTarget, '--json') } else { @('plugin', 'install', $installTarget, '--json') }
  $initialArgs = if (-not [string]::IsNullOrWhiteSpace($ExplicitApprove)) { $actionArgs + @('--approve', $ExplicitApprove) } else { $actionArgs }
  $modeLabel = if ($ModeDev) { 'Che do Dev (dev load)' } else { 'Che do Chuan (install)' }
  Write-Step "Buoc 4/5: Dang cai dat plugin [$modeLabel]..."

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
    Write-Host '  ORCA YEU CAU XAC NHAN CAP QUYEN CHO PLUGIN (TRUSTED-WORKER)' -ForegroundColor Yellow
    Write-Host '--------------------------------------------------------------' -ForegroundColor Yellow
    if ($errJson -and $errJson.error -and $errJson.error.data -and $errJson.error.data.grants) {
      $grants = $errJson.error.data.grants
      if ($grants.executionDescription) {
        Write-Host "  * Thuc thi: $($grants.executionDescription)"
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
      Write-Err 'Khong trich xuat duoc ma approval fingerprint tu Orca.'
      exit 1
    }

    $confirm = Read-Host 'Ban co dong y cap cac quyen tren va cai dat plugin vao Orca? [Y/n]'
    if ($confirm -match '^(?i)(n|no)$') {
      Write-Warn 'Da huy cai dat theo yeu cau. Khong co thay doi nao duoc ghi.'
      exit 0
    }

    Write-Step 'Dang xac nhan quyen & hoan tat cai dat...'
    $approveArgs = $actionArgs + @('--approve', $fingerprint)
    $instRes = Invoke-OrcaRaw $orcaCli $approveArgs
  }

  if ($instRes.ExitCode -ne 0) {
    Write-Err "Cai dat plugin that bai (exit $($instRes.ExitCode)):"
    Write-Host $instRes.Output
    exit $instRes.ExitCode
  }
} finally {
  if ($stageDir -and (Test-Path -LiteralPath $stageDir)) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Write-Ok "Da cai dat thanh cong $PLUGIN_KEY vao Orca IDE!"

# Step 6: Open plugin panel in Orca right sidebar
Write-Step 'Buoc 5/5: Dang mo panel Agent Live trong Orca...'
$openRes = Invoke-OrcaRaw $orcaCli @('plugin', 'open', $PLUGIN_KEY, '--panel', $PANEL_ID)
if ($openRes.ExitCode -eq 0) {
  Write-Ok 'Panel "Agent Live" da duoc mo san o thanh ben phai Orca.'
} else {
  Write-Warn 'Plugin da cai xong. Hay mo 1 workspace trong Orca va chon tab "Agent Live" o sidebar ben phai.'
}

Write-Host ''
Write-Ok 'HOAN TAT CAI DAT! Ban co the dong cua so nay.'
exit 0

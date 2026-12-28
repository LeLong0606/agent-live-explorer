#!/usr/bin/env bash
# Agent Live Explorer - Automated macOS / Linux Installer for Orca IDE
# Pure POSIX/Bash (no jq, python, or Node.js required when dist/ exists)

set -euo pipefail

PLUGIN_KEY="local.agent-live-explorer"
LEGACY_PLUGIN_KEY="local.antigravity-live-explorer"
PANEL_ID="live-explorer"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MODE_DEV=0
MODE_UNINSTALL=0
MODE_CHECK_ONLY=0
CUSTOM_ORCA_PATH=""
EXPLICIT_APPROVE=""

show_usage() {
  cat <<'EOF'

Agent Live Explorer - Orca IDE Auto-Installer (macOS / Linux)
===================================================================

Usage:
  ./install.sh                     Install into Orca (recommended - safe to delete extracted folder)
  ./install.sh --dev               Load in developer mode (links directly to this source folder)
  ./install.sh --uninstall         Uninstall the plugin from Orca
  ./install.sh --check-only        Scan for Orca and verify environment without making changes
  ./install.sh --orca-path <path>  Specify custom path to orca binary or Orca.app
  ./install.sh --help              Show this help message

EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dev) MODE_DEV=1 ;;
    --uninstall) MODE_UNINSTALL=1 ;;
    --check-only) MODE_CHECK_ONLY=1 ;;
    --orca-path)
      if [[ $# -lt 2 ]]; then
        err "Missing value for --orca-path"
        exit 1
      fi
      shift
      CUSTOM_ORCA_PATH="${1:-}"
      ;;
    --orca-path=*)
      CUSTOM_ORCA_PATH="${1#*=}"
      ;;
    --approve)
      if [[ $# -lt 2 ]]; then
        err "Missing value for --approve"
        exit 1
      fi
      shift
      EXPLICIT_APPROVE="${1:-}"
      ;;
    --approve=*)
      EXPLICIT_APPROVE="${1#*=}"
      ;;
    -h|--help)
      show_usage
      exit 0
      ;;
    *)
      echo "[WARN] Ignoring unrecognized argument: $1"
      ;;
  esac
  shift
done

USE_COLOR=0
if [[ -t 1 && -z "${NO_COLOR:-}" && "${TERM:-}" != "dumb" ]]; then
  USE_COLOR=1
  C0=$'\033[0m' CB=$'\033[1m' CD=$'\033[2m'
  CG=$'\033[32m' CY=$'\033[33m' CR=$'\033[31m' CC=$'\033[36m' CW=$'\033[37m'
else
  C0='' CB='' CD='' CG='' CY='' CR='' CC='' CW=''
fi

USE_UNICODE=0
if [[ "$USE_COLOR" -eq 1 ]]; then
  LOCALE_STR="${LC_ALL:-${LC_CTYPE:-${LANG:-}}}"
  if [[ "$LOCALE_STR" == *"UTF-8"* || "$LOCALE_STR" == *"utf8"* ]]; then
    USE_UNICODE=1
  fi
fi

if [[ "$USE_UNICODE" -eq 1 ]]; then
  BTL=$'\xe2\x95\xad' BTR=$'\xe2\x95\xae' BBL=$'\xe2\x95\xb0' BBR=$'\xe2\x95\xaf'
  BH=$'\xe2\x94\x80'  BV=$'\xe2\x94\x82'  BML=$'\xe2\x94\x9c' BMR=$'\xe2\x94\xa4'
  BAR_FULL=$'\xe2\x96\x88' BAR_EMPTY=$'\xe2\x96\x91'
  BULLET=$'\xe2\x97\x8f' ARROW=$'\xe2\x96\xb8'
else
  BTL='+' BTR='+' BBL='+' BBR='+'
  BH='-'  BV='|' BML='+' BMR='+'
  BAR_FULL='#' BAR_EMPTY='.'
  BULLET='*' ARROW='>'
fi

BOX_W=72
START_TS="$(date +%s 2>/dev/null || echo 0)"

repeat_char() {
  local ch="$1" count="$2" out=""
  local i=0
  while (( i < count )); do
    out="${out}${ch}"
    i=$((i + 1))
  done
  printf '%s' "$out"
}

info() { printf '  %s[..]%s  %s\n' "$CC" "$C0" "$*"; }
ok()   { printf '  %s[OK]%s  %s\n' "$CG" "$C0" "$*"; }
warn() { printf '  %s[!!]%s  %s\n' "$CY" "$C0" "$*"; }
err()  { printf '  %s[ERR]%s %s\n' "$CR" "$C0" "$*" >&2; }

box_top() {
  local title="$1" bcolor="$2" tcolor="${3:-$CB}"
  if [[ -z "$title" ]]; then
    printf '  %s%s%s%s%s\n' "$bcolor" "$BTL" "$(repeat_char "$BH" "$BOX_W")" "$BTR" "$C0"
    return
  fi
  local label=" $title "
  local rem=$(( BOX_W - 1 - ${#label} ))
  (( rem < 1 )) && rem=1
  printf '  %s%s%s%s%s%s%s%s%s\n' \
    "$bcolor" "$BTL" "$BH" "$tcolor" "$label" "$bcolor" "$(repeat_char "$BH" "$rem")" "$BTR" "$C0"
}

box_divider() {
  local title="$1" bcolor="$2" tcolor="${3:-$CB}"
  if [[ -z "$title" ]]; then
    printf '  %s%s%s%s%s\n' "$bcolor" "$BML" "$(repeat_char "$BH" "$BOX_W")" "$BMR" "$C0"
    return
  fi
  local label=" $title "
  local rem=$(( BOX_W - 1 - ${#label} ))
  (( rem < 1 )) && rem=1
  printf '  %s%s%s%s%s%s%s%s%s\n' \
    "$bcolor" "$BML" "$BH" "$tcolor" "$label" "$bcolor" "$(repeat_char "$BH" "$rem")" "$BMR" "$C0"
}

box_bottom() {
  local bcolor="$1"
  printf '  %s%s%s%s%s\n' "$bcolor" "$BBL" "$(repeat_char "$BH" "$BOX_W")" "$BBR" "$C0"
}

box_row() {
  local bcolor="$1" tcolor="$2" text="$3"
  local inner_max=$(( BOX_W - 4 ))
  local rem="$text"
  while :; do
    local chunk=""
    if (( ${#rem} <= inner_max )); then
      chunk="$rem"
      rem=""
    else
      chunk="${rem:0:inner_max}"
      rem="${rem:inner_max}"
    fi
    local pad_len=$(( inner_max - ${#chunk} ))
    printf '  %s%s%s  %s%s%s%s  %s%s%s\n' \
      "$bcolor" "$BV" "$C0" "$tcolor" "$chunk" "$C0" "$(repeat_char ' ' "$pad_len")" "$bcolor" "$BV" "$C0"
    [[ -z "$rem" ]] && break
  done
}

box_row_glyph() {
  local bcolor="$1" gcolor="$2" glyph="$3" tcolor="$4" ascii_text="$5"
  local inner_max=$(( BOX_W - 6 ))
  local chunk="${ascii_text:0:inner_max}"
  local pad_len=$(( inner_max - ${#chunk} ))
  printf '  %s%s%s  %s%s%s %s%s%s%s  %s%s%s\n' \
    "$bcolor" "$BV" "$C0" "$gcolor" "$glyph" "$C0" "$tcolor" "$chunk" "$C0" "$(repeat_char ' ' "$pad_len")" "$bcolor" "$BV" "$C0"
}

box_kv() {
  local bcolor="$1" vcolor="$2" key="$3" val="$4"
  local kpad
  printf -v kpad '%-10s : ' "$key"
  local inner_max=$(( BOX_W - 4 ))
  local val_max=$(( inner_max - ${#kpad} ))
  (( val_max < 10 )) && val_max=10
  local rem="$val" first=1
  while :; do
    local lead=""
    if (( first == 1 )); then
      lead="$kpad"
      first=0
    else
      lead="$(repeat_char ' ' "${#kpad}")"
    fi
    local chunk=""
    if (( ${#rem} <= val_max )); then
      chunk="$rem"
      rem=""
    else
      chunk="${rem:0:val_max}"
      rem="${rem:val_max}"
    fi
    local pad_len=$(( inner_max - ${#lead} - ${#chunk} ))
    printf '  %s%s%s  %s%s%s%s%s%s  %s%s%s\n' \
      "$bcolor" "$BV" "$C0" "$CD" "$lead" "$vcolor" "$chunk" "$C0" "$(repeat_char ' ' "$pad_len")" "$bcolor" "$BV" "$C0"
    [[ -z "$rem" ]] && break
  done
}

step_bar() {
  local step="$1" total="$2" stage="$3" msg="$4"
  local slots=10
  local filled=$(( (step * slots + total / 2) / total ))
  (( filled > slots )) && filled="$slots"
  local empty=$(( slots - filled ))
  local spadded
  printf -v spadded '%-11s' "$stage"
  printf '  %s[%s%s%s%s%s]%s %s%d/%d%s  %s%s%s %s\n' \
    "$CD" "$CC" "$(repeat_char "$BAR_FULL" "$filled")" "$CD" "$(repeat_char "$BAR_EMPTY" "$empty")" "$CD" "$C0" \
    "$CC" "$step" "$total" "$C0" "$CB" "$spadded" "$C0" "$msg"
}

VER="unknown"
if [[ -f "$REPO_DIR/orca-plugin.json" ]]; then
  VER="$(tr -d '\r' < "$REPO_DIR/orca-plugin.json" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  VER="${VER:-unknown}"
fi

DATA_DIR="${HOME}/.orca/plugin-data/agent-live-explorer"
ALE_BIN="$REPO_DIR/bin/ale-core"
if [[ -f "$ALE_BIN" ]]; then
  ENGINE_LABEL="ale-core (Rust Native)"
else
  ENGINE_LABEL="JS Fallback (bin/ale-core not bundled)"
fi
QUARANTINE_STATUS="n/a"

print_card() {
  local title="$1" color="$2"
  shift 2
  printf '\n'
  box_top "$title" "$color" "$color"
  for line in "$@"; do
    box_row "$color" "$C0" "$line"
  done
  box_bottom "$color"
  printf '\n'
}

resolve_orca_candidate() {
  local cand="$1"
  [[ -z "$cand" ]] && return 1
  if [[ -x "$cand" && -f "$cand" ]]; then
    echo "$cand"
    return 0
  fi
  if [[ -d "$cand" ]]; then
    local p
    for p in \
      "$cand/Contents/Resources/bin/orca" \
      "$cand/resources/bin/orca" \
      "$cand/bin/orca" \
      "$cand/orca"; do
      if [[ -x "$p" && -f "$p" ]]; then
        echo "$p"
        return 0
      fi
    done
  fi
  return 1
}

find_orca_cli() {
  if [[ -n "$CUSTOM_ORCA_PATH" ]]; then
    if resolve_orca_candidate "$CUSTOM_ORCA_PATH"; then
      return 0
    fi
    warn "orca binary not found at custom path: $CUSTOM_ORCA_PATH"
  fi

  if command -v orca >/dev/null 2>&1; then
    command -v orca
    return 0
  fi

  local p
  for p in \
    "/Applications/Orca.app/Contents/Resources/bin/orca" \
    "$HOME/Applications/Orca.app/Contents/Resources/bin/orca" \
    "/usr/local/bin/orca" \
    "/usr/bin/orca" \
    "/opt/orca/resources/bin/orca" \
    "/opt/Orca/resources/bin/orca" \
    "$HOME/.local/bin/orca"; do
    if [[ -x "$p" && -f "$p" ]]; then
      echo "$p"
      return 0
    fi
  done

  return 1
}

ensure_dist_ready() {
  if [[ ! -f "$REPO_DIR/orca-plugin.json" ]]; then
    err "orca-plugin.json not found in: $REPO_DIR"
    exit 1
  fi

  if [[ -f "$REPO_DIR/dist/worker.js" && -f "$REPO_DIR/dist/panel.html" ]]; then
    ok "Prebuilt dist/ bundle found (Node.js not required)."
    return 0
  fi

  if [[ "$MODE_CHECK_ONLY" -eq 1 ]]; then
    warn "Missing dist/ build artifacts (run npm install && npm run build)."
    return 0
  fi

  if ! command -v npm >/dev/null 2>&1; then
    err "dist/ is missing and Node.js/npm is not installed."
    echo "       Download a prebuilt release archive or install Node.js >= 20 and retry."
    exit 1
  fi

  info "dist/ bundle missing -> running npm install && npm run build..."
  (cd "$REPO_DIR" && npm install && npm run build)
  ok "Built dist/ bundle successfully."
}

ensure_orca_running() {
  local orca_bin="$1"
  if "$orca_bin" plugin list --json >/dev/null 2>&1; then
    return 0
  fi

  warn "Orca Desktop is not running. Attempting to launch Orca..."
  if [[ "$(uname -s)" == "Darwin" ]] && command -v open >/dev/null 2>&1; then
    open -a Orca >/dev/null 2>&1 || true
    info "Waiting for Orca Desktop runtime (up to 20s)..."
    local sec
    for sec in $(seq 1 20); do
      sleep 1
      if "$orca_bin" plugin list --json >/dev/null 2>&1; then
        ok "Orca Desktop ready after ${sec}s."
        return 0
      fi
    done
  fi

  err "Could not connect to the Orca Desktop runtime."
  echo "       Please open Orca Desktop first, then re-run ./install.sh."
  exit 1
}

detect_plugin_mode() {
  # Prints: "dev", "installed", or "none" for a given pluginKey
  local orca_bin="$1"
  local target_key="$2"
  local out
  out="$("$orca_bin" plugin list --json 2>/dev/null | tr '\n' ' ' || true)"
  if ! printf '%s' "$out" | grep -q "\"pluginKey\"[[:space:]]*:[[:space:]]*\"$target_key\""; then
    echo "none"
    return 0
  fi
  local tail_part
  tail_part="${out#*\"pluginKey\"}"
  while [[ -n "$tail_part" ]]; do
    if printf '%s' "$tail_part" | grep -qE "^[[:space:]]*:[[:space:]]*\"$target_key\""; then
      local chunk="${tail_part%%\"pluginKey\"*}"
      if printf '%s' "$chunk" | grep -q '"isDev"[[:space:]]*:[[:space:]]*true'; then
        echo "dev"
      else
        echo "installed"
      fi
      return 0
    fi
    if [[ "$tail_part" != *"\"pluginKey\""* ]]; then
      break
    fi
    tail_part="${tail_part#*\"pluginKey\"}"
  done
  echo "installed"
}

detect_existing_mode() {
  detect_plugin_mode "$1" "$PLUGIN_KEY"
}

MODE_TAG="Standard 1-Click"
if [[ "$MODE_DEV" -eq 1 ]]; then MODE_TAG="Developer --dev"; fi
if [[ "$MODE_UNINSTALL" -eq 1 ]]; then MODE_TAG="Uninstall"; fi
if [[ "$MODE_CHECK_ONLY" -eq 1 ]]; then MODE_TAG="Check-Only"; fi

printf '\n'
box_top "" "$CC" "$CC"
box_row "$CC" "${CB}${CC}" "AGENT LIVE EXPLORER  v${VER}  [${MODE_TAG}]"
box_row "$CC" "$CW" "Real-Time AI Agent Observatory for Orca IDE"
box_divider "" "$CC" "$CC"
box_kv "$CC" "$C0" "Engine" "$ENGINE_LABEL"
box_kv "$CC" "$C0" "Storage" "Redb + Tantivy Local Graph DB"
box_kv "$CC" "$CD" "Source" "$REPO_DIR"
if [[ "$MODE_UNINSTALL" -eq 0 ]]; then
  box_divider "CAPABILITIES" "$CC" "$CC"
  box_row_glyph "$CC" "$CC" "$BULLET" "$C0" "Live Worktree & Files  Real-time C/R/U/D badges & live diff"
  box_row_glyph "$CC" "$CC" "$BULLET" "$C0" "Multi-Agent Monitor    Antigravity, Claude Code & Codex CLI"
  box_row_glyph "$CC" "$CC" "$BULLET" "$C0" "Timeline & Graph DB    Redb + Tantivy logs & session recall"
  box_row_glyph "$CC" "$CC" "$BULLET" "$C0" "Context & Cost Ribbon  Window %, cache hits & model spend"
  box_divider "PRIVACY & LOCAL STORAGE" "$CC" "$CC"
  box_row_glyph "$CC" "$CG" "$ARROW" "$CD" "100% local-first | Zero telemetry | Secrets auto-masked"
  box_kv "$CC" "$CD" "Data Dir" "$DATA_DIR"
fi
box_bottom "$CC"
printf '\n'

step_bar 1 5 "Environment" "Scanning for Orca IDE installation..."
ORCA_BIN="$(find_orca_cli || true)"

if [[ -z "$ORCA_BIN" && "$MODE_CHECK_ONLY" -eq 0 ]]; then
  warn "Could not auto-detect Orca IDE."
  read -r -p "Paste the path to the orca binary or Orca.app (press Enter to cancel): " manual_path
  if [[ -n "$manual_path" ]]; then
    ORCA_BIN="$(resolve_orca_candidate "$manual_path" || true)"
  fi
fi

if [[ -z "$ORCA_BIN" ]]; then
  print_card "ORCA IDE NOT FOUND" "$CR" \
    "Problem : Could not locate Orca CLI on this machine." \
    "Fix 1   : Install Orca IDE from https://orca.dev" \
    "Fix 2   : Re-run with: ./install.sh --orca-path /path/to/orca"
  exit 1
fi
ok "Found Orca CLI: $ORCA_BIN"

ensure_dist_ready

if [[ "$MODE_CHECK_ONLY" -eq 1 ]]; then
  RUNTIME_STATE="Not running (IPC unavailable)"
  if "$ORCA_BIN" plugin list --json >/dev/null 2>&1; then
    existing_state="$(detect_existing_mode "$ORCA_BIN")"
    RUNTIME_STATE="Active (plugin state: $existing_state)"
  fi
  printf '\n'
  box_top "ENVIRONMENT CHECK" "$CC" "$CC"
  box_kv "$CC" "$CB" "Version" "v$VER"
  box_kv "$CC" "$C0" "Orca CLI" "$ORCA_BIN"
  box_kv "$CC" "$C0" "Runtime" "$RUNTIME_STATE"
  box_kv "$CC" "$C0" "Engine" "$ENGINE_LABEL"
  box_kv "$CC" "$C0" "Data Dir" "$DATA_DIR"
  box_bottom "$CC"
  printf '\n'
  ok "Check-only completed."
  exit 0
fi

step_bar 2 5 "Runtime" "Checking Orca Desktop runtime..."
ensure_orca_running "$ORCA_BIN"
EXISTING_MODE="$(detect_existing_mode "$ORCA_BIN")"

if [[ "$MODE_UNINSTALL" -eq 1 ]]; then
  info "Uninstalling $PLUGIN_KEY..."
  if [[ "$EXISTING_MODE" == "none" ]]; then
    warn "Plugin $PLUGIN_KEY is not currently installed in Orca."
    exit 0
  elif [[ "$EXISTING_MODE" == "dev" ]]; then
    "$ORCA_BIN" plugin dev unload "$REPO_DIR"
  else
    "$ORCA_BIN" plugin uninstall "$PLUGIN_KEY"
  fi
  print_card "UNINSTALLED" "$CY" \
    "Plugin   : $PLUGIN_KEY removed from Orca" \
    "Data Dir : $DATA_DIR" \
    "Note     : Your local Graph DB (Redb + Tantivy), logs, and cost history were preserved." \
    "Cleanup  : rm -rf \"$DATA_DIR\" (to wipe)"
  exit 0
fi

step_bar 3 5 "Validate" "Validating manifest & enabling plugin system..."
"$ORCA_BIN" plugin validate "$REPO_DIR"
ok "Manifest orca-plugin.json is valid."
"$ORCA_BIN" plugin system on >/dev/null 2>&1 || warn "Could not enable plugin system automatically; continuing..."

LEGACY_MODE="$(detect_plugin_mode "$ORCA_BIN" "$LEGACY_PLUGIN_KEY")"
if [[ "$LEGACY_MODE" == "dev" ]]; then
  warn "Detected legacy plugin ($LEGACY_PLUGIN_KEY) in --dev mode -> removing automatically..."
  "$ORCA_BIN" plugin dev unload "$REPO_DIR" >/dev/null 2>&1 || true
elif [[ "$LEGACY_MODE" == "installed" ]]; then
  warn "Detected legacy plugin ($LEGACY_PLUGIN_KEY) -> removing automatically..."
  "$ORCA_BIN" plugin uninstall "$LEGACY_PLUGIN_KEY" >/dev/null 2>&1 || true
fi

if [[ "$MODE_DEV" -eq 1 && "$EXISTING_MODE" == "installed" ]]; then
  warn "Existing standard install detected -> removing before switching to --dev..."
  "$ORCA_BIN" plugin uninstall "$PLUGIN_KEY" >/dev/null 2>&1 || true
elif [[ "$MODE_DEV" -eq 0 && "$EXISTING_MODE" == "dev" ]]; then
  warn "Existing --dev load detected -> unloading before standard install..."
  "$ORCA_BIN" plugin dev unload "$REPO_DIR" >/dev/null 2>&1 || true
fi

STAGE_DIR=""
cleanup_stage() {
  if [[ -n "$STAGE_DIR" && -d "$STAGE_DIR" ]]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup_stage EXIT

if [[ "$MODE_DEV" -eq 1 ]]; then
  step_bar 4 5 "Install" "Installing plugin [Developer mode (dev load)]..."
  if [[ "$(uname -s)" == "Darwin" ]]; then QUARANTINE_STATUS="skipped (--dev)"; fi
  CMD_ARGS=("plugin" "dev" "load" "$REPO_DIR")
else
  # Stage minimal runtime files (orca-plugin.json + package.json + dist/) so node_modules/ never hits Orca's 2000-entry limit
  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-live-explorer-stage.XXXXXX")"
  cp "$REPO_DIR/orca-plugin.json" "$STAGE_DIR/"
  if [[ -f "$REPO_DIR/package.json" ]]; then
    cp "$REPO_DIR/package.json" "$STAGE_DIR/"
  fi
  cp -R "$REPO_DIR/dist" "$STAGE_DIR/dist"
  if [[ -f "$STAGE_DIR/dist/bin/ale-core" ]]; then
    chmod +x "$STAGE_DIR/dist/bin/ale-core" || true
  fi
  if [[ -d "$REPO_DIR/bin" ]]; then
    cp -R "$REPO_DIR/bin" "$STAGE_DIR/bin"
    if [[ -f "$STAGE_DIR/bin/ale-core" ]]; then
      chmod +x "$STAGE_DIR/bin/ale-core" || true
    fi
  fi
  if [[ "$(uname -s)" == "Darwin" ]]; then
    if xattr -dr com.apple.quarantine "$STAGE_DIR" 2>/dev/null; then
      QUARANTINE_STATUS="cleared"
    else
      QUARANTINE_STATUS="failed (run xattr manually if blocked)"
    fi
  fi
  step_bar 4 5 "Install" "Installing plugin [Standard mode (install)]..."
  CMD_ARGS=("plugin" "install" "$STAGE_DIR")
fi

INITIAL_ARGS=("${CMD_ARGS[@]}")
if [[ -n "$EXPLICIT_APPROVE" ]]; then
  INITIAL_ARGS+=("--approve" "$EXPLICIT_APPROVE")
fi

set +e
OUT="$("$ORCA_BIN" "${INITIAL_ARGS[@]}" 2>&1)"
CODE=$?
set -e

if [[ "$CODE" -eq 3 ]]; then
  printf '\n'
  box_top "ORCA PERMISSION APPROVAL REQUIRED (TRUSTED-WORKER)" "$CY" "$CY"
  box_row "$CY" "$C0" "Why: Runs the local Rust sidecar to watch your workspace"
  box_row "$CY" "$C0" "and read local agent transcripts. Zero external uploads."
  box_divider "GRANTED CAPABILITIES" "$CY" "$CY"
  while IFS= read -r grant_line; do
    [[ -n "$grant_line" ]] && box_row "$CY" "$C0" "$grant_line"
  done <<< "$OUT"
  box_bottom "$CY"
  printf '\n'

  FINGERPRINT="$(printf '%s\n' "$OUT" | grep -oE 'ap1-[0-9a-f]+' | head -n 1 || true)"
  if [[ -z "$FINGERPRINT" ]]; then
    err "Could not extract approval fingerprint from Orca output."
    exit 1
  fi

  read -r -p "Approve these permissions and install the plugin into Orca? [Y/n]: " confirm
  if [[ "$confirm" =~ ^[Nn]([Oo])?$ ]]; then
    warn "Installation cancelled. No changes were made."
    exit 0
  fi

  info "Approving permissions and completing installation..."
  "$ORCA_BIN" "${CMD_ARGS[@]}" --approve "$FINGERPRINT"
elif [[ "$CODE" -ne 0 ]]; then
  err "Plugin installation failed (exit $CODE):"
  printf '%s\n' "$OUT" >&2
  exit "$CODE"
fi

ok "Successfully installed $PLUGIN_KEY into Orca IDE!"

if [[ -x "$REPO_DIR/bin/ale-core" ]]; then
  "$REPO_DIR/bin/ale-core" --clean-legacy-data >/dev/null 2>&1 || true
fi

step_bar 5 5 "Verify" "Opening the Agent Live panel in Orca..."
if "$ORCA_BIN" plugin open "$PLUGIN_KEY" --panel "$PANEL_ID" >/dev/null 2>&1; then
  ok 'Panel "Agent Live" is now open in the Orca right sidebar.'
else
  warn 'Plugin installed. Open any workspace in Orca and select the "Agent Live" tab in the right sidebar.'
fi

END_TS="$(date +%s 2>/dev/null || echo "$START_TS")"
ELAPSED_SEC=$(( END_TS - START_TS ))

printf '\n'
box_top "INSTALLED SUCCESSFULLY (${ELAPSED_SEC}s)" "$CG" "$CG"
box_kv "$CG" "${CB}" "Version" "v$VER ($MODE_TAG)"
box_kv "$CG" "$C0" "Plugin" "$PLUGIN_KEY"
box_kv "$CG" "$C0" "Engine" "$ENGINE_LABEL"
box_kv "$CG" "$C0" "Quarantine" "$QUARANTINE_STATUS"
box_kv "$CG" "$C0" "Data Dir" "$DATA_DIR"
box_row_glyph "$CG" "$CG" "$ARROW" "$CD" "Local data & logs are preserved across reinstalls."
box_divider "QUICK START" "$CG" "$CG"
box_row "$CG" "$C0" "1. Open Orca IDE -> Right Sidebar -> Agent Live"
box_row "$CG" "$C0" "2. Switch tabs: Files (tree) | Agents (diffs) | Timeline (logs)"
box_row "$CG" "$C0" "3. Right-click any file for Diff, Reveal, Copy Path, or Guard"
box_bottom "$CG"
printf '\n'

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
      shift
      CUSTOM_ORCA_PATH="${1:-}"
      ;;
    --orca-path=*)
      CUSTOM_ORCA_PATH="${1#*=}"
      ;;
    --approve)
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

info() { echo "[INFO] $*"; }
ok()   { echo "[OK]   $*"; }
warn() { echo "[WARN] $*"; }
err()  { echo "[ERR]  $*" >&2; }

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

echo ""
echo "=============================================================="
echo "  Agent Live Explorer - Orca IDE Auto-Installer"
echo "=============================================================="
echo "Plugin directory: $REPO_DIR"
echo ""

info "Step 1/5: Scanning for Orca IDE installation..."
ORCA_BIN="$(find_orca_cli || true)"

if [[ -z "$ORCA_BIN" && "$MODE_CHECK_ONLY" -eq 0 ]]; then
  warn "Could not auto-detect Orca IDE."
  read -r -p "Paste the path to the orca binary or Orca.app (press Enter to cancel): " manual_path
  if [[ -n "$manual_path" ]]; then
    ORCA_BIN="$(resolve_orca_candidate "$manual_path" || true)"
  fi
fi

if [[ -z "$ORCA_BIN" ]]; then
  err "Orca IDE was not found on this machine."
  echo "       Install Orca IDE from: https://orca.dev"
  echo "       Or re-run with: ./install.sh --orca-path /path/to/orca"
  exit 1
fi
ok "Found Orca CLI: $ORCA_BIN"

ensure_dist_ready

if [[ "$MODE_CHECK_ONLY" -eq 1 ]]; then
  if "$ORCA_BIN" plugin list --json >/dev/null 2>&1; then
    existing_state="$(detect_existing_mode "$ORCA_BIN")"
    ok "Orca Runtime is active. Current plugin state: $existing_state."
  else
    warn "Orca Desktop is not running."
  fi
  ok "Check-only completed."
  exit 0
fi

info "Step 2/5: Checking Orca Desktop runtime..."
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
  ok "Uninstalled $PLUGIN_KEY from Orca."
  exit 0
fi

info "Step 3/5: Validating manifest & enabling Orca plugin system..."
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
  info "Step 4/5: Installing plugin [Developer mode (dev load)]..."
  CMD_ARGS=("plugin" "dev" "load" "$REPO_DIR")
else
  # Stage minimal runtime files (orca-plugin.json + package.json + dist/) so node_modules/ never hits Orca's 2000-entry limit
  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-live-explorer-stage.XXXXXX")"
  cp "$REPO_DIR/orca-plugin.json" "$STAGE_DIR/"
  if [[ -f "$REPO_DIR/package.json" ]]; then
    cp "$REPO_DIR/package.json" "$STAGE_DIR/"
  fi
  cp -R "$REPO_DIR/dist" "$STAGE_DIR/dist"
  if [[ -d "$REPO_DIR/bin" ]]; then
    cp -R "$REPO_DIR/bin" "$STAGE_DIR/bin"
    if [[ -f "$STAGE_DIR/bin/ale-core" ]]; then
      chmod +x "$STAGE_DIR/bin/ale-core" || true
    fi
  fi
  if [[ "$(uname -s)" == "Darwin" ]]; then
    xattr -dr com.apple.quarantine "$STAGE_DIR" 2>/dev/null || true
  fi
  info "Step 4/5: Installing plugin [Standard mode (install)]..."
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
  echo ""
  echo "--------------------------------------------------------------"
  echo "  ORCA REQUIRES APPROVAL FOR THIS PLUGIN (TRUSTED-WORKER)"
  echo "--------------------------------------------------------------"
  printf '%s\n' "$OUT"
  echo "--------------------------------------------------------------"
  echo ""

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

info "Step 5/5: Opening the Agent Live panel in Orca..."
if "$ORCA_BIN" plugin open "$PLUGIN_KEY" --panel "$PANEL_ID" >/dev/null 2>&1; then
  ok 'Panel "Agent Live" is now open in the Orca right sidebar.'
else
  warn 'Plugin installed. Open any workspace in Orca and select the "Agent Live" tab in the right sidebar.'
fi

echo ""
ok "INSTALLATION COMPLETE!"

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

Cach dung:
  ./install.sh                     Cai dat chuan vao Orca (khuyen dung - xoa thu muc tai ve van chay)
  ./install.sh --dev               Cai che do Dev (lien ket truc tiep thu muc source)
  ./install.sh --uninstall         Go cai dat plugin khoi Orca
  ./install.sh --check-only        Chi quet tim Orca va kiem tra moi truong (khong cai dat)
  ./install.sh --orca-path <path>  Chi dinh thu cong duong dan binary orca / Orca.app
  ./install.sh --help              Hien huong dan nay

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
      echo "[WARN] Bo qua tham so khong xac dinh: $1"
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
    warn "Khong tim thay binary orca tai: $CUSTOM_ORCA_PATH"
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
    err "Khong tim thay orca-plugin.json tai: $REPO_DIR"
    exit 1
  fi

  if [[ -f "$REPO_DIR/dist/worker.js" && -f "$REPO_DIR/dist/panel.html" ]]; then
    ok "Da co san ban build dist/ (khong can Node.js)."
    return 0
  fi

  if [[ "$MODE_CHECK_ONLY" -eq 1 ]]; then
    warn "Thieu thu muc dist/ (can chay npm install && npm run build)."
    return 0
  fi

  if ! command -v npm >/dev/null 2>&1; then
    err "Khong co dist/ va may chua cai Node.js/npm."
    echo "       Hay tai ban release co san dist/ hoac cai Node.js >= 20 roi chay lai."
    exit 1
  fi

  info "Chua thay dist/ -> chay npm install && npm run build..."
  (cd "$REPO_DIR" && npm install && npm run build)
  ok "Da build xong dist/."
}

ensure_orca_running() {
  local orca_bin="$1"
  if "$orca_bin" plugin list --json >/dev/null 2>&1; then
    return 0
  fi

  warn "Orca Desktop chua chay. Dang thu khoi dong Orca..."
  if [[ "$(uname -s)" == "Darwin" ]] && command -v open >/dev/null 2>&1; then
    open -a Orca >/dev/null 2>&1 || true
    info "Dang cho Orca Desktop san sang (toi da 20 giay)..."
    local sec
    for sec in $(seq 1 20); do
      sleep 1
      if "$orca_bin" plugin list --json >/dev/null 2>&1; then
        ok "Orca Desktop da san sang sau ${sec}s."
        return 0
      fi
    done
  fi

  err "Khong ket noi duoc toi Orca Desktop runtime."
  echo "       Hay mo ung dung Orca Desktop truoc, sau do chay lai ./install.sh."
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
echo "Thu muc plugin: $REPO_DIR"
echo ""

info "Buoc 1/5: Dang quet tim Orca IDE tren may..."
ORCA_BIN="$(find_orca_cli || true)"

if [[ -z "$ORCA_BIN" && "$MODE_CHECK_ONLY" -eq 0 ]]; then
  warn "Khong tu dong tim thay Orca IDE."
  read -r -p "Dan duong dan binary orca hoac Orca.app (nhan Enter de huy): " manual_path
  if [[ -n "$manual_path" ]]; then
    ORCA_BIN="$(resolve_orca_candidate "$manual_path" || true)"
  fi
fi

if [[ -z "$ORCA_BIN" ]]; then
  err "Khong tim thay Orca IDE tren may nay."
  echo "       Tai Orca IDE tai: https://orca.dev"
  echo "       Hoac chay lai voi: ./install.sh --orca-path /path/to/orca"
  exit 1
fi
ok "Tim thay Orca CLI: $ORCA_BIN"

ensure_dist_ready

if [[ "$MODE_CHECK_ONLY" -eq 1 ]]; then
  if "$ORCA_BIN" plugin list --json >/dev/null 2>&1; then
    existing_state="$(detect_existing_mode "$ORCA_BIN")"
    ok "Orca Runtime dang chay. Trang thai plugin hien tai: $existing_state."
  else
    warn "Orca Desktop chua mo."
  fi
  ok "Check-only hoan tat."
  exit 0
fi

info "Buoc 2/5: Dang kiem tra Orca Desktop runtime..."
ensure_orca_running "$ORCA_BIN"
EXISTING_MODE="$(detect_existing_mode "$ORCA_BIN")"

if [[ "$MODE_UNINSTALL" -eq 1 ]]; then
  info "Dang go cai dat $PLUGIN_KEY..."
  if [[ "$EXISTING_MODE" == "none" ]]; then
    warn "Plugin $PLUGIN_KEY chua duoc cai dat trong Orca."
    exit 0
  elif [[ "$EXISTING_MODE" == "dev" ]]; then
    "$ORCA_BIN" plugin dev unload "$REPO_DIR"
  else
    "$ORCA_BIN" plugin uninstall "$PLUGIN_KEY"
  fi
  ok "Da go sach plugin $PLUGIN_KEY khoi Orca."
  exit 0
fi

info "Buoc 3/5: Kiem tra hop le manifest & bat he thong plugin Orca..."
"$ORCA_BIN" plugin validate "$REPO_DIR"
ok "Manifest orca-plugin.json hop le."
"$ORCA_BIN" plugin system on >/dev/null 2>&1 || warn "Khong bat duoc plugin system tu dong, tiep tuc thu cai..."

LEGACY_MODE="$(detect_plugin_mode "$ORCA_BIN" "$LEGACY_PLUGIN_KEY")"
if [[ "$LEGACY_MODE" == "dev" ]]; then
  warn "Phat hien phien ban cu ($LEGACY_PLUGIN_KEY) che do --dev -> dang tu dong go bo..."
  "$ORCA_BIN" plugin dev unload "$REPO_DIR" >/dev/null 2>&1 || true
elif [[ "$LEGACY_MODE" == "installed" ]]; then
  warn "Phat hien phien ban cu ($LEGACY_PLUGIN_KEY) -> dang tu dong go bo..."
  "$ORCA_BIN" plugin uninstall "$LEGACY_PLUGIN_KEY" >/dev/null 2>&1 || true
fi

if [[ "$MODE_DEV" -eq 1 && "$EXISTING_MODE" == "installed" ]]; then
  warn "Phat hien ban cai chuan -> go ban cu truoc khi chuyen sang --dev..."
  "$ORCA_BIN" plugin uninstall "$PLUGIN_KEY" >/dev/null 2>&1 || true
elif [[ "$MODE_DEV" -eq 0 && "$EXISTING_MODE" == "dev" ]]; then
  warn "Phat hien ban --dev -> go ban --dev truoc khi cai ban chuan..."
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
  info "Buoc 4/5: Dang cai dat plugin [Che do Dev (dev load)]..."
  CMD_ARGS=("plugin" "dev" "load" "$REPO_DIR")
else
  # Stage minimal runtime files (orca-plugin.json + package.json + dist/) so node_modules/ never hits Orca's 2000-entry limit
  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-live-explorer-stage.XXXXXX")"
  cp "$REPO_DIR/orca-plugin.json" "$STAGE_DIR/"
  if [[ -f "$REPO_DIR/package.json" ]]; then
    cp "$REPO_DIR/package.json" "$STAGE_DIR/"
  fi
  cp -R "$REPO_DIR/dist" "$STAGE_DIR/dist"
  info "Buoc 4/5: Dang cai dat plugin [Che do Chuan (install)]..."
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
  echo "  ORCA YEU CAU XAC NHAN CAP QUYEN CHO PLUGIN (TRUSTED-WORKER)"
  echo "--------------------------------------------------------------"
  printf '%s\n' "$OUT"
  echo "--------------------------------------------------------------"
  echo ""

  FINGERPRINT="$(printf '%s\n' "$OUT" | grep -oE 'ap1-[0-9a-f]+' | head -n 1 || true)"
  if [[ -z "$FINGERPRINT" ]]; then
    err "Khong trich xuat duoc ma approval fingerprint tu Orca."
    exit 1
  fi

  read -r -p "Ban co dong y cap cac quyen tren va cai dat plugin vao Orca? [Y/n]: " confirm
  if [[ "$confirm" =~ ^[Nn]([Oo])?$ ]]; then
    warn "Da huy cai dat theo yeu cau. Khong co thay doi nao duoc ghi."
    exit 0
  fi

  info "Dang xac nhan quyen & hoan tat cai dat..."
  "$ORCA_BIN" "${CMD_ARGS[@]}" --approve "$FINGERPRINT"
elif [[ "$CODE" -ne 0 ]]; then
  err "Cai dat plugin that bai (exit $CODE):"
  printf '%s\n' "$OUT" >&2
  exit "$CODE"
fi

ok "Da cai dat thanh cong $PLUGIN_KEY vao Orca IDE!"

info "Buoc 5/5: Dang mo panel Agent Live trong Orca..."
if "$ORCA_BIN" plugin open "$PLUGIN_KEY" --panel "$PANEL_ID" >/dev/null 2>&1; then
  ok 'Panel "Agent Live" da duoc mo san o thanh ben phai Orca.'
else
  warn 'Plugin da cai xong. Hay mo 1 workspace trong Orca va chon tab "Agent Live" o sidebar ben phai.'
fi

echo ""
ok "HOAN TAT CAI DAT!"

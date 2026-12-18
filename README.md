# Agent Live Explorer

[![CI](https://github.com/LeLong0606/agent-live-explorer/actions/workflows/ci.yml/badge.svg)](https://github.com/LeLong0606/agent-live-explorer/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/LeLong0606/agent-live-explorer)](https://github.com/LeLong0606/agent-live-explorer/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Orca Plugin](https://img.shields.io/badge/Orca%20Plugin-Manifest%20v2-111827)](./orca-plugin.json)

A real-time file explorer, live code/diff stream, and multi-agent monitor for **Orca IDE** supporting **Antigravity CLI**, **Claude Code**, and **OpenAI Codex CLI** — including concurrent `1..N` subagents.

> **100% Local & Offline:** Zero telemetry, zero outbound network calls, automatic `.env*`/secret masking, and transparent `[Y/n]` permission approval. See [SECURITY.md](./SECURITY.md).

---

## Multi-CLI Compatibility Matrix

| Capability | Antigravity CLI | Claude Code | OpenAI Codex CLI |
| --- | --- | --- | --- |
| **Local Signal Sources** | `~/.gemini/antigravity-cli/brain/` + Orca Hooks | `~/.claude/projects/` + Orca Hooks | `~/.codex/sessions/YYYY/MM/DD/` + Orca Hooks |
| **Live CRUD File Tree (`C/R/U/D`) & Active Files Dock** | Full | Full (`Read`/`Edit`/`Write`/...) | Full (`apply_patch` Add/Update/Delete) |
| **Live Diff & Follow Code (`1..N` Agents)** | Full | Full | Full |
| **Model-Aware Context Window Formula** | `Input + Cache Read` (`1M`/`2M`) | `Input + Cache Read + Cache Create` (`200k`/`1M`) | `Input` (`cached` is subset, `200k`/`400k`) |
| **Reasoning / Thinking & Terminal Logs** | Full | Full (`thinking` + `Bash`) | Full (`agent_reasoning` + `shell_command`) |
| **Zero-Error When Uninstalled** | Silent (`0` errors) | Silent (`0` errors) | Silent (`0` errors) |

---

## Key Features

1. **`Files` Tab — Review Cockpit, Clean CRUD & Active Files Dock**
   * **Fixed Bottom Active Files Dock (Zero-CLS):** Vertically lists active files in real time with **`C` / `R` / `U` / `D` / `M`** badges, truncated parent paths, active agent attribution, and resizable height (`64px`–`50%`).
   * **Monochrome Orca-Native UI (Light & Dark Theme Parity):** Thin monochrome outline SVG icons (`1.4px`, `fill="none"`) and clean semantic CRUD highlights:
     * **`C` (Create):** Soft green tint + shimmer + `Create`.
     * **`R` (Read):** Soft blue tint + subtle `1.5px` scan line + `Read`.
     * **`U` (Update/Edit):** Soft terracotta tint + shimmer + `Edit`.
     * **`D` (Delete):** Soft red tint + strikethrough filename + `Del`.
   * **Review Cockpit (`Changed Only` + `+A -D` + `Copy Changed`):** Tracks `git status --porcelain` and `git diff --numstat` (watching `.git/HEAD` and `.git/index`), lets you filter modified files, copy relative/absolute paths (`Click` / `Shift+Click`), open directly in Orca Editor, or inspect diffs.
   * **Guarded Paths Protection:** Highlights sensitive files (`.env*`, `migrations/**`, `package.json`, `*.pem`, `*.key`) with red indicators and optional alerts.

2. **`Agents` Tab — Concurrent Multi-CLI & `1..N` Subagent Monitor**
   * Displays a dedicated **Follow Code** card per active agent with monochrome provider badges (`Antigravity` / `Claude` / `Codex`), model name, per-agent `Ctx/Max` telemetry, live status LED, reasoning summary, and latest terminal output.
   * **Lazy Shiki Syntax Highlighting:** Loads `github-light-default` / `github-dark-default` and 15 language grammars on demand, synced automatically with Orca's active theme.
   * **Auto-Follow & Safe 2-Step Git Revert:** Streams edits to the bottom, locks the current file when Follow is paused, and supports 2-step confirmed `git checkout` revert.

3. **`Timeline`, Quick Settings (`⚙`) & Model-Aware Context Ribbon**
   * **Model-Aware Context Window & Smart `/compact` Alert:** Automatically detects context ceilings by model family (`Gemini 2.0/2.5/3/4` = `1M`, `Gemini 1.5 Pro` = `2M`, `Claude` = `200k`/`1M`, `GPT-5/Codex` = `400k`), rendering compact `Ctx 302k/1M` with yellow/red milestone tick marks and detailed hover tooltips.
   * **Quick Settings Popover (`⚙`):** Toggle individual **`CLI Sources`** (`Antigravity` / `Claude Code` / `Codex`), switch `/compact` alerts (`Auto` or `200k / 350k / 450k / 750k`), override model max context (`Auto / 200k / 1M / 2M`), configure notifications, 2-note Web Audio chimes, and guarded paths.

---

## Installation

### Option 1: One-Command `npx` Install (Recommended — Node.js >= 18)

```bash
npx agent-live-explorer
```

Downloads the verified OS/architecture release bundle from [GitHub Releases](https://github.com/LeLong0606/agent-live-explorer/releases), checks its `SHA-256` digest, and runs the bundled Orca IDE installer. Supports `--check-only`, `--orca-path <path>`, `--uninstall`, and `--version <ver>`.

### Option 2: 1-Click Auto-Installer (No Node.js Required)

Download the latest clean release archive (`agent-live-explorer-vX.Y.Z.zip` or `.tar.gz`) from [GitHub Releases](https://github.com/LeLong0606/agent-live-explorer/releases), extract it, and run **one file**:

* **Windows:** Double-click **`install.bat`** (or run `install.bat` in PowerShell / CMD).
* **macOS / Linux:**
  ```bash
  chmod +x install.sh && ./install.sh
  ```

The installer automatically locates Orca IDE (`PATH`, standard installation directories, or Windows Registry), removes any legacy `local.antigravity-live-explorer` install, stages a minimal 27-entry runtime bundle (staying well under Orca's 2,000-entry limit), prints Orca's exact permission grants for your `[Y/n]` confirmation, installs the plugin, and opens the **Agent Live** panel.

#### Installer CLI Flags

| Flag (Windows / macOS / Linux) | Description |
| --- | --- |
| *(default, no flags)* | Standard install (`orca plugin install`) — safe to delete the extracted folder afterward. |
| `--dev` | Developer mode (`orca plugin dev load`) — links directly to the source directory with live reload. |
| `--uninstall` | Cleanly removes the plugin from Orca (auto-detects standard vs `--dev`). |
| `--check-only` | Scans for Orca IDE and checks environment readiness without modifying anything. |
| `--orca-path <path>` | Explicitly points to a custom Orca installation directory or CLI binary. |
| `--help` | Prints usage instructions. |

### Option 3: 1-Line Orca CLI Install

If `orca` is already in your `PATH`:

```bash
orca plugin install LeLong0606/agent-live-explorer
```

### Option 4: Manual Developer Setup

```bash
git clone https://github.com/LeLong0606/agent-live-explorer.git
cd agent-live-explorer
npm install
npm run build

# Validate manifest and load in dev mode
orca plugin validate .
orca plugin dev load .
orca plugin open local.agent-live-explorer --panel live-explorer
```

*(On first load, Orca prints an approval fingerprint and asks you to re-run with `--approve <fingerprint>` for `trusted-worker` permissions.)*

---

## Development & Testing

```bash
npm run typecheck   # Strict TypeScript check (works with or without .orca/types/)
npm run test        # Run Vitest unit, multi-provider, installer, and hygiene suites
npm run build       # Build dist/panel.html and dist/worker.js
npm run package     # Create clean release archive + SHA256SUMS.txt
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for architecture details and guidelines on adding new CLI provider adapters.

---

## Troubleshooting

* **Files do not highlight when an agent runs:** Ensure the workspace open in Orca matches your CLI's working directory and that the relevant provider is enabled under `⚙ -> CLI Sources`.
* **Panel tab does not appear:** Run `orca plugin list` to confirm `local.agent-live-explorer` is `running` and approved.
* **Custom Orca install directory:** Run `install.bat --orca-path "C:\Path\To\Orca"` (Windows) or `./install.sh --orca-path /path/to/orca` (macOS/Linux).

---

## Troubleshooting

- **`ORCA REQUIRES APPROVAL` during install:** Orca IDE requires explicit one-time user consent (`--approve <fingerprint>`) for every `trusted-worker` plugin. Press `Y` or `Enter` in the installer prompt to grant permissions — this is Orca's built-in security gate, not an error.
- **Empty tree or `EPERM` on macOS/Windows:** Click the **Refresh Tree** button in the Files toolbar. On macOS, if your project lives under `Desktop`, `Documents`, or `Downloads`, grant Orca IDE folder access in *System Settings → Privacy & Security → Files and Folders*.
- **Very large repositories:** The tree scanner uses breadth-first traversal capped at 4,000 items to keep IPC instant; active agent files and Git-changed files are always injected into the tree automatically.

---

## License

Released under the [MIT License](./LICENSE).

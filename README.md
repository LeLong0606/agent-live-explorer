# Agent Live Explorer

[![CI](https://github.com/LeLong0606/agent-live-explorer/actions/workflows/ci.yml/badge.svg)](https://github.com/LeLong0606/agent-live-explorer/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/LeLong0606/agent-live-explorer)](https://github.com/LeLong0606/agent-live-explorer/releases)
[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/License-PolyForm--Noncommercial--1.0.0-orange.svg)](./LICENSE)
[![Orca Plugin](https://img.shields.io/badge/Orca%20Plugin-Manifest%20v2-111827)](./orca-plugin.json)

A lightweight, real-time file explorer and workspace activity monitor for **Orca IDE** supporting **Antigravity CLI**, **Claude Code**, and **OpenAI Codex CLI** — powered by a native Rust sidecar (`ale-core`) and a clean single-view React panel.

> **100% Local & Offline:** Zero telemetry, zero outbound network calls, zero embedded database, automatic `.env*`/secret masking, and transparent `[Y/n]` permission approval. See [SECURITY.md](./SECURITY.md).

---

## Multi-CLI Compatibility Matrix

| Capability | Antigravity CLI | Claude Code | OpenAI Codex CLI |
| --- | --- | --- | --- |
| **Local Signal Sources** | `~/.gemini/antigravity-cli/brain/` + Orca Hooks | `~/.claude/projects/` + Orca Hooks | `~/.codex/sessions/YYYY/MM/DD/` + Orca Hooks |
| **Live CRUD File Tree (`C/R/U/D`) & Active Files Dock** | Full | Full (`Read`/`Edit`/`Write`/...) | Full (`apply_patch` Add/Update/Delete) |
| **Model-Aware Context Window Formula** | `Input + Cache Read` (`1M`/`2M`) | `Input + Cache Read + Cache Create` (`200k`/`1M`) | `Input` (`cached` is subset, `200k`/`400k`) |
| **Zero-Error When Uninstalled** | Silent (`0` errors) | Silent (`0` errors) | Silent (`0` errors) |

---

## Key Features

* **Single-View Live File Tree (`LiveFileTree`):**
  * **Monochrome Orca-Native UI (Light & Dark Theme Parity):** Thin monochrome outline SVG icons and clean semantic CRUD highlights (`C` Create, `R` Read, `U` Edit, `D` Delete) with recency glow and folder bubbling.
  * **Review Cockpit (`Changed Only` + `+A -D` + `Copy Changed`):** Tracks `git status --porcelain` and `git diff --numstat` (watching `.git/HEAD` and `.git/index`), lets you filter modified files, copy relative/absolute paths (`Click` / `Shift+Click`), or open files directly in Orca Editor.
  * **Guarded Paths Protection:** Highlights sensitive files (`.env*`, `migrations/**`, `package.json`, `*.pem`, `*.key`) with clear red indicators.
* **Fixed Bottom Active Files Dock (`ActiveFilesDock`):**
  * Vertically lists active files in real time with `C` / `R` / `U` / `D` / `M` badges, truncated parent paths, active agent attribution, and resizable height (`64px`–`50%`).
* **Model-Aware Context Ribbon & Conversation Switcher (`TokenRibbon`):**
  * Automatically detects context ceilings by model family (`Gemini 2.0/2.5/3/4` = `1M`, `Gemini 1.5 Pro` = `2M`, `Claude` = `200k`/`1M`, `GPT-5/Codex` = `400k`), rendering compact `Ctx 302k/1M` telemetry with milestone tick marks and a quick **Conversation Switcher** across active sessions.
* **Native Rust Engine (`ale-core`) & Local SSE Live Bridge:**
  * Streams local CLI transcripts and OS filesystem events with minimal memory footprint and provides a local-only SSE endpoint (`GET /v1/live-events` + `ale-query.json`) for companion Orca tools.
* **Minimal Quick Settings (`SettingsPopover`):**
  * Toggle individual **`CLI Sources`** (`Antigravity` / `Claude Code` / `Codex`), switch `/compact` alert thresholds, override model max context, and configure guarded path patterns.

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

The installer automatically locates Orca IDE (`PATH`, standard installation directories, or Windows Registry), removes any legacy `local.antigravity-live-explorer` install, stages a minimal runtime bundle, prints Orca's exact permission grants for your `[Y/n]` confirmation, installs the plugin, and opens the **Agent Live** panel.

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
cargo build --release --manifest-path crates/ale-core/Cargo.toml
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
cargo test --manifest-path crates/ale-core/Cargo.toml   # Rust unit & protocol tests
npm run typecheck                                       # Strict TypeScript check
npm run test                                            # Vitest unit, hygiene & offline-guard suites
npm run build                                           # Build dist/panel.html, dist/worker.js & dist/bin/
orca plugin validate .                                  # Validate orca-plugin.json
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for architecture details and guidelines on adding new CLI provider tailers.

---

## Troubleshooting

* **Files do not highlight when an agent runs:** Ensure the workspace open in Orca matches your CLI's working directory and that the relevant provider is enabled under `Settings -> CLI Sources`.
* **Panel tab does not appear:** Run `orca plugin list` to confirm `local.agent-live-explorer` is `running` and approved.
* **Custom Orca install directory:** Run `install.bat --orca-path "C:\Path\To\Orca"` (Windows) or `./install.sh --orca-path /path/to/orca` (macOS/Linux).
* **`ORCA REQUIRES APPROVAL` during install:** Orca IDE requires explicit one-time user consent (`--approve <fingerprint>`) for every `trusted-worker` plugin. Press `Y` or `Enter` in the installer prompt to grant permissions — this is Orca's built-in security gate, not an error.
* **Empty tree or `EPERM` on macOS/Windows:** Click the **Refresh Tree** button in the Files toolbar. On macOS, if your project lives under `Desktop`, `Documents`, or `Downloads`, grant Orca IDE folder access in *System Settings -> Privacy & Security -> Files and Folders*.
* **Very large repositories:** The tree scanner uses breadth-first traversal capped at 4,000 items to keep IPC instant; active agent files and Git-changed files are always injected into the tree automatically.

---

## License

Licensed under the **[PolyForm Noncommercial License 1.0.0](./LICENSE)** (`PolyForm-Noncommercial-1.0.0`).

* **Free for personal, educational, research, and non-commercial use** — you may use, study, modify, and share this software for any non-commercial purpose.
* **No commercial use or reselling:** You may **not** use, modify, repackage, or redistribute this software (or derivative works based on it) for any commercial purpose or for sale without obtaining a separate commercial license from the author (`LeLong0606`).

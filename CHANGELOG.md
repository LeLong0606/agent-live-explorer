# Changelog

All notable changes to **Agent Live Explorer** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.12.4] - 2026-12-18

### Added
- **In-Panel Update Notifier (`↑ vX.Y.Z`):** Worker checks `https://registry.npmjs.org/agent-live-explorer/latest` on startup and every 6 hours (fail-silent, 5s timeout, toggleable via **Check for Updates** in Settings), showing a compact dismissible pill in the panel header to copy `npx agent-live-explorer@latest`.

## [0.12.3] - 2026-12-18

### Fixed
- **Windows PS5/PS7 Archive Extraction Conflict:** Replaced `Expand-Archive` in `scripts/cli.mjs` with native `tar.exe` extraction (and `.NET ZipFile::ExtractToDirectory` 2-arg fallback) and stripped inherited `PSModulePath` when invoking `powershell.exe`, fixing `ExtractToDirectory` overload errors on machines with PowerShell 7 installed.

## [0.12.2] - 2026-12-18

### Added
- **Cloudflare Worker + KV Private Release Gate:** Added `workers/release-gate/` and `scripts/access-key.mjs` so Private GitHub Releases can be distributed via per-user access codes (`ALE-XXXX-XXXX-XXXX`) through `npx agent-live-explorer`.

### Fixed
- **npm `bin` Manifest Normalization:** Normalized `"bin"` (`scripts/cli.mjs`) and `"repository.url"` (`git+https://...`) in `package.json` so `npm publish` preserves the `agent-live-explorer` executable for `npx`.

## [0.12.1] - 2026-12-18

### Added
- **One-Command `npx agent-live-explorer` CLI Installer:** Added zero-dependency `scripts/cli.mjs` (resolves OS/arch release zip, verifies `SHA256SUMS.txt`, extracts, and runs the bundled `install.ps1` / `install.sh` installer) and added `publish-npm` job (`needs: [package]`) in `.github/workflows/release.yml`.

### Fixed
- **Startup/Reload Historical Transcript Replay Storm:** Gated `rescan_tick` (`discover(false)`) until workspace hydration completes for the current epoch and ensured `hydrate()` seeks all existing cursors to EOF across Antigravity, Claude Code, and Codex tailers, preventing `"too many request"` bursts after Orca reloads the plugin.

## [0.12.0] - 2026-12-17

### Added
- **Workspace-Wide Refs File Search:** Added `search_ref_files` in `crates/ale-core/src/refs.rs` with a 5-second TTL RAM index, prefix-before-substring ranking, `/` and `\` path disambiguation, debounced search dropdown with keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`/`Escape`), and manual focus preservation across passive TTL expiry.
- **Subscription `$0` Cost Billing & Daily/Monthly Cost UI:** Added `subscriptionProviders` setting (defaulting to `["antigravity", "codex"]`) with toggles in `SettingsPopover`, `Today / Month` cost display & `$0` subscription tooltip in `TokenRibbon`, and `$0` billing across streaming and turn metrics.

### Fixed
- **Persisted DB Rollup Reconciliation & Non-Retroactive Restore:** Added `WriteCmd::ZeroSubscriptionCosts` and `cost_usd_override: Some(0.0)` handling in `crates/ale-core/src/db/writer.rs` so historical `$0` subscription costs are cleared from `AGENTS_TABLE`, `USAGE_EVENTS_TABLE`, and `DAILY_ROLLUPS_TABLE`, and prevented `hydrate_restored` from retroactively billing `$0` subscription history on restart.

## [0.11.0] - 2026-12-17

### Added
- **Multi-hop `[Tree | Refs]` Dependency Branch Graph:** Added a `[Tree | Refs]` view toggle in the Files tab rendering a GitHub/GitLab-style multi-lane SVG metro branch rail (`Used by` -> Focus -> `Imports`, up to 8 hops / 120 nodes, circular `↻` markers, fold/expand toggles, Auto-follow + `← Back` navigation), powered by pure-Rust workspace reference indexing (`crates/ale-core/src/refs.rs`) supporting TS/JS (including `tsconfig.json` `baseUrl`/`paths` aliases and `.js` -> `.ts` ESM imports), Rust (`mod`, `use crate::`, `use super::`), Python, and CSS/SCSS.
- **IDE-Grade Local Git File Statuses & `.gitignore` Dimming:** Upgraded `crates/ale-core/src/git.rs` to `gix::discover` for monorepo subdirectories/worktrees, added full status reporting (`M`, `A`, `D`, `R`, `U` untracked, `!` merge conflicts), staged/unstaged flags, capped/cached `+added/-removed` line diffs, priority folder dots, and real `.gitignore` / `.git/info/exclude` dimming in `crates/ale-core/src/tree.rs`.
- **Double-Click & `Enter` to Open Files in Orca IDE:** Added `workspace:write` permission to `orca-plugin.json` for `editor.open`, separated single-click selection from double-click/`Enter` opening in `LiveFileTree`, added POSIX-relative fallback in `openInEditor`, and surfaced editor/revert errors cleanly in the UI.

### Changed
- **Cleaner Tree Indent Guides:** Removed the noisy vertical `ag-guide-flow` light-beam animation on unrelated sibling indent guides in Tree mode while keeping active-row shimmer, live badges, and folder dots intact.

### Fixed
- **Security, Stability & Installer Hardening:** Redacted secrets before preview truncation in command outputs and tool summaries, enforced strict Codex `WorkspaceAffinity::Match` on shared `/tmp` workdirs, fixed exact `tool_id` DB/timeline matching, normalized stale `"running"` restored commands, stopped `update_settings` from wiping active session cursors, wrapped loopback DB connections with an RAII `ConnGuard`, hardened `revert_file` / `openInEditor` / `revealInFolder` path containment, and hardened `scripts/install.ps1` and `install.sh` argument/stdin/Unicode handling.

## [0.10.1] - 2026-12-17

### Added
- **Timeline `tool` & `status` Events:** Emitted real-time and persisted `kind = "tool"` events for shell commands (`PS>`/`$`, updated in-place with `Exit <code> · <duration>` on completion) and non-file tools (`search_web`, `invoke_subagent`, MCP tools) across Antigravity, Claude Code, and Codex, plus `kind = "status"` lifecycle milestones (agent/subagent spawn, DB session restore, `working -> idle` turn completion, and non-zero command failures).

### Fixed
- **Installer CI (ShellCheck):** Removed unused `MIDDOT` variable (`SC2034`) in `install.sh`.

## [0.10.0] - 2026-12-17

### Changed
- **Clean-slate Redb + Tantivy Graph & BM25 Storage Engine:** Replaced SQLite (`rusqlite`) with pure-Rust embedded `redb 5.0.1` (document tables + bidirectional graph adjacency `contains`, `spawned`, `thought`, `touched`, `ran`) and `tantivy 0.27.0` (Lucene BM25 full-text search with ASCII folding). Data now lives cleanly under `<dataDir>/ale.graph/` (legacy `ale.db*` files are ignored).

### Added
- **Lossless DB Ingestion & Command Capture:** Decoupled `pending_db_logs` from the 200-entry UI timeline cap, preserved full redacted thinking up to 4KB per turn, wired command start/finish persistence (`run_command`, `Bash`, `exec`, `exec_command`) across all 3 providers, and raised DB write batching to `16,384` queued items / `200`-item transactions.
- **Authenticated Loopback Query Endpoint & Graph/Search CLI:** `DbHandle` binds `127.0.0.1:0` with a per-boot 256-bit bearer token (`<dataDir>/ale-query.json`) so `ale-core query` reads live uncommitted/in-flight state with zero file-lock conflicts and falls back transparently to direct `ale.graph/` reads when Orca is stopped. Added `--kind graph` (`--file <relPath>` / `--session <id>`) and `--kind search` (`--q <keywords>`).
- **Upgraded Cross-Platform Installer UI:** Redesigned `scripts/install.ps1` (`install.bat`) and `install.sh` with a pure-English terminal interface featuring a Capabilities & Privacy summary card, 10-slot progress bar with elapsed timing, transparent `trusted-worker` approval framing, Quick-Start instructions, and graceful Unicode-to-ASCII fallback.

### Fixed
- **Multi-Conversation & Workspace Switch Stability:** Made `db_init` idempotent for unchanged `dataDir`, replaced blocking loopback `TcpListener` shutdown with non-blocking polling + active-connection draining, batched workspace restore behind a single DB flush (`query_workspace_restore`), added single-flight coalescing to `resolveWorkspace`, preserved `provider` during timeline hydration, and scoped `AgentTimeline` persisted queries/state by `activeRootId` with defensive response guards.

## [0.9.2] - 2026-12-16

### Added
- **Skill Reader CLI & DB evolution (schema v5/v6):** Added `ale-core query --kind skill --mode fast|ultra` with `--provider`, `--kinds`, and cursor pagination backed by `idx_logs_sess_kind_ts` and `activity_logs.provider`, plus periodic WAL checkpoints and incremental vacuum.
- **3-lane concurrency in `ale-core`:** Separated `git_status`/`revert_file` onto a dedicated Git lane and `read_dir`/`read_dirs`/`file_diff` onto a bounded 2-4 thread MPMC pool, while keeping tailer disk reads and `.zst` decompression outside `StateEngine` locks with epoch guards.
- **2-tier Loading UX & backpressure:** Added single-flight request coalescing + silent retries in worker/panel, a cold-start workspace skeleton screen, a non-blocking `Syncing` toolbar pill after 250ms, and a `Retry` action on persistent errors.
- **Rich portaled context menu:** Rendered file/folder context menus via `createPortal` with measured viewport clamping, keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`/`Escape`), `Copy File/Folder Name`, `Reveal in Explorer/Finder`, `Guard/Unguard`, `Revert File Changes` (2-step confirm), and `Filter to This Folder`.

### Fixed
- **Crash & stability hardening:** Fixed non-char-boundary UTF-8 slice panics in `cmd_parser.rs`, `db.rs`, and `path_utils.rs`; switched release builds to `panic = "unwind"` so `catch_unwind` protects tailer/worker lanes; added stream `error` listeners and `start()` deduplication in `CoreClient`; expanded `PanelErrorBoundary` + null guards across topbar, `TokenRibbon`, `AgentTimeline`, `ActiveFilesDock`, `SettingsPopover`, `LiveCodeFrame`, and `LiveFileTree`.
- **Cost & billing accuracy:** Switched live billing to per-turn delta costing so cumulative sessions no longer trigger the >200k long-context multiplier; billed Claude 5m/1h cache writes; updated Opus 4.5+/Haiku 4.x/Gemini Flash/GPT-5-Codex pricing tables; aligned DB `day` buckets with local timezone offsets; prevented restart-hydrate double counting and duplicate Codex `token_count` updates.
- **Created-file lifecycle & tree refresh:** Prevented external `fs-watch`/read events from resetting `creating` TTLs, shortened `WRITING_TTL_MS` (12s) and `RECENTLY_MODIFIED_TTL_MS` (30s), cleared `last_modified_file` on expiry, emitted `treeChanged` when `deleting` entries expire, reduced watcher/reload debounces with max-wait ceilings, and dropped stale `deleting` ghost nodes.
- **Antigravity subagent tracking & model detection:** Linked subagents persistently from first-line `SYSTEM_MESSAGE` `sender=`, parsed `invoke_subagent` `Role`/`Model` hints, surfaced authoritative child `PLANNER_RESPONSE.model`, capped/evicted idle subagents (`AGENTS_MAX = 40`), and collapsed idle agents cleanly.
- **Dark-theme scrollbars & Agents toolbar layout:** Hid obtrusive scrollbars while keeping wheel/keyboard scrolling with `color-scheme` parity, and restructured the Agents toolbar into two clean wrapping rows with truncated pills.
## [0.9.1] - 2026-12-14

### Fixed
- **Live Worktree & Active Files effects:** Removed overriding CSS rules that disabled row sweep/pulse/saved animations, restored FolderIcon & .ag-dot live colors, extended FileStateMachine TTLs (20s Read / 25s Write-Create-Delete / 90s Saved), preserved transcript agent ownership and creating state across fs-watch events, and prioritized live CRUD entries in pinned_files.
- **Antigravity & Claude Code telemetry:** Unquoted double-JSON-encoded Path / CommandLine / Cwd args in antigravity.rs, linked spawned subagents (register_parent) so child reads inherit parent rootConvId and workspace affinity, handled Claude streaming requestId updates, and scanned Claude */subagents/*.jsonl.
- **Codex CLI on Windows NTFS:** Always discover .jsonl/.jsonl.zst sessions in recent YYYY/MM/DD directories even when NTFS freezes mtime on open append handles, unescape JS exec apply_patch newlines, enforce workspace boundary, and avoid duplicate {} block extraction.
- **Auto follow & deep lazy-load:** Show 100% of live workspace files (Main + Subagents + fs-watch) in Auto mode while preserving root+child filtering in Manual mode; added batched read_dirs / expandDirs with automatic expandDir fallback and direct click expansion; decoupled refreshTree from refreshGit.
- **Billing, persistence & UI:** Wired idempotent record_usage SQLite persistence in persist_live_updates, awaited tailer.hydrate_and_wait() on workspace switch, synced Settings budget/rates inputs, removed duplicate Codex settings blocks, added thin scrollbars, and capped Agents filter pill height.

## [0.9.0] - 2026-12-14

### Changed
- Migrated 100% of backend processing into crates/ale-core (Rust): StateEngine (FileStateMachine, SubagentRegistry, CommandStore), all 3 agent tailers (Antigravity, Claude Code, Codex multi-root + pure-Rust ruzstd .jsonl.zst + 256 KB head-read), O(n) PowerShell/Bash/apply_patch parser, and coalesced (epoch, seq) state_delta push.
- Shrunk src/worker/ to a 3-file thin Orca Host bridge (index.ts, core-client.ts, status-notifier.ts) and removed 16 legacy TypeScript worker/adapter files.
- Added Swatinem/rust-cache and Linux musl cargo test to Release CI.

### Added
- Compact coreUnavailable error card with Retry button in the React UI when ale-core is missing.

## [0.8.6] - 2026-12-14

### Fixed
- Upgrade Release CI runner to Node.js 22 so native Zstandard (zlib.zstdCompressSync) tests run and pass in GitHub Actions.
- Guard .jsonl.zst compression unit test on runtimes without native zstd.

## [0.8.5] - 2026-12-14

### Added
- Multi-root Codex CLI session discovery across ~/.codex/sessions, CODEX_HOME/sessions, Orca codex-accounts/*/home/sessions, and optional customCodexPath in Settings with canonical deduplication.
- Native Zstandard (.jsonl.zst) Codex rollout hydration and incremental polling alongside plain .jsonl files.
- Read-only Codex directory/active/matched diagnostics caption under CLI Sources in Settings.

### Fixed
- Expanded Codex session_meta line-1 head-read from 4 KB up to 256 KB so long base_instructions no longer truncate workspace cwd.

## [0.8.4] - 2026-12-14

### Added
- Restore the single latest conversation per workspace from ale.db on startup (Restored badge, rootConvId preserved, immediate Auto promotion when a new chat starts working).
- Live plus SQLite search (escaped LIKE) on Timeline and a quick filter on Agents, scoped to the current project and safe at 220px width.

### Fixed
- Codex CLI on Windows: O(n) PowerShell command parser and cached canonical worktree matching.

## [0.8.3] - 2026-12-14

### Added
- **Per-conversation binding (`rootConvId`)** across Antigravity, Claude Code and Codex CLI. Subagents inherit their parent chat's root; concurrent chats of the same provider each get their own main agent. Agents, Timeline, Commands, file highlights and Ctx/Cache/Out/Turns are filtered per conversation.
- **Header Conversation Switcher:** `Auto` follows the most active chat (anti-thrash: 2.5s quiet + 3s cooldown) or pin a chat manually; fixed-position dropdown never clips in narrow sidebars.
- **SQLite v4 + CLI:** non-destructive migration adds `agents.session_id` and session indexes; `ale-core query --session <id>` filters agents, commands, timeline and summary.

### Fixed
- Claude Code billing is recorded per turn (4-bucket, local-day rollups); v3 migration clears previously inflated usage totals.
- Agents tab no longer shows a phantom standby agent or stale agents from other projects; context no longer sums cumulative cache reads.
- Settings popover is clamped inside the panel viewport; the top bar now wraps instead of hiding the switcher, settings and status when the sidebar is shrunk.
## [0.8.2] - 2026-12-14

### Fixed
- **Timeline White-Screen Crash on Hydrated Projects (`src/worker/subagent-registry.ts`, `src/panel/components/AgentTimeline.tsx`, `src/panel/App.tsx`):** Normalized missing numeric fields (`contextTokens`, `latestCacheReadTokens`, `lastActivityAt`) when hydrating persisted agent rows from `ale.db`, added nullish guards in `AgentTimeline`, and wrapped panel tabs in `PanelErrorBoundary` with a Retry action.

## [0.8.1] - 2026-12-14

### Changed
- **Modernized 1-Click Installers (`install.bat`, `scripts/install.ps1`, `install.sh`):** Added open-right ASCII banners, aligned 5-step progress (`[1/5]`–`[5/5]`), `NO_COLOR` / non-TTY support, dynamic version + `ale-core` engine detection (`Rust Native` vs `JS Fallback`), honest macOS quarantine reporting, and summary cards for install, `--check-only`, and `--uninstall` (highlighting `~/.orca/plugin-data/agent-live-explorer/` data preservation).

## [0.8.0] - 2026-12-14

### Added
- **Local SQLite Storage & 4-Bucket API Billing (`crates/ale-core/src/db.rs`, `pricing.rs`):** Embedded `rusqlite` (`bundled`) in WAL mode with 50/500ms batched writes, in-memory rollup cache, 90-day retention, idempotent `usage_events`, 4-bucket Claude/OpenAI/Gemini cost calculation (+ >200k long-context tier), custom company rate overrides, and daily/monthly USD budget alerts in `TokenRibbon`.
- **Persisted Agents, Timeline & Commands + Reinstall-Safe Path (`src/worker/data-dir.ts`):** Stores and hydrates Agents (`idle`), all 4 Timeline event kinds, and Commands across Orca restarts; defaults to `~/.orca/plugin-data/agent-live-explorer/` with a `data-dir.json` pointer file so reinstalls/upgrades never lose data, plus sync-folder warnings (`OneDrive`/`Dropbox`/`iCloud`).
- **Read-Only `ale-core query` CLI (`crates/ale-core/src/main.rs`):** Fast read-only WAL subcommand (`--kind commands|timeline|agents|summary --project --limit --since --data-dir`) outputting compact 1-line JSON for AI agents.
- **Hardened Secret Redaction (`crates/ale-core/src/redact.rs`):** Masks `sk-`, `ghp_`, `gho_`, `github_pat_`, `AIza`, `AKIA`, `xoxb-`, `eyJ`, `Bearer`/`Authorization:`, CLI flags (`--token`, `--password`, `--api-key`), `KEY=VAL`, and URL credentials before disk writes.

### Fixed
- **Responsive Panel Layout (`src/panel/styles/activity.css`):** Added `flex-wrap`, `auto-fit` agent cards, single-line ellipsis model pills with hover tooltips, and viewport-clamped scrollable `SettingsPopover` down to 260px width.

## [0.7.0] - 2026-12-14

### Added
- **Pure-Rust `ale-core` sidecar (`crates/ale-core`):** Offloads recursive filesystem watching (`notify` + `notify-debouncer-mini`), 1-level directory scanning (`ignore`), in-process Git status (`gix`), and line diffing (`similar`) over NDJSON/stdio with automatic `stdin`-EOF shutdown.
- **Automatic JS fallback (`src/worker/core-client.ts`):** Worker spawns `ale-core` when present and seamlessly falls back to JS/Chokidar/`git` CLI if the binary is missing or blocked.
- **4-target CI & per-OS release zips (`.github/workflows/release.yml`):** Automated builds for `windows-x64`, `macos-arm64`, `macos-x64` (ad-hoc `codesign`), and `linux-x64` (`musl`), plus updated `install.sh` and `install.ps1` to preserve `bin/`.

### Fixed
- **Chokidar v4 `ignored` bug (`src/worker/adapters/fs-fallback-adapter.ts`):** Replaced ignored glob strings with `isIgnoredPath` segment matching and removed `awaitWriteFinish` 30ms/40ms stat polling.
- **Panel reload storm & Git spawn overlap:** Added 1500ms trailing debounce to `reloadTick` in `src/panel/App.tsx` and single-flight coalescing to `scheduleGitRefresh` in `src/worker/index.ts`.

## [0.6.3] - 2026-12-14

### Changed
- **Lazy workspace tree:** the worker now reads only the root level on startup; folders load one level at a time when expanded (`expandDir` IPC, `readDirectoryChildren`). The old 4,000-node / depth-10 / 1.5s scan budget is gone, so large repos are no longer truncated. Active and Git-changed files are still injected with their ancestor folders.

### Added
- **Expanded language support:** shared `detectLanguage` map (`src/shared/languages.ts`) covering ~50 extensions and special filenames (Dockerfile, Makefile, .env...), with on-demand Shiki grammar loading.

## [0.6.2] - 2026-12-13

### Added
- **Resilient Bounded BFS File Tree (`src/worker/workspace-tree.ts`):** Switched workspace scanning from unbounded DFS to breadth-first traversal with hard budgets (`4,000` nodes, depth `10`, `1.5s`), symlink-loop protection, expanded common build/artifact ignores (`build`, `target`, `bin`, `obj`, `vendor`, `Pods`, `Library`, `.gradle`, etc.), and root `.gitignore` directory filtering.
- **Active & Git-Changed Path Injection:** Files currently touched by agents or modified in Git are always merged into the workspace tree even when a large monorepo hits the scan cap.
- **Startup Auto-Retry & Diagnostics:** Added `refreshTree` RPC, panel startup backoff retries (`400ms -> 1200ms -> 2500ms`), `EPERM`/`ENOENT` diagnostic empty states, truncated-tree status notice, and a toolbar **Refresh Tree** button.

### Fixed
- **Empty File Tree on Large Local Repositories:** Prevented oversized workspace snapshots and startup races from leaving the File Tree stuck on `"No workspace open or directory is empty."` while Active Files continued working.
- **Watcher Hardening (`src/worker/adapters/fs-fallback-adapter.ts`):** Shared the expanded ignore set with `chokidar`, capped watch depth at `8`, and attached a safe `error` listener so `EMFILE`/`EPERM` errors never disrupt the worker.

## [0.6.1] - 2026-12-13

### Fixed
- **Cross-Source Event Deduplication:** Scoped deduplication in `src/worker/index.ts` by `ev.kind` so JSONL `tool_end` events carrying `agentModel` and diff previews are never dropped after an Orca Hook `tool_start`.
- **CLI Source Toggle Hydration:** Re-enabling a provider under `Settings -> CLI Sources` now immediately hydrates active transcripts for that provider.
- **Claude Code Subagent Attribution:** Transcript files under `subagents/*.jsonl` now explicitly register with `isSubagent: true` so they never claim the Main Agent slot on startup races.
- **Bounded Deduplication Sets:** Capped `seenSteps`, `seenToolUseIds`, and `seenCallIds` at 2,000 entries for long-running sessions.

## [0.6.0] - 2026-12-13

### Added
- **International Open-Source Standard:** 100% English UI copy, CLI installer messages, and documentation (`README.md`, `LICENSE` MIT, `SECURITY.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, GitHub Issue Forms).
- **Standalone TypeScript & Cross-OS CI:** Ambient fallback typings under `types/orca*/` so `npm run typecheck`, `npm run test`, and `npm run build` succeed without requiring local `.orca/types/`.
- **GitHub Actions CI & Release Workflows:** Automated test matrix across `ubuntu-latest`, `macos-latest`, and `windows-latest` + `shellcheck install.sh`, plus automated clean release packaging (`scripts/package-release.mjs` producing `.zip`, `.tar.gz`, and `SHA256SUMS.txt`).
- **Automated Hygiene Gate (`tests/hygiene/oss-hygiene.test.ts`):** Prevents non-English regressions or accidental personal machine paths from entering the repository.

### Fixed
- **Installer 2,000-Entry Limit:** Production installs (`install.bat` / `./install.sh`) now stage only the minimal runtime bundle (`orca-plugin.json`, `package.json`, `dist/` — ~27 entries) in a temporary folder so `node_modules/` never trips Orca's 2,000-entry install cap.

## [0.5.0] - 2026-12-13

### Added
- **Rebrand to `Agent Live Explorer` (`local.agent-live-explorer`):** Expanded from single-agent to unified multi-CLI monitoring for **Antigravity CLI**, **Claude Code**, and **OpenAI Codex CLI**.
- **Claude Code Adapter (`~/.claude/projects/`):** Workspace matching via `cwd`/`file_path`, accurate Anthropic context accounting (`input + cache_read + cache_creation`), streaming deduplication (`message.id`, `tool_use.id`), `Bash` command tracking, `thinking`, and subagents.
- **OpenAI Codex Adapter (`~/.codex/sessions/`):** Workspace matching via `session_meta.cwd`, accurate OpenAI context accounting (`Ctx = input_tokens`), `apply_patch` (`Add` / `Update` / `Delete` / `Move`) parsing, shell logs, and `agent_reasoning`.
- **Multi-Provider Panel UI:** Monochrome provider badges (`Antigravity` / `Claude` / `Codex`) and per-provider `CLI Sources` toggles in Quick Settings.
- **Installer Auto-Migration:** Automatically removes legacy `local.antigravity-live-explorer` installations to prevent duplicate panels.

## [0.4.3] - 2026-12-13

### Added
- **Model-Aware Context Window (`src/shared/model-context.ts`):** Automatic family detection for Gemini (`1M` / `2M`), Claude (`200k` / `1M`), and OpenAI (`128k`–`400k`), with Auto `/compact` thresholds (`250k`/`450k` for Gemini before ~500k auto-compact; `120k`/`160k` for Claude), milestone ticks on the context bar, and per-agent `Ctx/Max` display.

## [0.4.2] - 2026-12-13

### Added
- **One-Click Auto-Installer (`install.bat`, `scripts/install.ps1`, `install.sh`):** Zero-Node installation using prebuilt `dist/`, multi-layer Orca CLI auto-discovery, auto-launch & runtime polling, and interactive `[Y/n]` permission approval gate.

## [0.4.1] - 2026-12-13

### Added
- **Orca Light & Dark Theme Parity:** Monochrome outline SVG icon system (`1.4px`, `fill="none"`), fixed bottom resizable **Active Files Dock**, and Claude Code Clean CRUD (`C/R/U/D`) visual states.
- **Accurate Context & Cache Telemetry:** Fixed `Ctx = input + cache_read`, `Cache Hit %`, and cross-workspace telemetry isolation (`workspaceAffinity`).

## [0.4.0] - 2026-12-13

### Added
- **Review Cockpit (`Changed Only` + `+A -D` + `Copy Changed`):** Git diff stat integration, Quick Settings popover, Orca Status Bar live indicator, desktop notifications, Web Audio chimes, and smooth reduced-motion animations.

## [0.3.0] - 2026-12-13

### Added
- **Agent-Centric Multi-Agent Monitor:** Dedicated Follow Code cards for `1..N` concurrent agents with model attribution, auto-follow scroll, lazy Shiki syntax highlighting, and 2-step Git revert.

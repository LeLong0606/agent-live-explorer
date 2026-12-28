# Contributing to Agent Live Explorer

Thank you for your interest in contributing to **Agent Live Explorer**!

## Local Development Setup

### Prerequisites
- **Rust** (`cargo` / `rustc` stable)
- **Node.js 18+** and `npm`
- **Orca Desktop** (optional for running unit tests and builds; required only for live testing inside Orca)

### Quick Start

```bash
git clone https://github.com/LeLong0606/agent-live-explorer.git
cd agent-live-explorer
npm install

# Run full verification suite (works even without Orca installed)
cargo test --manifest-path crates/ale-core/Cargo.toml
npm run typecheck
npm run test
npm run build
```

If you have Orca Desktop installed and want to test live changes:

```bash
# Refresh host typings (optional)
orca plugin types .

# Load in developer mode (auto-reloads on dist/ rebuild)
orca plugin dev load .
```

## Architecture Overview

```text
crates/ale-core/src/
  main.rs                 # NDJSON stdio protocol entrypoint
  tailers/
    mod.rs                # Shared tailer traits & path normalization
    antigravity.rs        # Antigravity CLI (~/.gemini/antigravity-cli/brain)
    claude.rs             # Claude Code (~/.claude/projects)
    codex.rs              # OpenAI Codex CLI (~/.codex/sessions)
  state/
    mod.rs                # Workspace state, file CRUD activity & token telemetry
    commands.rs           # Protocol command handlers
    path_utils.rs         # Workspace containment & guarded path matching
    subagents.rs          # Concurrent subagent tracking
  tree.rs                 # BFS workspace scanner & tree builder
  watch.rs                # Native OS filesystem watcher
  git.rs                  # Local git status & numstat diff telemetry
  live_bridge.rs          # Local-only SSE bridge (GET /v1/live-events + ale-query.json)
  legacy_cleanup.rs       # Cleanup of deprecated local artifacts
src/
  shared/
    types.ts              # Shared IPC contracts, settings, and provider types
    model-context.ts      # Model family context window & /compact evaluator
  worker/
    index.ts              # Orca trusted-worker bridge & sidecar lifecycle
    status-notifier.ts    # Orca status bar item updates
  panel/
    App.tsx               # Single-View React 19 UI root & theme sync
    transport.ts          # Panel <-> Worker IPC transport
    components/           # LiveFileTree, ActiveFilesDock, TokenRibbon, ConversationSwitcher, SettingsPopover
    styles/activity.css   # Orca Light & Dark theme semantic styling
```

## Adding a New AI CLI Provider

1. Add the provider key to `AgentProvider` and `EnabledProviders` in `src/shared/types.ts` and the corresponding Rust enum in `crates/ale-core/src/tailers/`.
2. Create a new tailer module under `crates/ale-core/src/tailers/<provider>.rs`.
3. Verify the exact token accounting formula for that provider's API (note how Anthropic separates `cache_creation_input_tokens` whereas OpenAI nests `cached_input_tokens` inside `input_tokens`).
4. Wire the tailer into `crates/ale-core/src/state/` and expose its toggle in `SettingsPopover.tsx`.
5. Add deterministic fixture unit tests under `crates/ale-core/tests/` and `tests/`.

## Pull Request Checklist

- [ ] All user-facing copy, comments, and documentation are in clear English.
- [ ] `cargo test --manifest-path crates/ale-core/Cargo.toml`, `npm run typecheck`, `npm run test` (including `oss-hygiene.test.ts` and `offline-guard.test.ts`), `npm run build`, and `orca plugin validate .` pass with exit code `0`.
- [ ] No hardcoded personal paths, credentials, or outbound network calls.
- [ ] UI changes verified in both **Orca Light Theme** and **Orca Dark Theme** at narrow sidebar width (`320px`).
- [ ] Contributions are licensed under the project's [PolyForm Noncommercial 1.0.0](./LICENSE) terms.
- [ ] Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

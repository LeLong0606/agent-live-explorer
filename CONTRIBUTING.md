# Contributing to Agent Live Explorer

Thank you for your interest in contributing to **Agent Live Explorer**!

## Local Development Setup

### Prerequisites
- **Node.js 20+** and `npm`
- **Orca Desktop** (optional for running unit tests and builds; required only for live testing inside Orca)

### Quick Start

```bash
git clone https://github.com/LeLong0606/agent-live-explorer.git
cd agent-live-explorer
npm install

# Run full verification suite (works even without Orca installed)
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
src/
  shared/
    types.ts              # Shared IPC contracts, settings, and provider types
    model-context.ts      # Model family context window & /compact evaluator
  worker/
    index.ts              # Worker entrypoint, storage persistence, workspace lifecycle
    subagent-registry.ts  # Multi-provider agent & token telemetry state
    state-machine.ts      # File CRUD activity state & safety decay timers
    diff-engine.ts        # Baseline capture, unified diffs, secret masking
    adapters/
      jsonl-utils.ts      # Shared Windows-safe byte-offset tailing & path helpers
      transcript-tailer.ts  # Antigravity CLI (~/.gemini/antigravity-cli/brain)
      claude-code-tailer.ts # Claude Code (~/.claude/projects)
      codex-tailer.ts       # OpenAI Codex CLI (~/.codex/sessions)
      orca-hook-adapter.ts  # Native Orca agent.tool.before/after hooks
      fs-fallback-adapter.ts# Chokidar workspace filesystem fallback
  panel/
    App.tsx               # Main React UI root & sound/theme sync
    components/           # LiveFileTree, ActiveFilesDock, AgentsMonitor, TokenRibbon, etc.
    styles/activity.css   # Orca Light & Dark theme semantic styling
```

## Adding a New AI CLI Provider

1. Add the provider key to `AgentProvider` and `EnabledProviders` in `src/shared/types.ts`.
2. Create a new adapter under `src/worker/adapters/<provider>-tailer.ts` reusing `jsonl-utils.ts`.
3. Verify the exact token accounting formula for that provider's API (note how Anthropic separates `cache_creation_input_tokens` whereas OpenAI nests `cached_input_tokens` inside `input_tokens`).
4. Wire the adapter into `src/worker/index.ts` and add a toggle in `SettingsPopover.tsx`.
5. Add deterministic JSONL fixture unit tests under `tests/worker/`.

## Pull Request Checklist

- [ ] All user-facing copy, comments, and documentation are in clear English.
- [ ] `npm run typecheck`, `npm run test` (including `tests/hygiene/oss-hygiene.test.ts`), and `npm run build` pass with exit code `0`.
- [ ] No hardcoded personal paths, credentials, or outbound network calls.
- [ ] UI changes verified in both **Orca Light Theme** and **Orca Dark Theme** at narrow sidebar width (`320px`).
- [ ] Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

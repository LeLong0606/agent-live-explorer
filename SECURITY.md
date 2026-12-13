# Security Policy

## Execution Model & Transparency (`trusted-worker`)

Agent Live Explorer uses Orca IDE's `trusted-worker` execution mode (`orca-plugin.json` Manifest v2). We treat host-level access seriously and limit every operation to local read-only observability and user-initiated file actions:

1. **100% Local & Offline — Zero Network / Zero Telemetry:**
   * The plugin makes **no outbound HTTP requests** and sends **no analytics, crash reports, or usage telemetry** anywhere.
   * Model context limits (`src/shared/model-context.ts`) and Shiki syntax highlighting grammars are bundled locally.
2. **Why `trusted-worker` Is Required:**
   * Reading local CLI transcript JSONL files (`~/.gemini/antigravity-cli/brain`, `~/.claude/projects`, `~/.codex/sessions`) on your machine.
   * Running local read-only `git status --porcelain` and `git diff --numstat` commands for the Review Cockpit, plus user-confirmed `git checkout -- <file>` when clicking **Revert** (2-step confirmation).
   * Watching workspace files via `chokidar` for fallback CRUD signals.
3. **Built-In Secret & Workspace Safeguards:**
   * **Secret Masking:** Files matching sensitive patterns (`.env*`, `*.pem`, `*.key`, etc.) are automatically masked at the worker boundary and never sent over IPC until you explicitly click **Reveal contents**.
   * **Workspace Containment:** Every incoming file path is normalized and validated via `isInsideWorkspace()` to prevent directory traversal (`..`), sibling-prefix collisions, and cross-workspace telemetry bleed.
   * **Guarded Path Alerts:** Touching sensitive paths triggers visual red indicators, optional desktop notifications, and optional audio cues.
4. **Explicit Human Consent During Installation:**
   * The 1-Click installers (`install.bat`, `scripts/install.ps1`, `install.sh`) **never** auto-bypass Orca's approval gate. They always display Orca's full grant list and approval fingerprint (`ap1-...`) and require explicit `[Y/n]` confirmation before passing `--approve`.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.6.x` | Yes |
| `< 0.6.0` | No (upgrade to latest) |

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public GitHub issue. Instead, report it privately via **GitHub Security Advisories** (`Security` tab -> `Report a vulnerability`) or contact the maintainer directly. We aim to acknowledge reports within 48 hours and release a verified fix promptly.

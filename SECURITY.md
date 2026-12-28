# Security Policy

## Execution Model & Transparency (`trusted-worker`)

Agent Live Explorer uses Orca IDE's `trusted-worker` execution mode (`orca-plugin.json` Manifest v2) paired with a local Rust sidecar (`ale-core`). We treat host-level access seriously and limit every operation to local read-only observability and user-initiated file actions:

1. **100% Local & Offline — Zero Network / Zero Telemetry:**
   * The plugin makes **no outbound HTTP requests** and sends **no analytics, crash reports, or usage telemetry** anywhere (enforced by `tests/hygiene/offline-guard.test.ts`).
   * Model context limits (`src/shared/model-context.ts`) are bundled locally.
   * The optional local SSE Live Bridge binds strictly to `127.0.0.1` for local companion tools.
2. **Why `trusted-worker` Is Required:**
   * Spawning the local `ale-core` binary to tail CLI transcript JSONL files (`~/.gemini/antigravity-cli/brain`, `~/.claude/projects`, `~/.codex/sessions`) on your machine.
   * Running local read-only `git status --porcelain` and `git diff --numstat` commands for the Review Cockpit.
   * Watching workspace files via native OS filesystem events for fallback CRUD signals.
3. **Built-In Secret & Workspace Safeguards:**
   * **Secret Masking:** Files matching sensitive patterns (`.env*`, `*.pem`, `*.key`, etc.) are flagged as guarded paths and never transmitted to any external service.
   * **Workspace Containment:** Every incoming file path is normalized and validated to prevent directory traversal (`..`), sibling-prefix collisions, and cross-workspace telemetry bleed.
   * **Guarded Path Alerts:** Touching sensitive paths triggers clear visual red indicators in the file tree.
4. **Explicit Human Consent During Installation:**
   * The 1-Click installers (`install.bat`, `scripts/install.ps1`, `install.sh`) **never** auto-bypass Orca's approval gate. They always display Orca's full grant list and approval fingerprint (`ap1-...`) and require explicit `[Y/n]` confirmation before passing `--approve`.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.12.x` | Yes |
| `< 0.12.0` | No (upgrade to latest) |

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public GitHub issue. Instead, report it privately via **GitHub Security Advisories** (`Security` tab -> `Report a vulnerability`) or contact the maintainer directly. We aim to acknowledge reports within 48 hours and release a verified fix promptly.

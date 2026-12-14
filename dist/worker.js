import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);

// src/worker/index.ts
import path13 from "node:path";
import { fileURLToPath } from "node:url";

// src/shared/model-context.ts
var LEGACY_DEFAULT_CONTEXT_WARN_TOKENS = 16e4;
var MIN_CUSTOM_CONTEXT_MAX = 16e3;
var MAX_CUSTOM_CONTEXT_MAX = 2e7;
var GEMINI_1M_CONTEXT = 1048576;
var GEMINI_2M_CONTEXT = 2097152;
var MODEL_RULES = [
  {
    pattern: /^gemini[-_\s]?1\.5[-_\s]?pro/i,
    family: "Gemini 1.5 Pro",
    maxContextTokens: GEMINI_2M_CONTEXT,
    autoWarnTokens: 25e4,
    autoCompactTokens: 45e4
  },
  {
    pattern: /gemini/i,
    family: "Gemini",
    maxContextTokens: GEMINI_1M_CONTEXT,
    autoWarnTokens: 25e4,
    autoCompactTokens: 45e4
  },
  {
    pattern: /claude.*(?:1m|1000k)/i,
    family: "Claude 1M",
    maxContextTokens: 1e6,
    autoWarnTokens: 25e4,
    autoCompactTokens: 45e4
  },
  {
    pattern: /claude/i,
    family: "Claude",
    maxContextTokens: 2e5,
    autoWarnTokens: 12e4,
    autoCompactTokens: 16e4
  },
  {
    pattern: /^(?:gpt[-_\s]?5|codex)/i,
    family: "OpenAI GPT-5/Codex",
    maxContextTokens: 4e5,
    autoWarnTokens: 18e4,
    autoCompactTokens: 3e5
  },
  {
    pattern: /^(?:o[134](?:[-_\s]|$)|gpt[-_\s]?4\.1)/i,
    family: "OpenAI Reasoning",
    maxContextTokens: 2e5,
    autoWarnTokens: 12e4,
    autoCompactTokens: 16e4
  },
  {
    pattern: /^gpt[-_\s]?4/i,
    family: "OpenAI GPT-4",
    maxContextTokens: 128e3,
    autoWarnTokens: 75e3,
    autoCompactTokens: 1e5
  }
];
var FALLBACK_SPEC = {
  family: "Default (Gemini 1M)",
  maxContextTokens: GEMINI_1M_CONTEXT,
  autoWarnTokens: 25e4,
  autoCompactTokens: 45e4,
  source: "fallback"
};
function clampPct(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}
function sanitizeCustomContextMax(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MIN_CUSTOM_CONTEXT_MAX || rounded > MAX_CUSTOM_CONTEXT_MAX) {
    return null;
  }
  return rounded;
}
function resolveModelContextSpec(model, customMaxTokens) {
  const validCustom = sanitizeCustomContextMax(customMaxTokens);
  if (validCustom !== null) {
    return {
      family: model?.trim() ? `${model.trim()} (Custom)` : "Custom Limit",
      maxContextTokens: validCustom,
      autoWarnTokens: Math.min(25e4, Math.round(validCustom * 0.6)),
      autoCompactTokens: Math.min(45e4, Math.round(validCustom * 0.8)),
      source: "override"
    };
  }
  const trimmed = model?.trim();
  if (trimmed) {
    for (const rule of MODEL_RULES) {
      if (rule.pattern.test(trimmed)) {
        return {
          family: rule.family,
          maxContextTokens: rule.maxContextTokens,
          autoWarnTokens: rule.autoWarnTokens,
          autoCompactTokens: rule.autoCompactTokens,
          source: "matched"
        };
      }
    }
  }
  return FALLBACK_SPEC;
}
function evaluateContextUsage(contextTokens, model, settings = {}) {
  const safeTokens = Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : 0;
  const mode = settings.contextWarnMode === "manual" ? "manual" : "auto";
  const spec = resolveModelContextSpec(model, settings.customContextMaxTokens);
  const maxTokens = spec.maxContextTokens;
  let compactTokens;
  let warnTokens;
  if (mode === "manual") {
    const rawManual = typeof settings.contextWarnTokens === "number" && Number.isFinite(settings.contextWarnTokens) ? settings.contextWarnTokens : spec.autoCompactTokens;
    compactTokens = Math.min(maxTokens, Math.max(1e4, Math.round(rawManual)));
    warnTokens = Math.round(compactTokens * 0.75);
  } else {
    compactTokens = Math.min(maxTokens, spec.autoCompactTokens);
    warnTokens = Math.min(Math.round(compactTokens * 0.85), spec.autoWarnTokens);
  }
  const usedPct = clampPct(safeTokens / maxTokens * 100);
  const warnPct = clampPct(warnTokens / maxTokens * 100);
  const compactPct = clampPct(compactTokens / maxTokens * 100);
  const level = safeTokens >= compactTokens ? "high" : safeTokens >= warnTokens ? "warn" : "normal";
  return {
    spec,
    contextTokens: safeTokens,
    maxTokens,
    warnTokens,
    compactTokens,
    usedPct,
    warnPct,
    compactPct,
    level,
    mode
  };
}
function formatContextTokens(n) {
  const safe = Number.isFinite(n) && n > 0 ? n : 0;
  if (safe >= 1e6) return `${(safe / 1e6).toFixed(1)}M`;
  if (safe >= 1e5) return `${Math.round(safe / 1e3)}k`;
  if (safe >= 1e3) return `${(safe / 1e3).toFixed(1)}k`;
  return String(Math.round(safe));
}
function formatContextLimit(maxTokens) {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return "1M";
  if (maxTokens === GEMINI_2M_CONTEXT || maxTokens === 2e6) return "2M";
  if (maxTokens === GEMINI_1M_CONTEXT || maxTokens === 1e6) return "1M";
  if (maxTokens >= 1e6) {
    const millions = maxTokens / 1e6;
    return Number.isInteger(millions) ? `${millions}M` : `${millions.toFixed(1)}M`;
  }
  if (maxTokens >= 1e3) {
    return `${Math.round(maxTokens / 1e3)}k`;
  }
  return String(Math.round(maxTokens));
}

// src/shared/types.ts
var DEFAULT_PLUGIN_SETTINGS = {
  guardedPaths: [".env*", "migrations/**", "package.json", "*.pem", "*.key"],
  autoExpandActiveFolders: true,
  notificationsEnabled: true,
  soundEnabled: false,
  longRunThresholdSec: 20,
  contextWarnMode: "auto",
  contextWarnTokens: 45e4,
  customContextMaxTokens: null,
  enabledProviders: {
    antigravity: true,
    claudeCode: true,
    codex: true
  },
  dailyBudgetUsd: null,
  monthlyBudgetUsd: null,
  customModelRates: {}
};

// src/worker/adapters/claude-code-tailer.ts
import fs4 from "node:fs/promises";
import os2 from "node:os";
import path3 from "node:path";

// src/worker/path-utils.ts
import fs from "node:fs";
import path from "node:path";
function normalizeWindowsPath(inputPath) {
  let raw = inputPath;
  if (/^\\\\\?\\UNC\\/i.test(raw)) {
    raw = `\\\\${raw.slice(8)}`;
  } else if (/^(?:\\\\\?\\|\/\/\?\/)/.test(raw)) {
    raw = raw.slice(4);
  }
  const gitBash = raw.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
  if (gitBash) {
    raw = `${gitBash[1].toUpperCase()}:/${gitBash[2] ?? ""}`;
  }
  const resolved = path.win32.resolve(raw);
  const slashed = resolved.replace(/\\/g, "/");
  if (/^[a-z]:\//.test(slashed)) {
    return slashed[0].toUpperCase() + slashed.slice(1);
  }
  return slashed;
}
var CANON_CACHE_MAX = 512;
var CANON_CACHE_TTL_MS = 3e4;
var CANON_MAX_WALK_UP = 8;
var canonCache = /* @__PURE__ */ new Map();
function clearCanonicalPathCache() {
  canonCache.clear();
}
function resolveCanonical(norm) {
  let cur = norm;
  const tail = [];
  for (let i = 0; i <= CANON_MAX_WALK_UP; i += 1) {
    try {
      const real = fs.realpathSync.native(cur);
      const joined = tail.length > 0 ? path.win32.join(real, ...tail.slice().reverse()) : real;
      return normalizeWindowsPath(joined);
    } catch {
    }
    const parent = path.posix.dirname(cur);
    if (parent === cur) break;
    tail.push(path.posix.basename(cur));
    cur = parent;
  }
  return norm;
}
function canonicalizePath(inputPath) {
  const norm = normalizeWindowsPath(inputPath);
  if (process.platform !== "win32") return norm;
  const key = norm.toLowerCase();
  const now = Date.now();
  const hit = canonCache.get(key);
  if (hit && now - hit.at < CANON_CACHE_TTL_MS) return hit.value;
  const value = resolveCanonical(norm);
  if (canonCache.size >= CANON_CACHE_MAX) {
    const oldest = canonCache.keys().next().value;
    if (oldest !== void 0) canonCache.delete(oldest);
  }
  canonCache.set(key, { value, at: now });
  return value;
}
function isInsideWorkspace(targetPath, workspaceRoot) {
  if (!targetPath || !workspaceRoot) return false;
  const normTarget = canonicalizePath(targetPath);
  const normRoot = canonicalizePath(workspaceRoot);
  const isWinPath = /^[A-Za-z]:\//.test(normRoot);
  const cmpTarget = process.platform === "win32" || isWinPath ? normTarget.toLowerCase() : normTarget;
  const cmpRoot = process.platform === "win32" || isWinPath ? normRoot.toLowerCase() : normRoot;
  if (cmpTarget === cmpRoot) return false;
  const prefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  return cmpTarget.startsWith(prefix);
}
function toWorkspaceRelative(targetPath, workspaceRoot) {
  if (!isInsideWorkspace(targetPath, workspaceRoot)) return null;
  const normTarget = canonicalizePath(targetPath);
  const normRoot = canonicalizePath(workspaceRoot);
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normTarget.slice(prefix.length);
}
function globToRegExp(pattern) {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex, "i");
}
function matchGlobPattern(relPath, pattern) {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const cleanPat = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const re = globToRegExp(cleanPat);
  if (re.test(cleanRel)) return true;
  if (!cleanPat.includes("/")) {
    const base = path.posix.basename(cleanRel);
    return re.test(base);
  }
  return false;
}
function isGuardedPath(relPath, patterns) {
  return patterns.some((pattern) => matchGlobPattern(relPath, pattern));
}
var SECRET_PATTERNS = [".env", ".env.*", "*.pem", "*.key", "id_rsa*"];
function isSecretPath(relPath) {
  return SECRET_PATTERNS.some((pattern) => matchGlobPattern(relPath, pattern));
}

// src/worker/adapters/jsonl-utils.ts
import fs2 from "node:fs/promises";
import os from "node:os";
var RETRYABLE_CODES = /* @__PURE__ */ new Set(["EBUSY", "EACCES"]);
var ACTIVE_TRANSCRIPT_WINDOW_MS = 10 * 60 * 1e3;
var TAIL_HYDRATE_BYTES = 64 * 1024;
async function sleep(ms) {
  await new Promise((resolve3) => setTimeout(resolve3, ms));
}
async function readRangeWithRetry(filePath, offset, length, retries = 2) {
  let attempt = 0;
  while (true) {
    let handle = null;
    try {
      handle = await fs2.open(filePath, "r");
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    } catch (err) {
      const code = err?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    } finally {
      if (handle) {
        await handle.close().catch(() => {
        });
      }
    }
  }
}
async function readTextWithRetry(filePath, retries = 2) {
  let attempt = 0;
  while (true) {
    try {
      return await fs2.readFile(filePath, "utf8");
    } catch (err) {
      const code = err?.code;
      if (attempt < retries && code && RETRYABLE_CODES.has(code)) {
        attempt += 1;
        await sleep(50);
        continue;
      }
      throw err;
    }
  }
}
function isSharedSystemPath(rawPath) {
  const norm = normalizeWindowsPath(rawPath).toLowerCase();
  const tmpNorm = normalizeWindowsPath(os.tmpdir()).toLowerCase();
  return norm.includes("/.gemini/") || norm.includes("/.agents/") || norm.includes("/.claude/") || norm.includes("/.codex/") || norm.includes("/appdata/") || tmpNorm.length > 0 && norm.startsWith(tmpNorm);
}
function isPathInsideWorkspace(candidatePath, workspaceRoot) {
  if (!candidatePath || !workspaceRoot) return false;
  const normCand = canonicalizePath(candidatePath).replace(/\/+$/, "").toLowerCase();
  const normRoot = canonicalizePath(workspaceRoot).replace(/\/+$/, "").toLowerCase();
  if (!normCand || !normRoot) return false;
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

// src/worker/adapters/orca-hook-adapter.ts
import fs3 from "node:fs";
import path2 from "node:path";

// src/shared/languages.ts
var EXT_TO_LANG = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".json": "json",
  ".jsonc": "jsonc",
  ".json5": "json5",
  ".css": "css",
  ".scss": "scss",
  ".sass": "sass",
  ".less": "less",
  ".html": "html",
  ".htm": "html",
  ".md": "markdown",
  ".mdx": "markdown",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".fish": "fish",
  ".ps1": "powershell",
  ".bat": "bat",
  ".cmd": "bat",
  ".sql": "sql",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".dart": "dart",
  ".php": "php",
  ".rb": "ruby",
  ".vue": "vue",
  ".svelte": "svelte",
  ".astro": "astro",
  ".xml": "xml",
  ".svg": "xml",
  ".toml": "toml",
  ".ini": "ini",
  ".cfg": "ini",
  ".zig": "zig",
  ".lua": "lua",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".prisma": "prisma",
  ".proto": "proto",
  ".tf": "terraform",
  ".hcl": "hcl",
  ".r": "r",
  ".scala": "scala",
  ".ex": "elixir",
  ".exs": "elixir",
  ".erl": "erlang",
  ".clj": "clojure",
  ".hs": "haskell",
  ".ml": "ocaml",
  ".pl": "perl",
  ".diff": "diff",
  ".patch": "diff",
  ".csv": "csv"
};
var NAME_TO_LANG = {
  dockerfile: "docker",
  makefile: "make",
  "cmakelists.txt": "cmake",
  ".gitignore": "ini",
  ".dockerignore": "ini",
  ".env": "dotenv"
};
var SUPPORTED_LANGUAGES = Array.from(
  /* @__PURE__ */ new Set([...Object.values(EXT_TO_LANG), ...Object.values(NAME_TO_LANG)])
);
function detectLanguage(relPath) {
  const normalized = relPath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const byName = NAME_TO_LANG[base];
  if (byName) return byName;
  if (base.startsWith(".env.")) return "dotenv";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "text";
  return EXT_TO_LANG[base.slice(dot)] ?? "text";
}

// src/worker/adapters/orca-hook-adapter.ts
var READ_TOOLS = /* @__PURE__ */ new Set([
  "read_file",
  "read",
  "read_many_files",
  "view_file",
  "grep_search",
  "grep_files",
  "find_by_name",
  "list_dir",
  "glob",
  "grep"
]);
function detectProviderFromAgentName(agentName) {
  if (!agentName) return void 0;
  const lower = agentName.toLowerCase();
  if (lower.includes("claude")) return "claude-code";
  if (lower.includes("codex") || lower.includes("openai")) return "codex";
  if (lower.includes("antigravity") || lower.includes("gemini")) return "antigravity";
  return void 0;
}
var WRITE_TOOLS = /* @__PURE__ */ new Set(["edit_file", "edit", "multi_edit"]);
var CREATE_TOOLS = /* @__PURE__ */ new Set(["write_file", "write", "create_file"]);
var DELETE_TOOLS = /* @__PURE__ */ new Set(["delete_file", "remove_file", "unlink"]);
function unwrapArgString(val) {
  if (typeof val !== "string" || val.length === 0) return void 0;
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === "string" && parsed.length > 0) return parsed;
    } catch {
    }
  }
  return val;
}
function extractStringField(obj, keys) {
  for (const key of keys) {
    const val = unwrapArgString(obj[key]);
    if (val) return val;
  }
  return void 0;
}
function mapToolCallToEvent(kind, toolName, input, workspaceRoot, source) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const args = input;
  const rawPath = extractStringField(args, [
    "Path",
    "path",
    "file_path",
    "filePath",
    "notebook_path",
    "NotebookPath",
    "SearchPath",
    "Directory",
    "target_file"
  ]);
  if (!rawPath) return null;
  const relPath = toWorkspaceRelative(rawPath, workspaceRoot);
  if (!relPath) return null;
  const lower = toolName.toLowerCase();
  let action = null;
  if (READ_TOOLS.has(lower)) action = "reading";
  else if (WRITE_TOOLS.has(lower)) action = "writing";
  else if (CREATE_TOOLS.has(lower)) action = "creating";
  else if (DELETE_TOOLS.has(lower)) action = "deleting";
  if (!action) return null;
  return {
    kind,
    toolName,
    filePath: rawPath,
    relPath,
    action,
    timestamp: Date.now(),
    source,
    previewTarget: extractStringField(args, ["Target", "old_string"]),
    previewReplacement: extractStringField(args, ["Replacement", "new_string"]),
    previewContent: extractStringField(args, ["Content", "content"])
  };
}
var MAX_COMMAND_CHARS = 4096;
var MAX_TOKEN_CHARS = 260;
var MAX_STAT_CALLS = 16;
var MAX_UNWRAP_DEPTH = 2;
var READ_CMDS = /* @__PURE__ */ new Set([
  "get-content",
  "gc",
  "cat",
  "type",
  "select-string",
  "sls",
  "rg",
  "grep",
  "egrep",
  "findstr",
  "head",
  "tail",
  "more",
  "less",
  "bat",
  "nl",
  "wc",
  "get-filehash"
]);
var WRITE_CMDS = /* @__PURE__ */ new Set(["set-content", "sc", "add-content", "ac", "out-file", "tee", "tee-object"]);
var CREATE_CMDS = /* @__PURE__ */ new Set(["new-item", "ni", "touch"]);
var DELETE_CMDS = /* @__PURE__ */ new Set(["remove-item", "ri", "rm", "del", "erase", "rd"]);
var PATTERN_CMDS = /* @__PURE__ */ new Set(["select-string", "sls", "rg", "grep", "egrep", "findstr"]);
var CD_CMDS = /* @__PURE__ */ new Set(["cd", "chdir", "sl", "set-location", "pushd", "push-location"]);
var WRAPPER_CMDS = /* @__PURE__ */ new Set(["pwsh", "powershell", "cmd", "bash", "sh", "zsh"]);
var PATH_FLAGS = /* @__PURE__ */ new Set(["path", "literalpath", "filepath", "lp", "pspath"]);
var FIRST_POSITIONAL_ONLY = /* @__PURE__ */ new Set(["set-content", "sc", "add-content", "ac", "out-file", "new-item", "ni"]);
var VALUE_FLAGS = /* @__PURE__ */ new Set([
  "encoding",
  "filter",
  "include",
  "exclude",
  "value",
  "itemtype",
  "name",
  "depth",
  "tail",
  "totalcount",
  "first",
  "last",
  "stream",
  "delimiter",
  "width",
  "context",
  "pattern",
  "e",
  "g",
  "m",
  "glob",
  "type",
  "regexp",
  "max-count"
]);
var IGNORED_TARGETS = /* @__PURE__ */ new Set(["$null", "nul", "/dev/null", "null"]);
function commandBaseName(text) {
  const base = text.replace(/\\/g, "/").split("/").pop() ?? text;
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}
function tokenizeShell(input) {
  const segments = [];
  let tokens = [];
  let cur = "";
  let has = false;
  let redirectNext = false;
  const pushToken = () => {
    if (has) {
      tokens.push({ text: cur, ...redirectNext ? { redirect: true } : {} });
      redirectNext = false;
    }
    cur = "";
    has = false;
  };
  const endSegment = () => {
    pushToken();
    redirectNext = false;
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  const n = input.length;
  let i = 0;
  while (i < n) {
    const ch = input[i];
    if (ch === "'") {
      has = true;
      i += 1;
      while (i < n) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            cur += "'";
            i += 2;
            continue;
          }
          break;
        }
        cur += input[i];
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      has = true;
      i += 1;
      while (i < n && input[i] !== '"') {
        if (input[i] === "`" && i + 1 < n) {
          cur += input[i + 1];
          i += 2;
          continue;
        }
        cur += input[i];
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "`" && i + 1 < n) {
      has = true;
      cur += input[i + 1];
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      endSegment();
      i += 1;
      continue;
    }
    if (ch === "&") {
      if (input[i + 1] === "&") {
        endSegment();
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === ">") {
      if (has && /^\d$/.test(cur)) {
        cur = "";
        has = false;
      } else {
        pushToken();
      }
      i += input[i + 1] === ">" ? 2 : 1;
      if (input[i] === "&") {
        i += 1;
        while (i < n && /\d/.test(input[i])) i += 1;
        continue;
      }
      redirectNext = true;
      continue;
    }
    if (ch === " " || ch === "	" || ch === ",") {
      pushToken();
      i += 1;
      continue;
    }
    has = true;
    cur += ch;
    i += 1;
  }
  endSegment();
  return segments;
}
function unwrapShellCommand(commandLine, depth = 0) {
  if (depth >= MAX_UNWRAP_DEPTH) return commandLine;
  const first = tokenizeShell(commandLine)[0];
  if (!first || first.length < 2) return commandLine;
  const name = commandBaseName(first[0].text);
  if (!WRAPPER_CMDS.has(name)) return commandLine;
  for (let idx = 1; idx < first.length; idx += 1) {
    const flag = first[idx].text.toLowerCase();
    const isCmdFlag = name === "cmd" ? flag === "/c" || flag === "/k" : name === "pwsh" || name === "powershell" ? flag === "-command" || flag === "-c" || flag === "-commandwithargs" : flag === "-c" || flag === "-lc" || flag === "-ic";
    if (isCmdFlag && idx + 1 < first.length) {
      const inner = first.slice(idx + 1).map((tk) => tk.text).join(" ");
      return unwrapShellCommand(inner, depth + 1);
    }
  }
  return commandLine;
}
function looksLikeFileName(rel) {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  return detectLanguage(rel) !== "text" || /\.[A-Za-z0-9]{1,8}$/.test(base);
}
function extractWorkspaceFileActions(commandLine, workspaceRoot, options = {}) {
  if (!commandLine || !workspaceRoot) return [];
  const maxPaths = options.maxPaths ?? 12;
  const text = unwrapShellCommand(commandLine.slice(0, MAX_COMMAND_CHARS));
  let cwd = options.workdir || workspaceRoot;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  let statCalls = 0;
  const resolveAbs = (raw) => {
    const cleaned = raw.replace(/\\+/g, "/");
    if (/^[A-Za-z]:\//.test(cleaned) || path2.isAbsolute(cleaned)) return cleaned;
    return /^[A-Za-z]:/.test(cwd) ? path2.win32.resolve(cwd, cleaned) : path2.resolve(cwd, cleaned);
  };
  const consider = (rawToken, action, strict) => {
    if (out.length >= maxPaths) return;
    const raw = rawToken.trim().replace(/[;,)\]]+$/g, "");
    if (!raw || raw.length > MAX_TOKEN_CHARS) return;
    if (/[*?$|<>]/.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return;
    if (IGNORED_TARGETS.has(raw.toLowerCase())) return;
    const abs = resolveAbs(raw);
    const rel = toWorkspaceRelative(abs, workspaceRoot);
    if (!rel) return;
    let exists = false;
    let isFile = false;
    let isDir = false;
    if (statCalls < MAX_STAT_CALLS) {
      statCalls += 1;
      try {
        const st = fs3.statSync(abs);
        exists = true;
        isFile = st.isFile();
        isDir = st.isDirectory();
      } catch {
      }
    }
    if (isDir) return;
    if (strict) {
      if (!isFile) return;
    } else if (!isFile && !(action !== "reading" && looksLikeFileName(rel))) {
      return;
    }
    const effective = !exists && action === "writing" ? "creating" : action;
    const key = `${effective}|${rel}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ relPath: rel, action: effective });
  };
  for (const segment of tokenizeShell(text)) {
    for (const tk of segment) {
      if (tk.redirect) consider(tk.text, "writing", false);
    }
    const args = segment.filter((tk) => !tk.redirect);
    if (args.length === 0) continue;
    const cmd = commandBaseName(args[0].text);
    const rest = args.slice(1);
    if (CD_CMDS.has(cmd)) {
      const target = rest.find((tk) => !/^[-/]/.test(tk.text));
      if (target) cwd = resolveAbs(target.text);
      continue;
    }
    const action = READ_CMDS.has(cmd) ? "reading" : WRITE_CMDS.has(cmd) ? "writing" : CREATE_CMDS.has(cmd) ? "creating" : DELETE_CMDS.has(cmd) ? "deleting" : null;
    if (action === null) {
      if (/[\\/]/.test(args[0].text)) consider(args[0].text, "reading", true);
      for (const tk of rest) {
        if (/^-/.test(tk.text)) continue;
        consider(tk.text, "reading", true);
      }
      continue;
    }
    let patternPending = PATTERN_CMDS.has(cmd);
    let positionalsTaken = 0;
    let inPathList = false;
    for (let idx = 0; idx < rest.length; idx += 1) {
      const text1 = rest[idx].text;
      const flagMatch = text1.match(/^--?([A-Za-z][\w-]*)(?:[:=](.*))?$/);
      if (flagMatch) {
        const flag = flagMatch[1].toLowerCase();
        inPathList = false;
        if (PATH_FLAGS.has(flag)) {
          if (flagMatch[2]) {
            consider(flagMatch[2], action, false);
          } else {
            inPathList = true;
          }
        } else if (flag === "pattern" || flag === "e" || flag === "regexp") {
          patternPending = false;
          if (!flagMatch[2]) idx += 1;
        } else if (VALUE_FLAGS.has(flag) && !flagMatch[2]) {
          idx += 1;
        }
        continue;
      }
      if (/^\/[A-Za-z0-9]{1,2}$/.test(text1)) continue;
      if (inPathList) {
        consider(text1, action, false);
        continue;
      }
      if (patternPending) {
        patternPending = false;
        continue;
      }
      if (FIRST_POSITIONAL_ONLY.has(cmd) && positionalsTaken >= 1) continue;
      positionalsTaken += 1;
      consider(text1, action, action === "reading");
    }
  }
  return out;
}
function extractWorkspacePathsFromCommand(commandLine, workspaceRoot, maxPaths = 12) {
  const rels = /* @__PURE__ */ new Set();
  for (const item of extractWorkspaceFileActions(commandLine, workspaceRoot, { maxPaths })) {
    rels.add(item.relPath);
  }
  return Array.from(rels);
}
var OrcaHookAdapter = class {
  constructor(orca, getWorkspaceRoot, onEvent, isProviderEnabled = () => true) {
    this.orca = orca;
    this.getWorkspaceRoot = getWorkspaceRoot;
    this.onEvent = onEvent;
    this.isProviderEnabled = isProviderEnabled;
  }
  disposables = [];
  start() {
    try {
      const d1 = this.orca.hooks.on("agent.tool.before", (event, next) => {
        const root = this.getWorkspaceRoot();
        const provider = detectProviderFromAgentName(event.agent);
        if (root && this.isProviderEnabled(provider)) {
          const mapped = mapToolCallToEvent("tool_start", event.tool, event.input, root, "orca-hook");
          if (mapped) {
            if (provider) mapped.provider = provider;
            this.onEvent(mapped);
          }
        }
        return next(event);
      });
      this.disposables.push(d1);
      const d2 = this.orca.hooks.on("agent.tool.after", (event) => {
        const root = this.getWorkspaceRoot();
        const provider = detectProviderFromAgentName(event.agent);
        if (root && this.isProviderEnabled(provider)) {
          const mapped = mapToolCallToEvent("tool_end", event.tool, event.input, root, "orca-hook");
          if (mapped) {
            if (provider) mapped.provider = provider;
            this.onEvent(mapped);
          }
        }
      });
      this.disposables.push(d2);
    } catch (err) {
      this.orca.log(`[agent-live-explorer] OrcaHookAdapter unavailable: ${String(err)}`);
    }
  }
  dispose() {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
};

// src/worker/adapters/claude-code-tailer.ts
function extractToolResultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "text" in item) {
        const textVal = item.text;
        return typeof textVal === "string" ? textVal : "";
      }
      return "";
    }).filter(Boolean).join("\n");
  }
  return "";
}
function evaluateClaudeLineAffinity(parsed, workspaceRoot) {
  if (!workspaceRoot) return "unknown";
  if (typeof parsed.cwd === "string" && parsed.cwd.trim().length > 0) {
    if (isPathInsideWorkspace(parsed.cwd, workspaceRoot)) {
      return "match";
    }
    if (!isSharedSystemPath(parsed.cwd)) {
      return "other";
    }
  }
  const blocks = Array.isArray(parsed.message?.content) ? parsed.message.content : [];
  let sawExternal = false;
  for (const b of blocks) {
    if (b?.type !== "tool_use" || !b.input || typeof b.input !== "object" || Array.isArray(b.input)) {
      continue;
    }
    const args = b.input;
    const candidate = unwrapArgString(args.file_path) ?? unwrapArgString(args.path) ?? unwrapArgString(args.notebook_path);
    if (candidate) {
      if (toWorkspaceRelative(candidate, workspaceRoot)) {
        return "match";
      }
      if (path3.isAbsolute(candidate) && !isSharedSystemPath(candidate)) {
        sawExternal = true;
      }
    }
  }
  return sawExternal ? "other" : "unknown";
}
var ClaudeCodeTailer = class {
  projectsDir;
  pollIntervalMs;
  rescanIntervalMs;
  isEnabled;
  getWorkspaceRoot;
  subagentRegistry;
  commandStore;
  onEvent;
  onUsageTurn;
  onError;
  cursors = /* @__PURE__ */ new Map();
  matchedConvIds = /* @__PURE__ */ new Set();
  pollTimer = null;
  rescanTimer = null;
  reading = false;
  stopped = false;
  constructor(options) {
    this.projectsDir = options.projectsDir ?? path3.join(os2.homedir(), ".claude", "projects");
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 2500;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.subagentRegistry = options.subagentRegistry;
    this.commandStore = options.commandStore;
    this.onEvent = options.onEvent;
    this.onUsageTurn = options.onUsageTurn;
    this.onError = options.onError;
  }
  async start() {
    this.stopped = false;
    await this.discoverActiveTranscripts(true);
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.rescanTimer = setInterval(() => {
      void this.discoverActiveTranscripts(false);
    }, this.rescanIntervalMs);
  }
  stop() {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.pollTimer = null;
    this.rescanTimer = null;
  }
  async discoverActiveTranscripts(seekToEnd) {
    if (this.stopped || !this.isEnabled()) return;
    let projectDirs;
    try {
      projectDirs = await fs4.readdir(this.projectsDir, { withFileTypes: true });
    } catch {
      return;
    }
    const cutoff = Date.now() - ACTIVE_TRANSCRIPT_WINDOW_MS;
    const activeSet = /* @__PURE__ */ new Set();
    const trackCandidate = async (filePath, isSubagentFile, parentSessionId) => {
      try {
        const stat4 = await fs4.stat(filePath);
        if (stat4.mtimeMs < cutoff) return;
        activeSet.add(filePath);
        if (!this.cursors.has(filePath)) {
          const baseId = path3.basename(filePath, ".jsonl");
          const convId = `claude:${baseId}`;
          const preMatched = this.matchedConvIds.has(convId);
          if (isSubagentFile && parentSessionId) {
            this.subagentRegistry?.registerParent(convId, `claude:${parentSessionId}`);
          }
          this.cursors.set(filePath, {
            offset: seekToEnd ? stat4.size : 0,
            partialLine: "",
            convId,
            isSubagentFile,
            workspaceAffinity: preMatched ? "match" : "unknown",
            seenToolUseIds: /* @__PURE__ */ new Set(),
            commandByToolUseId: /* @__PURE__ */ new Map()
          });
        }
      } catch {
      }
    };
    for (const projEntry of projectDirs) {
      if (!projEntry.isDirectory()) continue;
      const projPath = path3.join(this.projectsDir, projEntry.name);
      let entries;
      try {
        entries = await fs4.readdir(projPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          await trackCandidate(path3.join(projPath, entry.name), false);
        } else if (entry.isDirectory()) {
          const subDir = path3.join(projPath, entry.name, "subagents");
          try {
            const subFiles = await fs4.readdir(subDir, { withFileTypes: true });
            for (const sf of subFiles) {
              if (sf.isFile() && sf.name.endsWith(".jsonl")) {
                await trackCandidate(path3.join(subDir, sf.name), true, entry.name);
              }
            }
          } catch {
          }
        }
      }
    }
    for (const existing of Array.from(this.cursors.keys())) {
      if (!activeSet.has(existing)) {
        this.cursors.delete(existing);
      }
    }
  }
  async hydrateForWorkspace(workspaceRoot) {
    this.matchedConvIds.clear();
    for (const cursor of this.cursors.values()) {
      cursor.workspaceAffinity = "unknown";
      cursor.commandByToolUseId.clear();
    }
    if (!workspaceRoot || !this.isEnabled()) return;
    await this.discoverActiveTranscripts(true);
    for (const [filePath, cursor] of this.cursors.entries()) {
      try {
        const stat4 = await fs4.stat(filePath);
        if (stat4.size === 0) continue;
        const readLen = Math.min(stat4.size, TAIL_HYDRATE_BYTES);
        const startOffset = stat4.size - readLen;
        const buf = await readRangeWithRetry(filePath, startOffset, readLen);
        const lines = buf.toString("utf8").split("\n");
        if (startOffset > 0 && lines.length > 0) lines.shift();
        let affinity = "unknown";
        let latestAssistant = null;
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            continue;
          }
          const lineAff = evaluateClaudeLineAffinity(parsed, workspaceRoot);
          if (lineAff === "match") affinity = "match";
          else if (lineAff === "other" && affinity === "unknown") affinity = "other";
          if (parsed.type === "assistant" && parsed.message?.usage) {
            latestAssistant = parsed;
          }
        }
        cursor.workspaceAffinity = affinity;
        if (affinity === "match") {
          this.matchedConvIds.add(cursor.convId);
          if (latestAssistant?.message?.usage) {
            this.recordClaudeUsage(cursor, latestAssistant);
          }
        }
      } catch {
      }
    }
  }
  async poll() {
    if (this.stopped || !this.isEnabled() || this.reading || this.cursors.size === 0) return;
    this.reading = true;
    try {
      for (const [filePath, cursor] of this.cursors.entries()) {
        await this.pollSingleFile(filePath, cursor);
      }
    } finally {
      this.reading = false;
    }
  }
  async pollSingleFile(filePath, cursor) {
    try {
      const stat4 = await fs4.stat(filePath);
      if (stat4.size < cursor.offset) {
        cursor.offset = 0;
        cursor.partialLine = "";
      }
      if (stat4.size === cursor.offset) return;
      const buf = await readRangeWithRetry(filePath, cursor.offset, stat4.size - cursor.offset);
      cursor.offset += buf.length;
      const chunk = cursor.partialLine + buf.toString("utf8");
      const lines = chunk.split("\n");
      cursor.partialLine = lines.pop() ?? "";
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        this.processLine(cursor, trimmed);
      }
    } catch (err) {
      this.onError?.(err);
    }
  }
  recordClaudeUsage(cursor, parsed, thinking) {
    const msg = parsed.message;
    const usage = msg?.usage;
    if (!usage) return void 0;
    const input = typeof usage.input_tokens === "number" && usage.input_tokens >= 0 ? usage.input_tokens : 0;
    const cacheRead = typeof usage.cache_read_input_tokens === "number" && usage.cache_read_input_tokens >= 0 ? usage.cache_read_input_tokens : 0;
    const cacheCreation = typeof usage.cache_creation_input_tokens === "number" && usage.cache_creation_input_tokens >= 0 ? usage.cache_creation_input_tokens : 0;
    const ephemeral5m = typeof usage.cache_creation?.ephemeral_5m_input_tokens === "number" && usage.cache_creation.ephemeral_5m_input_tokens >= 0 ? usage.cache_creation.ephemeral_5m_input_tokens : void 0;
    const ephemeral1h = typeof usage.cache_creation?.ephemeral_1h_input_tokens === "number" && usage.cache_creation.ephemeral_1h_input_tokens >= 0 ? usage.cache_creation.ephemeral_1h_input_tokens : 0;
    const totalContext = input + cacheRead + cacheCreation;
    const output = typeof usage.output_tokens === "number" && usage.output_tokens >= 0 ? usage.output_tokens : void 0;
    if (msg?.id && this.onUsageTurn) {
      const parsedTs = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : NaN;
      const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();
      this.onUsageTurn({
        sessionId: this.subagentRegistry?.resolveRootConvId(cursor.convId) ?? cursor.convId,
        requestId: typeof parsed.requestId === "string" && parsed.requestId ? parsed.requestId : msg.id,
        messageId: msg.id,
        model: msg.model || "claude-sonnet",
        ts,
        tokensIn: input,
        tokensOut: output ?? 0,
        cacheWrite5m: ephemeral5m ?? cacheCreation,
        cacheWrite1h: ephemeral1h,
        cacheRead
      });
    }
    return this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
      provider: "claude-code",
      isSubagent: cursor.isSubagentFile,
      stepKey: msg?.id || parsed.uuid,
      model: msg?.model,
      inputTokens: input + cacheCreation,
      cacheReadTokens: cacheRead,
      contextTokens: totalContext,
      outputTokens: output,
      thinking
    });
  }
  processLine(cursor, rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    const root = this.getWorkspaceRoot();
    if (this.matchedConvIds.has(cursor.convId) || this.subagentRegistry?.hasAgent(cursor.convId)) {
      cursor.workspaceAffinity = "match";
    }
    const lineAff = evaluateClaudeLineAffinity(parsed, root);
    if (lineAff === "match") {
      cursor.workspaceAffinity = "match";
      this.matchedConvIds.add(cursor.convId);
    } else if (lineAff === "other" && cursor.workspaceAffinity === "unknown") {
      cursor.workspaceAffinity = "other";
    }
    if (cursor.workspaceAffinity !== "match") return;
    if (parsed.type === "user" && Array.isArray(parsed.message?.content)) {
      for (const block of parsed.message.content) {
        if (block?.type === "tool_result" && block.tool_use_id) {
          const cmdId = cursor.commandByToolUseId.get(block.tool_use_id);
          if (cmdId) {
            cursor.commandByToolUseId.delete(block.tool_use_id);
            const text = extractToolResultText(block.content);
            this.commandStore?.completeCommand(cmdId, text, block.is_error ? 1 : 0);
          }
        }
      }
      return;
    }
    if (parsed.type !== "assistant" || !parsed.message) return;
    const blocks = Array.isArray(parsed.message.content) ? parsed.message.content : [];
    let thinkingText;
    for (const b of blocks) {
      if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
        thinkingText = b.thinking;
      }
    }
    let agent = parsed.message.usage ? this.recordClaudeUsage(cursor, parsed, thinkingText) : thinkingText ? this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
      provider: "claude-code",
      isSubagent: cursor.isSubagentFile,
      model: parsed.message.model,
      thinking: thinkingText
    }) : void 0;
    for (const block of blocks) {
      if (block?.type !== "tool_use" || !block.name) continue;
      if (block.id) {
        if (cursor.seenToolUseIds.has(block.id)) continue;
        cursor.seenToolUseIds.add(block.id);
        if (cursor.seenToolUseIds.size > 2e3) {
          const oldest = cursor.seenToolUseIds.values().next().value;
          if (oldest !== void 0) cursor.seenToolUseIds.delete(oldest);
        }
      }
      if (!agent) {
        agent = this.subagentRegistry?.touchAgent(
          cursor.convId,
          parsed.message.model,
          "claude-code",
          cursor.isSubagentFile
        );
      }
      const args = block.input && typeof block.input === "object" && !Array.isArray(block.input) ? block.input : {};
      const lowerName = block.name.toLowerCase();
      if (lowerName === "task" || lowerName === "agent") {
        const role = unwrapArgString(args.description) ?? unwrapArgString(args.subagent_type) ?? "Claude Subagent";
        const typeName = unwrapArgString(args.subagent_type) ?? "subagent";
        const modelArg = unwrapArgString(args.model);
        this.subagentRegistry?.registerPendingInvoke(
          cursor.convId,
          role,
          typeName,
          modelArg,
          "claude-code"
        );
        continue;
      }
      if (lowerName === "bash" && this.commandStore && agent) {
        const commandLine = unwrapArgString(args.command) ?? "";
        const toolSummary = unwrapArgString(args.description) ?? "Bash command";
        const entry = this.commandStore.startCommand({
          agent,
          commandLine,
          toolSummary
        });
        if (block.id) {
          cursor.commandByToolUseId.set(block.id, entry.id);
        }
        this.subagentRegistry?.recordTimelineEvent({
          timestamp: Date.now(),
          agentId: agent.id,
          agentRole: agent.role,
          agentColor: agent.color,
          provider: "claude-code",
          kind: "tool",
          title: `Bash: ${toolSummary}`,
          ...commandLine ? { detail: commandLine } : {}
        });
        if (root && commandLine) {
          const readPaths = extractWorkspacePathsFromCommand(commandLine, root);
          for (const relPath of readPaths) {
            this.subagentRegistry?.recordFileTouch(
              cursor.convId,
              relPath,
              "Read",
              "reading",
              "claude-code",
              cursor.isSubagentFile
            );
            this.onEvent({
              kind: "tool_end",
              toolName: "Bash",
              filePath: path3.resolve(root, relPath),
              relPath,
              action: "reading",
              timestamp: Date.now(),
              source: "transcript",
              agentId: agent.id,
              agentRole: agent.role,
              ...agent.model ? { agentModel: agent.model } : {},
              agentColor: agent.color,
              provider: "claude-code"
            });
          }
        }
        continue;
      }
      if (!root) continue;
      const ev = mapToolCallToEvent("tool_end", block.name, block.input, root, "transcript");
      if (ev) {
        ev.provider = "claude-code";
        if (agent) {
          ev.agentId = agent.id;
          ev.agentRole = agent.role;
          if (agent.model) ev.agentModel = agent.model;
          ev.agentColor = agent.color;
          const verb = ev.action === "reading" ? "Read" : ev.action === "creating" ? "Created" : ev.action === "deleting" ? "Deleted" : "Modified";
          this.subagentRegistry?.recordFileTouch(
            cursor.convId,
            ev.relPath,
            verb,
            ev.action,
            "claude-code",
            cursor.isSubagentFile
          );
        }
        this.onEvent(ev);
      }
    }
  }
  setActiveFileForTest(filePath, initialOffset = 0) {
    this.cursors.clear();
    this.matchedConvIds.clear();
    const baseId = path3.basename(filePath, ".jsonl");
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: "",
      convId: `claude:${baseId}`,
      isSubagentFile: false,
      workspaceAffinity: "unknown",
      seenToolUseIds: /* @__PURE__ */ new Set(),
      commandByToolUseId: /* @__PURE__ */ new Map()
    });
  }
};

// src/worker/adapters/codex-tailer.ts
import fs5 from "node:fs/promises";
import os3 from "node:os";
import path4 from "node:path";
import zlib from "node:zlib";
function expandHomeDir(raw, homeDir) {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path4.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}
function toSessionsDirCandidate(raw, homeDir) {
  const expanded = path4.resolve(expandHomeDir(raw, homeDir));
  return path4.basename(expanded).toLowerCase() === "sessions" ? expanded : path4.join(expanded, "sessions");
}
async function resolveCodexSessionDirs(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os3.homedir();
  const codexHomeEnv = options.codexHomeEnv ?? process.env.CODEX_HOME;
  const candidates = [];
  if (options.customPath && options.customPath.trim()) {
    candidates.push(toSessionsDirCandidate(options.customPath, homeDir));
  }
  if (codexHomeEnv && codexHomeEnv.trim()) {
    candidates.push(toSessionsDirCandidate(codexHomeEnv, homeDir));
  }
  candidates.push(path4.join(homeDir, ".codex", "sessions"));
  let orcaAccountsDir;
  if (platform === "win32") {
    const appData = options.appDataDir ?? process.env.APPDATA ?? path4.join(homeDir, "AppData", "Roaming");
    orcaAccountsDir = path4.join(appData, "orca", "codex-accounts");
  } else if (platform === "darwin") {
    orcaAccountsDir = path4.join(homeDir, "Library", "Application Support", "orca", "codex-accounts");
  } else {
    const xdgConfig = options.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? path4.join(homeDir, ".config");
    orcaAccountsDir = path4.join(xdgConfig, "orca", "codex-accounts");
  }
  try {
    const entries = await fs5.readdir(orcaAccountsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      candidates.push(path4.join(orcaAccountsDir, entry.name, "home", "sessions"));
    }
  } catch {
  }
  const deduped = /* @__PURE__ */ new Map();
  for (const candidate of candidates) {
    let canon;
    try {
      canon = canonicalizePath(candidate);
    } catch {
      canon = path4.resolve(candidate);
    }
    const key = platform === "win32" ? canon.toLowerCase() : canon;
    if (!deduped.has(key)) {
      deduped.set(key, path4.resolve(candidate));
    }
  }
  return Array.from(deduped.values());
}
function parseApplyPatchActions(patchText) {
  if (!patchText) return [];
  const results = [];
  const lines = patchText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const addMatch = line.match(/^\*\*\*\s+Add File:\s*(.+)$/i);
    if (addMatch?.[1]) {
      results.push({ filePath: addMatch[1].trim(), action: "creating" });
      continue;
    }
    const updateMatch = line.match(/^\*\*\*\s+Update File:\s*(.+)$/i);
    if (updateMatch?.[1]) {
      results.push({ filePath: updateMatch[1].trim(), action: "writing" });
      continue;
    }
    const deleteMatch = line.match(/^\*\*\*\s+Delete File:\s*(.+)$/i);
    if (deleteMatch?.[1]) {
      results.push({ filePath: deleteMatch[1].trim(), action: "deleting" });
      continue;
    }
    const moveMatch = line.match(/^\*\*\*\s+Move to:\s*(.+)$/i);
    if (moveMatch?.[1]) {
      results.push({ filePath: moveMatch[1].trim(), action: "creating" });
    }
  }
  return results;
}
function getRecentDateFolders(nowMs) {
  const keys = /* @__PURE__ */ new Set();
  for (const deltaDays of [0, -1]) {
    const d = new Date(nowMs + deltaDays * 864e5);
    const utcFolder = path4.join(
      String(d.getUTCFullYear()),
      String(d.getUTCMonth() + 1).padStart(2, "0"),
      String(d.getUTCDate()).padStart(2, "0")
    );
    const localFolder = path4.join(
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0")
    );
    keys.add(utcFolder);
    keys.add(localFolder);
  }
  return Array.from(keys);
}
function parseCallArguments(raw) {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
      }
    }
    return { raw };
  }
  return {};
}
function extractCommandString(args) {
  const direct = unwrapArgString(args.command) ?? unwrapArgString(args.cmd) ?? unwrapArgString(args.script);
  if (direct) return direct;
  if (Array.isArray(args.command)) {
    return args.command.map((v) => String(v)).join(" ");
  }
  if (Array.isArray(args.cmd)) {
    return args.cmd.map((v) => String(v)).join(" ");
  }
  return "";
}
function extractExitCodeFromOutput(output) {
  const m = output.match(/Exit code:\s*(-?\d+)/i) ?? output.match(/exit_code["']?\s*[:=]\s*(-?\d+)/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) return n;
  }
  return void 0;
}
var MAX_POLL_CHUNK_BYTES = 256 * 1024;
var MAX_ZST_COMPRESSED_BYTES = 32 * 1024 * 1024;
var MAX_ZST_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
async function decompressZstFile(filePath) {
  const zstdFn = zlib.zstdDecompressSync;
  if (typeof zstdFn !== "function") return null;
  try {
    const stat4 = await fs5.stat(filePath);
    if (stat4.size === 0 || stat4.size > MAX_ZST_COMPRESSED_BYTES) return null;
    const raw = await fs5.readFile(filePath);
    return zstdFn(raw, { maxOutputLength: MAX_ZST_DECOMPRESSED_BYTES });
  } catch {
    return null;
  }
}
async function readFirstHeadLine(filePath, totalSize) {
  if (totalSize <= 0) return "";
  const maxRead = Math.min(totalSize, MAX_POLL_CHUNK_BYTES);
  let targetBytes = Math.min(maxRead, TAIL_HYDRATE_BYTES);
  while (true) {
    const buf = await readRangeWithRetry(filePath, 0, targetBytes);
    const nlIdx = buf.indexOf(10);
    if (nlIdx >= 0) {
      return buf.subarray(0, nlIdx).toString("utf8").trim();
    }
    if (targetBytes >= maxRead) {
      return buf.toString("utf8").trim();
    }
    targetBytes = Math.min(maxRead, targetBytes + TAIL_HYDRATE_BYTES);
  }
}
function verbForAction(action) {
  return action === "reading" ? "Read" : action === "creating" ? "Created" : action === "deleting" ? "Deleted" : "Modified";
}
var CodexTailer = class {
  sessionsDir;
  getCustomCodexPath;
  pollIntervalMs;
  rescanIntervalMs;
  isEnabled;
  getWorkspaceRoot;
  subagentRegistry;
  commandStore;
  onEvent;
  onError;
  cursors = /* @__PURE__ */ new Map();
  matchedConvIds = /* @__PURE__ */ new Set();
  lastDiagnostics = { dirsScanned: 0, activeFiles: 0, matchedFiles: 0 };
  pollTimer = null;
  rescanTimer = null;
  reading = false;
  stopped = false;
  constructor(options) {
    this.sessionsDir = options.sessionsDir;
    this.getCustomCodexPath = options.getCustomCodexPath;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 2500;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.subagentRegistry = options.subagentRegistry;
    this.commandStore = options.commandStore;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
  }
  getDiagnostics() {
    return {
      dirsScanned: this.lastDiagnostics.dirsScanned,
      activeFiles: this.lastDiagnostics.activeFiles,
      matchedFiles: this.matchedConvIds.size
    };
  }
  async clearAndRehydrate(workspaceRoot) {
    this.cursors.clear();
    this.matchedConvIds.clear();
    this.lastDiagnostics = { dirsScanned: 0, activeFiles: 0, matchedFiles: 0 };
    if (workspaceRoot) {
      await this.hydrateForWorkspace(workspaceRoot);
    } else {
      await this.discoverActiveTranscripts(true);
    }
  }
  async start() {
    this.stopped = false;
    await this.discoverActiveTranscripts(true);
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.rescanTimer = setInterval(() => {
      void this.discoverActiveTranscripts(false);
    }, this.rescanIntervalMs);
  }
  stop() {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.pollTimer = null;
    this.rescanTimer = null;
  }
  async discoverActiveTranscripts(seekToEnd) {
    if (this.stopped || !this.isEnabled()) return;
    const rootDirs = this.sessionsDir ? [this.sessionsDir] : await resolveCodexSessionDirs({ customPath: this.getCustomCodexPath?.() });
    const now = Date.now();
    const cutoff = now - ACTIVE_TRANSCRIPT_WINDOW_MS;
    const activeSet = /* @__PURE__ */ new Set();
    const dateFolders = getRecentDateFolders(now);
    let dirsScanned = 0;
    for (const rootDir of rootDirs) {
      try {
        await fs5.access(rootDir);
        dirsScanned += 1;
      } catch {
        continue;
      }
      for (const relDay of dateFolders) {
        const dayDir = path4.join(rootDir, relDay);
        let entries;
        try {
          entries = await fs5.readdir(dayDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isFile() && !entry.isSymbolicLink()) continue;
          const isZst = entry.name.endsWith(".jsonl.zst");
          const isJsonl = !isZst && entry.name.endsWith(".jsonl");
          if (!isZst && !isJsonl) continue;
          const filePath = path4.join(dayDir, entry.name);
          try {
            const stat4 = await fs5.stat(filePath);
            if (stat4.mtimeMs < cutoff) continue;
            activeSet.add(filePath);
            if (!this.cursors.has(filePath)) {
              const baseId = isZst ? entry.name.slice(0, -".jsonl.zst".length) : entry.name.slice(0, -".jsonl".length);
              const convId = `codex:${baseId}`;
              const preMatched = this.matchedConvIds.has(convId);
              let decompressedOffset = 0;
              if (isZst && seekToEnd) {
                const decomp = await decompressZstFile(filePath);
                if (decomp) decompressedOffset = decomp.length;
              }
              this.cursors.set(filePath, {
                offset: !isZst && seekToEnd ? stat4.size : 0,
                partialLine: "",
                isZst,
                lastFileSize: seekToEnd ? stat4.size : 0,
                decompressedOffset,
                convId,
                workspaceAffinity: preMatched ? "match" : "unknown",
                seenCallIds: /* @__PURE__ */ new Set(),
                commandByCallId: /* @__PURE__ */ new Map()
              });
            }
          } catch {
          }
        }
      }
    }
    for (const existing of Array.from(this.cursors.keys())) {
      if (!activeSet.has(existing)) {
        this.cursors.delete(existing);
      }
    }
    this.lastDiagnostics = {
      dirsScanned,
      activeFiles: activeSet.size,
      matchedFiles: this.matchedConvIds.size
    };
  }
  async hydrateForWorkspace(workspaceRoot) {
    clearCanonicalPathCache();
    this.matchedConvIds.clear();
    for (const cursor of this.cursors.values()) {
      cursor.workspaceAffinity = "unknown";
      cursor.commandByCallId.clear();
    }
    if (!workspaceRoot || !this.isEnabled()) return;
    await this.discoverActiveTranscripts(true);
    for (const [filePath, cursor] of this.cursors.entries()) {
      try {
        const stat4 = await fs5.stat(filePath);
        if (stat4.size === 0) continue;
        let headLine = "";
        let tailLines = [];
        if (cursor.isZst) {
          const decomp = await decompressZstFile(filePath);
          if (!decomp || decomp.length === 0) continue;
          cursor.decompressedOffset = decomp.length;
          cursor.lastFileSize = stat4.size;
          const nlIdx = decomp.indexOf(10);
          headLine = (nlIdx >= 0 ? decomp.subarray(0, nlIdx) : decomp).toString("utf8").trim();
          const tailStart = Math.max(0, decomp.length - TAIL_HYDRATE_BYTES);
          tailLines = decomp.subarray(tailStart).toString("utf8").split("\n");
          if (tailStart > 0 && tailLines.length > 0) tailLines.shift();
        } else {
          headLine = await readFirstHeadLine(filePath, stat4.size);
          const readLen = Math.min(stat4.size, TAIL_HYDRATE_BYTES);
          const startOffset = stat4.size - readLen;
          const tailBuf = await readRangeWithRetry(filePath, startOffset, readLen);
          tailLines = tailBuf.toString("utf8").split("\n");
          if (startOffset > 0 && tailLines.length > 0) tailLines.shift();
        }
        let affinity = "unknown";
        if (headLine) {
          try {
            const p = JSON.parse(headLine);
            if (p.type === "session_meta" && p.payload?.cwd) {
              this.bindCodexParent(cursor, p.payload);
              cursor.cwd = p.payload.cwd;
              affinity = isPathInsideWorkspace(p.payload.cwd, workspaceRoot) ? "match" : isSharedSystemPath(p.payload.cwd) ? "unknown" : "other";
            }
          } catch {
          }
        }
        let latestTokenLine = null;
        for (const raw of tailLines) {
          const t = raw.trim();
          if (!t) continue;
          let p;
          try {
            p = JSON.parse(t);
          } catch {
            continue;
          }
          if (p.type === "turn_context") {
            if (p.payload?.model) cursor.model = p.payload.model;
            if (p.payload?.cwd) {
              cursor.cwd = p.payload.cwd;
              if (isPathInsideWorkspace(p.payload.cwd, workspaceRoot)) affinity = "match";
              else if (affinity === "unknown" && !isSharedSystemPath(p.payload.cwd)) {
                affinity = "other";
              }
            }
          }
          if (p.type === "event_msg" && p.payload?.type === "token_count" && p.payload.info?.last_token_usage) {
            latestTokenLine = p;
          }
        }
        cursor.workspaceAffinity = affinity;
        if (affinity === "match") {
          this.matchedConvIds.add(cursor.convId);
          if (latestTokenLine) {
            this.recordCodexUsage(cursor, latestTokenLine);
          }
        }
      } catch {
      }
    }
    this.lastDiagnostics.matchedFiles = this.matchedConvIds.size;
  }
  async poll() {
    if (this.stopped || !this.isEnabled() || this.reading || this.cursors.size === 0) return;
    this.reading = true;
    try {
      for (const [filePath, cursor] of this.cursors.entries()) {
        await this.pollSingleFile(filePath, cursor);
      }
    } finally {
      this.reading = false;
    }
  }
  async pollSingleFile(filePath, cursor) {
    try {
      const stat4 = await fs5.stat(filePath);
      if (cursor.isZst) {
        if (stat4.size < cursor.lastFileSize) {
          cursor.decompressedOffset = 0;
          cursor.partialLine = "";
        }
        if (stat4.size === cursor.lastFileSize) return;
        const decomp = await decompressZstFile(filePath);
        if (!decomp) return;
        if (decomp.length < cursor.decompressedOffset) {
          cursor.decompressedOffset = 0;
          cursor.partialLine = "";
        }
        if (decomp.length === cursor.decompressedOffset) {
          cursor.lastFileSize = stat4.size;
          return;
        }
        const remaining2 = decomp.length - cursor.decompressedOffset;
        let slice = decomp.subarray(
          cursor.decompressedOffset,
          cursor.decompressedOffset + Math.min(remaining2, MAX_POLL_CHUNK_BYTES)
        );
        if (remaining2 > MAX_POLL_CHUNK_BYTES) {
          const lastNl = slice.lastIndexOf(10);
          if (lastNl >= 0) slice = slice.subarray(0, lastNl + 1);
        }
        cursor.decompressedOffset += slice.length;
        if (cursor.decompressedOffset >= decomp.length) {
          cursor.lastFileSize = stat4.size;
        }
        this.consumeUtf8Chunk(cursor, slice);
        return;
      }
      if (stat4.size < cursor.offset) {
        cursor.offset = 0;
        cursor.partialLine = "";
      }
      if (stat4.size === cursor.offset) return;
      const remaining = stat4.size - cursor.offset;
      let buf = await readRangeWithRetry(filePath, cursor.offset, Math.min(remaining, MAX_POLL_CHUNK_BYTES));
      if (remaining > MAX_POLL_CHUNK_BYTES) {
        const lastNl = buf.lastIndexOf(10);
        if (lastNl >= 0) buf = buf.subarray(0, lastNl + 1);
      }
      cursor.offset += buf.length;
      this.consumeUtf8Chunk(cursor, buf);
    } catch (err) {
      this.onError?.(err);
    }
  }
  consumeUtf8Chunk(cursor, buf) {
    const chunk = cursor.partialLine + buf.toString("utf8");
    const lines = chunk.split("\n");
    cursor.partialLine = lines.pop() ?? "";
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      this.processLine(cursor, trimmed);
    }
  }
  /**
   * Codex subagent sessions reference their parent thread id in session_meta.
   * Map that uuid to the parent's convId (rollout-<ts>-<uuid>) when it is known.
   */
  bindCodexParent(cursor, payload) {
    if (!payload) return;
    if (typeof payload.id === "string" && payload.id) cursor.sessionUuid = payload.id;
    const src = payload.source;
    const parentUuid = src?.subagent?.thread_spawn?.parent_thread_id ?? (typeof payload.forked_from_id === "string" ? payload.forked_from_id : void 0);
    if (!parentUuid) return;
    for (const other of this.cursors.values()) {
      if (other !== cursor && (other.sessionUuid === parentUuid || other.convId.endsWith(`-${parentUuid}`))) {
        this.subagentRegistry?.registerParent(cursor.convId, other.convId);
        return;
      }
    }
  }
  hasAnyMatchedCursor() {
    if (this.matchedConvIds.size > 0) return true;
    for (const c of this.cursors.values()) {
      if (c.workspaceAffinity === "match") return true;
    }
    return false;
  }
  recordCodexUsage(cursor, parsed) {
    const usage = parsed.payload?.info?.last_token_usage;
    if (!usage) return;
    const inputTotal = typeof usage.input_tokens === "number" && usage.input_tokens >= 0 ? usage.input_tokens : 0;
    const cached = typeof usage.cached_input_tokens === "number" && usage.cached_input_tokens >= 0 ? Math.min(usage.cached_input_tokens, inputTotal) : 0;
    const output = typeof usage.output_tokens === "number" && usage.output_tokens >= 0 ? usage.output_tokens : void 0;
    this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
      provider: "codex",
      stepKey: parsed.timestamp ? `tok:${parsed.timestamp}` : void 0,
      model: cursor.model,
      inputTokens: Math.max(0, inputTotal - cached),
      cacheReadTokens: cached,
      contextTokens: inputTotal,
      outputTokens: output
    });
  }
  processLine(cursor, rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    const root = this.getWorkspaceRoot();
    if (parsed.type === "session_meta") {
      this.bindCodexParent(cursor, parsed.payload);
      if (parsed.payload?.cwd) {
        cursor.cwd = parsed.payload.cwd;
        if (root) {
          if (isPathInsideWorkspace(parsed.payload.cwd, root)) {
            cursor.workspaceAffinity = "match";
            this.matchedConvIds.add(cursor.convId);
          } else if (!isSharedSystemPath(parsed.payload.cwd)) {
            cursor.workspaceAffinity = "other";
          }
        }
      }
      return;
    }
    if (parsed.type === "turn_context") {
      if (parsed.payload?.model) cursor.model = parsed.payload.model;
      if (parsed.payload?.cwd) {
        cursor.cwd = parsed.payload.cwd;
        if (root) {
          if (isPathInsideWorkspace(parsed.payload.cwd, root)) {
            cursor.workspaceAffinity = "match";
            this.matchedConvIds.add(cursor.convId);
          } else if (cursor.workspaceAffinity === "unknown" && !isSharedSystemPath(parsed.payload.cwd)) {
            cursor.workspaceAffinity = "other";
          }
        }
      }
      return;
    }
    if (this.matchedConvIds.has(cursor.convId) || this.subagentRegistry?.hasAgent(cursor.convId)) {
      cursor.workspaceAffinity = "match";
    }
    let callWorkdir;
    let skipCall = false;
    if (root && parsed.type === "response_item" && parsed.payload && (parsed.payload.type === "function_call" || parsed.payload.type === "custom_tool_call") && parsed.payload.name) {
      const callArgs = parseCallArguments(parsed.payload.arguments ?? parsed.payload.input);
      const rawWorkdir = unwrapArgString(callArgs.workdir) ?? unwrapArgString(callArgs.cwd);
      if (rawWorkdir) {
        const base = cursor.cwd && isPathInsideWorkspace(cursor.cwd, root) ? cursor.cwd : root;
        callWorkdir = /^[A-Za-z]:[\\\\/]/.test(rawWorkdir) || path4.isAbsolute(rawWorkdir) ? rawWorkdir : /^[A-Za-z]:/.test(base) ? path4.win32.resolve(base, rawWorkdir) : path4.resolve(base, rawWorkdir);
        if (isPathInsideWorkspace(callWorkdir, root)) {
          if (cursor.workspaceAffinity !== "match") {
            cursor.workspaceAffinity = "match";
            this.matchedConvIds.add(cursor.convId);
          }
        } else {
          skipCall = true;
        }
      }
    }
    if (skipCall) return;
    if (cursor.workspaceAffinity === "other") return;
    if (cursor.workspaceAffinity === "unknown" && this.hasAnyMatchedCursor()) return;
    if (parsed.type === "event_msg" && parsed.payload) {
      if (parsed.payload.type === "token_count") {
        this.recordCodexUsage(cursor, parsed);
      } else if (parsed.payload.type === "agent_reasoning" && typeof parsed.payload.text === "string") {
        this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
          provider: "codex",
          model: cursor.model,
          thinking: parsed.payload.text
        });
      }
      return;
    }
    if (parsed.type !== "response_item" || !parsed.payload) return;
    const payload = parsed.payload;
    if ((payload.type === "function_call_output" || payload.type === "custom_tool_call_output") && payload.call_id) {
      const cmdId = cursor.commandByCallId.get(payload.call_id);
      if (cmdId) {
        cursor.commandByCallId.delete(payload.call_id);
        const output = typeof payload.output === "string" ? payload.output : "";
        this.commandStore?.completeCommand(cmdId, output, extractExitCodeFromOutput(output));
      }
      return;
    }
    if (payload.type !== "function_call" && payload.type !== "custom_tool_call") return;
    if (!payload.name) return;
    if (payload.call_id) {
      if (cursor.seenCallIds.has(payload.call_id)) return;
      cursor.seenCallIds.add(payload.call_id);
      if (cursor.seenCallIds.size > 2e3) {
        const oldest = cursor.seenCallIds.values().next().value;
        if (oldest !== void 0) cursor.seenCallIds.delete(oldest);
      }
    }
    const agent = this.subagentRegistry?.touchAgent(cursor.convId, cursor.model, "codex");
    const lowerName = payload.name.toLowerCase();
    const effectiveCwd = root && callWorkdir && isPathInsideWorkspace(callWorkdir, root) ? callWorkdir : root && cursor.cwd && isPathInsideWorkspace(cursor.cwd, root) ? cursor.cwd : root ?? "";
    const rawArgs = payload.arguments ?? payload.input;
    const args = parseCallArguments(rawArgs);
    if (lowerName === "apply_patch") {
      if (!root) return;
      const patchText = typeof rawArgs === "string" ? unwrapArgString(args.patch) ?? unwrapArgString(args.input) ?? rawArgs : unwrapArgString(args.patch) ?? unwrapArgString(args.input) ?? "";
      const actions = parseApplyPatchActions(patchText);
      const baseCwd = effectiveCwd || root;
      for (const item of actions) {
        const isWinBase = /^[A-Za-z]:[\\/]/.test(baseCwd);
        const absPath = isWinBase ? path4.win32.isAbsolute(item.filePath) ? item.filePath : path4.win32.resolve(baseCwd, item.filePath) : path4.isAbsolute(item.filePath) ? item.filePath : path4.resolve(baseCwd, item.filePath);
        const relPath = toWorkspaceRelative(absPath, root);
        if (!relPath) continue;
        cursor.workspaceAffinity = "match";
        this.matchedConvIds.add(cursor.convId);
        const verb = item.action === "creating" ? "Created" : item.action === "deleting" ? "Deleted" : "Modified";
        this.subagentRegistry?.recordFileTouch(cursor.convId, relPath, verb, item.action, "codex");
        this.onEvent({
          kind: "tool_end",
          toolName: "apply_patch",
          filePath: absPath,
          relPath,
          action: item.action,
          timestamp: Date.now(),
          source: "transcript",
          ...agent ? {
            agentId: agent.id,
            agentRole: agent.role,
            ...agent.model ? { agentModel: agent.model } : {},
            agentColor: agent.color
          } : {},
          provider: "codex"
        });
      }
      return;
    }
    if ((lowerName === "shell" || lowerName === "shell_command" || lowerName === "exec_command" || lowerName === "container.exec") && this.commandStore && agent) {
      const commandLine = extractCommandString(args);
      const toolSummary = commandLine ? commandLine.slice(0, 48) : "Codex shell command";
      const entry = this.commandStore.startCommand({
        agent,
        commandLine,
        toolSummary
      });
      if (payload.call_id) {
        cursor.commandByCallId.set(payload.call_id, entry.id);
      }
      this.subagentRegistry?.recordTimelineEvent({
        timestamp: Date.now(),
        agentId: agent.id,
        agentRole: agent.role,
        agentColor: agent.color,
        provider: "codex",
        kind: "tool",
        title: `Shell: ${toolSummary}`,
        ...commandLine ? { detail: commandLine } : {}
      });
      if (root && commandLine) {
        const fileActions = extractWorkspaceFileActions(commandLine, root, { workdir: effectiveCwd });
        for (const { relPath, action: fileAction } of fileActions) {
          this.subagentRegistry?.recordFileTouch(
            cursor.convId,
            relPath,
            verbForAction(fileAction),
            fileAction,
            "codex"
          );
          this.onEvent({
            kind: "tool_end",
            toolName: payload.name,
            filePath: path4.resolve(root, relPath),
            relPath,
            action: fileAction,
            timestamp: Date.now(),
            source: "transcript",
            agentId: agent.id,
            agentRole: agent.role,
            ...agent.model ? { agentModel: agent.model } : {},
            agentColor: agent.color,
            provider: "codex"
          });
        }
      }
      return;
    }
    if (!root) return;
    const ev = mapToolCallToEvent(
      "tool_end",
      payload.name,
      args,
      root,
      "transcript"
    );
    if (ev) {
      ev.provider = "codex";
      if (agent) {
        ev.agentId = agent.id;
        ev.agentRole = agent.role;
        if (agent.model) ev.agentModel = agent.model;
        ev.agentColor = agent.color;
        const verb = ev.action === "reading" ? "Read" : ev.action === "creating" ? "Created" : ev.action === "deleting" ? "Deleted" : "Modified";
        this.subagentRegistry?.recordFileTouch(cursor.convId, ev.relPath, verb, ev.action, "codex");
      }
      this.onEvent(ev);
    }
  }
  setActiveFileForTest(filePath, initialOffset = 0) {
    this.cursors.clear();
    this.matchedConvIds.clear();
    const isZst = filePath.endsWith(".jsonl.zst");
    const baseId = isZst ? path4.basename(filePath, ".jsonl.zst") : path4.basename(filePath, ".jsonl");
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: "",
      isZst,
      lastFileSize: 0,
      decompressedOffset: initialOffset,
      convId: `codex:${baseId}`,
      workspaceAffinity: "unknown",
      seenCallIds: /* @__PURE__ */ new Set(),
      commandByCallId: /* @__PURE__ */ new Map()
    });
  }
};

// src/worker/adapters/fs-fallback-adapter.ts
import path6 from "node:path";

// node_modules/chokidar/esm/index.js
import { stat as statcb } from "fs";
import { stat as stat3, readdir as readdir2 } from "fs/promises";
import { EventEmitter } from "events";
import * as sysPath2 from "path";

// node_modules/readdirp/esm/index.js
import { stat, lstat, readdir, realpath } from "node:fs/promises";
import { Readable } from "node:stream";
import { resolve as presolve, relative as prelative, join as pjoin, sep as psep } from "node:path";
var EntryTypes = {
  FILE_TYPE: "files",
  DIR_TYPE: "directories",
  FILE_DIR_TYPE: "files_directories",
  EVERYTHING_TYPE: "all"
};
var defaultOptions = {
  root: ".",
  fileFilter: (_entryInfo) => true,
  directoryFilter: (_entryInfo) => true,
  type: EntryTypes.FILE_TYPE,
  lstat: false,
  depth: 2147483648,
  alwaysStat: false,
  highWaterMark: 4096
};
Object.freeze(defaultOptions);
var RECURSIVE_ERROR_CODE = "READDIRP_RECURSIVE_ERROR";
var NORMAL_FLOW_ERRORS = /* @__PURE__ */ new Set(["ENOENT", "EPERM", "EACCES", "ELOOP", RECURSIVE_ERROR_CODE]);
var ALL_TYPES = [
  EntryTypes.DIR_TYPE,
  EntryTypes.EVERYTHING_TYPE,
  EntryTypes.FILE_DIR_TYPE,
  EntryTypes.FILE_TYPE
];
var DIR_TYPES = /* @__PURE__ */ new Set([
  EntryTypes.DIR_TYPE,
  EntryTypes.EVERYTHING_TYPE,
  EntryTypes.FILE_DIR_TYPE
]);
var FILE_TYPES = /* @__PURE__ */ new Set([
  EntryTypes.EVERYTHING_TYPE,
  EntryTypes.FILE_DIR_TYPE,
  EntryTypes.FILE_TYPE
]);
var isNormalFlowError = (error) => NORMAL_FLOW_ERRORS.has(error.code);
var wantBigintFsStats = process.platform === "win32";
var emptyFn = (_entryInfo) => true;
var normalizeFilter = (filter) => {
  if (filter === void 0)
    return emptyFn;
  if (typeof filter === "function")
    return filter;
  if (typeof filter === "string") {
    const fl = filter.trim();
    return (entry) => entry.basename === fl;
  }
  if (Array.isArray(filter)) {
    const trItems = filter.map((item) => item.trim());
    return (entry) => trItems.some((f) => entry.basename === f);
  }
  return emptyFn;
};
var ReaddirpStream = class extends Readable {
  constructor(options = {}) {
    super({
      objectMode: true,
      autoDestroy: true,
      highWaterMark: options.highWaterMark
    });
    const opts = { ...defaultOptions, ...options };
    const { root, type } = opts;
    this._fileFilter = normalizeFilter(opts.fileFilter);
    this._directoryFilter = normalizeFilter(opts.directoryFilter);
    const statMethod = opts.lstat ? lstat : stat;
    if (wantBigintFsStats) {
      this._stat = (path14) => statMethod(path14, { bigint: true });
    } else {
      this._stat = statMethod;
    }
    this._maxDepth = opts.depth ?? defaultOptions.depth;
    this._wantsDir = type ? DIR_TYPES.has(type) : false;
    this._wantsFile = type ? FILE_TYPES.has(type) : false;
    this._wantsEverything = type === EntryTypes.EVERYTHING_TYPE;
    this._root = presolve(root);
    this._isDirent = !opts.alwaysStat;
    this._statsProp = this._isDirent ? "dirent" : "stats";
    this._rdOptions = { encoding: "utf8", withFileTypes: this._isDirent };
    this.parents = [this._exploreDir(root, 1)];
    this.reading = false;
    this.parent = void 0;
  }
  async _read(batch) {
    if (this.reading)
      return;
    this.reading = true;
    try {
      while (!this.destroyed && batch > 0) {
        const par = this.parent;
        const fil = par && par.files;
        if (fil && fil.length > 0) {
          const { path: path14, depth } = par;
          const slice = fil.splice(0, batch).map((dirent) => this._formatEntry(dirent, path14));
          const awaited = await Promise.all(slice);
          for (const entry of awaited) {
            if (!entry)
              continue;
            if (this.destroyed)
              return;
            const entryType = await this._getEntryType(entry);
            if (entryType === "directory" && this._directoryFilter(entry)) {
              if (depth <= this._maxDepth) {
                this.parents.push(this._exploreDir(entry.fullPath, depth + 1));
              }
              if (this._wantsDir) {
                this.push(entry);
                batch--;
              }
            } else if ((entryType === "file" || this._includeAsFile(entry)) && this._fileFilter(entry)) {
              if (this._wantsFile) {
                this.push(entry);
                batch--;
              }
            }
          }
        } else {
          const parent = this.parents.pop();
          if (!parent) {
            this.push(null);
            break;
          }
          this.parent = await parent;
          if (this.destroyed)
            return;
        }
      }
    } catch (error) {
      this.destroy(error);
    } finally {
      this.reading = false;
    }
  }
  async _exploreDir(path14, depth) {
    let files;
    try {
      files = await readdir(path14, this._rdOptions);
    } catch (error) {
      this._onError(error);
    }
    return { files, depth, path: path14 };
  }
  async _formatEntry(dirent, path14) {
    let entry;
    const basename3 = this._isDirent ? dirent.name : dirent;
    try {
      const fullPath = presolve(pjoin(path14, basename3));
      entry = { path: prelative(this._root, fullPath), fullPath, basename: basename3 };
      entry[this._statsProp] = this._isDirent ? dirent : await this._stat(fullPath);
    } catch (err) {
      this._onError(err);
      return;
    }
    return entry;
  }
  _onError(err) {
    if (isNormalFlowError(err) && !this.destroyed) {
      this.emit("warn", err);
    } else {
      this.destroy(err);
    }
  }
  async _getEntryType(entry) {
    if (!entry && this._statsProp in entry) {
      return "";
    }
    const stats = entry[this._statsProp];
    if (stats.isFile())
      return "file";
    if (stats.isDirectory())
      return "directory";
    if (stats && stats.isSymbolicLink()) {
      const full = entry.fullPath;
      try {
        const entryRealPath = await realpath(full);
        const entryRealPathStats = await lstat(entryRealPath);
        if (entryRealPathStats.isFile()) {
          return "file";
        }
        if (entryRealPathStats.isDirectory()) {
          const len = entryRealPath.length;
          if (full.startsWith(entryRealPath) && full.substr(len, 1) === psep) {
            const recursiveError = new Error(`Circular symlink detected: "${full}" points to "${entryRealPath}"`);
            recursiveError.code = RECURSIVE_ERROR_CODE;
            return this._onError(recursiveError);
          }
          return "directory";
        }
      } catch (error) {
        this._onError(error);
        return "";
      }
    }
  }
  _includeAsFile(entry) {
    const stats = entry && entry[this._statsProp];
    return stats && this._wantsEverything && !stats.isDirectory();
  }
};
function readdirp(root, options = {}) {
  let type = options.entryType || options.type;
  if (type === "both")
    type = EntryTypes.FILE_DIR_TYPE;
  if (type)
    options.type = type;
  if (!root) {
    throw new Error("readdirp: root argument is required. Usage: readdirp(root, options)");
  } else if (typeof root !== "string") {
    throw new TypeError("readdirp: root argument must be a string. Usage: readdirp(root, options)");
  } else if (type && !ALL_TYPES.includes(type)) {
    throw new Error(`readdirp: Invalid type passed. Use one of ${ALL_TYPES.join(", ")}`);
  }
  options.root = root;
  return new ReaddirpStream(options);
}

// node_modules/chokidar/esm/handler.js
import { watchFile, unwatchFile, watch as fs_watch } from "fs";
import { open, stat as stat2, lstat as lstat2, realpath as fsrealpath } from "fs/promises";
import * as sysPath from "path";
import { type as osType } from "os";
var STR_DATA = "data";
var STR_END = "end";
var STR_CLOSE = "close";
var EMPTY_FN = () => {
};
var pl = process.platform;
var isWindows = pl === "win32";
var isMacos = pl === "darwin";
var isLinux = pl === "linux";
var isFreeBSD = pl === "freebsd";
var isIBMi = osType() === "OS400";
var EVENTS = {
  ALL: "all",
  READY: "ready",
  ADD: "add",
  CHANGE: "change",
  ADD_DIR: "addDir",
  UNLINK: "unlink",
  UNLINK_DIR: "unlinkDir",
  RAW: "raw",
  ERROR: "error"
};
var EV = EVENTS;
var THROTTLE_MODE_WATCH = "watch";
var statMethods = { lstat: lstat2, stat: stat2 };
var KEY_LISTENERS = "listeners";
var KEY_ERR = "errHandlers";
var KEY_RAW = "rawEmitters";
var HANDLER_KEYS = [KEY_LISTENERS, KEY_ERR, KEY_RAW];
var binaryExtensions = /* @__PURE__ */ new Set([
  "3dm",
  "3ds",
  "3g2",
  "3gp",
  "7z",
  "a",
  "aac",
  "adp",
  "afdesign",
  "afphoto",
  "afpub",
  "ai",
  "aif",
  "aiff",
  "alz",
  "ape",
  "apk",
  "appimage",
  "ar",
  "arj",
  "asf",
  "au",
  "avi",
  "bak",
  "baml",
  "bh",
  "bin",
  "bk",
  "bmp",
  "btif",
  "bz2",
  "bzip2",
  "cab",
  "caf",
  "cgm",
  "class",
  "cmx",
  "cpio",
  "cr2",
  "cur",
  "dat",
  "dcm",
  "deb",
  "dex",
  "djvu",
  "dll",
  "dmg",
  "dng",
  "doc",
  "docm",
  "docx",
  "dot",
  "dotm",
  "dra",
  "DS_Store",
  "dsk",
  "dts",
  "dtshd",
  "dvb",
  "dwg",
  "dxf",
  "ecelp4800",
  "ecelp7470",
  "ecelp9600",
  "egg",
  "eol",
  "eot",
  "epub",
  "exe",
  "f4v",
  "fbs",
  "fh",
  "fla",
  "flac",
  "flatpak",
  "fli",
  "flv",
  "fpx",
  "fst",
  "fvt",
  "g3",
  "gh",
  "gif",
  "graffle",
  "gz",
  "gzip",
  "h261",
  "h263",
  "h264",
  "icns",
  "ico",
  "ief",
  "img",
  "ipa",
  "iso",
  "jar",
  "jpeg",
  "jpg",
  "jpgv",
  "jpm",
  "jxr",
  "key",
  "ktx",
  "lha",
  "lib",
  "lvp",
  "lz",
  "lzh",
  "lzma",
  "lzo",
  "m3u",
  "m4a",
  "m4v",
  "mar",
  "mdi",
  "mht",
  "mid",
  "midi",
  "mj2",
  "mka",
  "mkv",
  "mmr",
  "mng",
  "mobi",
  "mov",
  "movie",
  "mp3",
  "mp4",
  "mp4a",
  "mpeg",
  "mpg",
  "mpga",
  "mxu",
  "nef",
  "npx",
  "numbers",
  "nupkg",
  "o",
  "odp",
  "ods",
  "odt",
  "oga",
  "ogg",
  "ogv",
  "otf",
  "ott",
  "pages",
  "pbm",
  "pcx",
  "pdb",
  "pdf",
  "pea",
  "pgm",
  "pic",
  "png",
  "pnm",
  "pot",
  "potm",
  "potx",
  "ppa",
  "ppam",
  "ppm",
  "pps",
  "ppsm",
  "ppsx",
  "ppt",
  "pptm",
  "pptx",
  "psd",
  "pya",
  "pyc",
  "pyo",
  "pyv",
  "qt",
  "rar",
  "ras",
  "raw",
  "resources",
  "rgb",
  "rip",
  "rlc",
  "rmf",
  "rmvb",
  "rpm",
  "rtf",
  "rz",
  "s3m",
  "s7z",
  "scpt",
  "sgi",
  "shar",
  "snap",
  "sil",
  "sketch",
  "slk",
  "smv",
  "snk",
  "so",
  "stl",
  "suo",
  "sub",
  "swf",
  "tar",
  "tbz",
  "tbz2",
  "tga",
  "tgz",
  "thmx",
  "tif",
  "tiff",
  "tlz",
  "ttc",
  "ttf",
  "txz",
  "udf",
  "uvh",
  "uvi",
  "uvm",
  "uvp",
  "uvs",
  "uvu",
  "viv",
  "vob",
  "war",
  "wav",
  "wax",
  "wbmp",
  "wdp",
  "weba",
  "webm",
  "webp",
  "whl",
  "wim",
  "wm",
  "wma",
  "wmv",
  "wmx",
  "woff",
  "woff2",
  "wrm",
  "wvx",
  "xbm",
  "xif",
  "xla",
  "xlam",
  "xls",
  "xlsb",
  "xlsm",
  "xlsx",
  "xlt",
  "xltm",
  "xltx",
  "xm",
  "xmind",
  "xpi",
  "xpm",
  "xwd",
  "xz",
  "z",
  "zip",
  "zipx"
]);
var isBinaryPath = (filePath) => binaryExtensions.has(sysPath.extname(filePath).slice(1).toLowerCase());
var foreach = (val, fn) => {
  if (val instanceof Set) {
    val.forEach(fn);
  } else {
    fn(val);
  }
};
var addAndConvert = (main, prop, item) => {
  let container = main[prop];
  if (!(container instanceof Set)) {
    main[prop] = container = /* @__PURE__ */ new Set([container]);
  }
  container.add(item);
};
var clearItem = (cont) => (key) => {
  const set = cont[key];
  if (set instanceof Set) {
    set.clear();
  } else {
    delete cont[key];
  }
};
var delFromSet = (main, prop, item) => {
  const container = main[prop];
  if (container instanceof Set) {
    container.delete(item);
  } else if (container === item) {
    delete main[prop];
  }
};
var isEmptySet = (val) => val instanceof Set ? val.size === 0 : !val;
var FsWatchInstances = /* @__PURE__ */ new Map();
function createFsWatchInstance(path14, options, listener, errHandler, emitRaw) {
  const handleEvent = (rawEvent, evPath) => {
    listener(path14);
    emitRaw(rawEvent, evPath, { watchedPath: path14 });
    if (evPath && path14 !== evPath) {
      fsWatchBroadcast(sysPath.resolve(path14, evPath), KEY_LISTENERS, sysPath.join(path14, evPath));
    }
  };
  try {
    return fs_watch(path14, {
      persistent: options.persistent
    }, handleEvent);
  } catch (error) {
    errHandler(error);
    return void 0;
  }
}
var fsWatchBroadcast = (fullPath, listenerType, val1, val2, val3) => {
  const cont = FsWatchInstances.get(fullPath);
  if (!cont)
    return;
  foreach(cont[listenerType], (listener) => {
    listener(val1, val2, val3);
  });
};
var setFsWatchListener = (path14, fullPath, options, handlers) => {
  const { listener, errHandler, rawEmitter } = handlers;
  let cont = FsWatchInstances.get(fullPath);
  let watcher;
  if (!options.persistent) {
    watcher = createFsWatchInstance(path14, options, listener, errHandler, rawEmitter);
    if (!watcher)
      return;
    return watcher.close.bind(watcher);
  }
  if (cont) {
    addAndConvert(cont, KEY_LISTENERS, listener);
    addAndConvert(cont, KEY_ERR, errHandler);
    addAndConvert(cont, KEY_RAW, rawEmitter);
  } else {
    watcher = createFsWatchInstance(
      path14,
      options,
      fsWatchBroadcast.bind(null, fullPath, KEY_LISTENERS),
      errHandler,
      // no need to use broadcast here
      fsWatchBroadcast.bind(null, fullPath, KEY_RAW)
    );
    if (!watcher)
      return;
    watcher.on(EV.ERROR, async (error) => {
      const broadcastErr = fsWatchBroadcast.bind(null, fullPath, KEY_ERR);
      if (cont)
        cont.watcherUnusable = true;
      if (isWindows && error.code === "EPERM") {
        try {
          const fd = await open(path14, "r");
          await fd.close();
          broadcastErr(error);
        } catch (err) {
        }
      } else {
        broadcastErr(error);
      }
    });
    cont = {
      listeners: listener,
      errHandlers: errHandler,
      rawEmitters: rawEmitter,
      watcher
    };
    FsWatchInstances.set(fullPath, cont);
  }
  return () => {
    delFromSet(cont, KEY_LISTENERS, listener);
    delFromSet(cont, KEY_ERR, errHandler);
    delFromSet(cont, KEY_RAW, rawEmitter);
    if (isEmptySet(cont.listeners)) {
      cont.watcher.close();
      FsWatchInstances.delete(fullPath);
      HANDLER_KEYS.forEach(clearItem(cont));
      cont.watcher = void 0;
      Object.freeze(cont);
    }
  };
};
var FsWatchFileInstances = /* @__PURE__ */ new Map();
var setFsWatchFileListener = (path14, fullPath, options, handlers) => {
  const { listener, rawEmitter } = handlers;
  let cont = FsWatchFileInstances.get(fullPath);
  const copts = cont && cont.options;
  if (copts && (copts.persistent < options.persistent || copts.interval > options.interval)) {
    unwatchFile(fullPath);
    cont = void 0;
  }
  if (cont) {
    addAndConvert(cont, KEY_LISTENERS, listener);
    addAndConvert(cont, KEY_RAW, rawEmitter);
  } else {
    cont = {
      listeners: listener,
      rawEmitters: rawEmitter,
      options,
      watcher: watchFile(fullPath, options, (curr, prev) => {
        foreach(cont.rawEmitters, (rawEmitter2) => {
          rawEmitter2(EV.CHANGE, fullPath, { curr, prev });
        });
        const currmtime = curr.mtimeMs;
        if (curr.size !== prev.size || currmtime > prev.mtimeMs || currmtime === 0) {
          foreach(cont.listeners, (listener2) => listener2(path14, curr));
        }
      })
    };
    FsWatchFileInstances.set(fullPath, cont);
  }
  return () => {
    delFromSet(cont, KEY_LISTENERS, listener);
    delFromSet(cont, KEY_RAW, rawEmitter);
    if (isEmptySet(cont.listeners)) {
      FsWatchFileInstances.delete(fullPath);
      unwatchFile(fullPath);
      cont.options = cont.watcher = void 0;
      Object.freeze(cont);
    }
  };
};
var NodeFsHandler = class {
  constructor(fsW) {
    this.fsw = fsW;
    this._boundHandleError = (error) => fsW._handleError(error);
  }
  /**
   * Watch file for changes with fs_watchFile or fs_watch.
   * @param path to file or dir
   * @param listener on fs change
   * @returns closer for the watcher instance
   */
  _watchWithNodeFs(path14, listener) {
    const opts = this.fsw.options;
    const directory = sysPath.dirname(path14);
    const basename3 = sysPath.basename(path14);
    const parent = this.fsw._getWatchedDir(directory);
    parent.add(basename3);
    const absolutePath = sysPath.resolve(path14);
    const options = {
      persistent: opts.persistent
    };
    if (!listener)
      listener = EMPTY_FN;
    let closer;
    if (opts.usePolling) {
      const enableBin = opts.interval !== opts.binaryInterval;
      options.interval = enableBin && isBinaryPath(basename3) ? opts.binaryInterval : opts.interval;
      closer = setFsWatchFileListener(path14, absolutePath, options, {
        listener,
        rawEmitter: this.fsw._emitRaw
      });
    } else {
      closer = setFsWatchListener(path14, absolutePath, options, {
        listener,
        errHandler: this._boundHandleError,
        rawEmitter: this.fsw._emitRaw
      });
    }
    return closer;
  }
  /**
   * Watch a file and emit add event if warranted.
   * @returns closer for the watcher instance
   */
  _handleFile(file, stats, initialAdd) {
    if (this.fsw.closed) {
      return;
    }
    const dirname3 = sysPath.dirname(file);
    const basename3 = sysPath.basename(file);
    const parent = this.fsw._getWatchedDir(dirname3);
    let prevStats = stats;
    if (parent.has(basename3))
      return;
    const listener = async (path14, newStats) => {
      if (!this.fsw._throttle(THROTTLE_MODE_WATCH, file, 5))
        return;
      if (!newStats || newStats.mtimeMs === 0) {
        try {
          const newStats2 = await stat2(file);
          if (this.fsw.closed)
            return;
          const at = newStats2.atimeMs;
          const mt = newStats2.mtimeMs;
          if (!at || at <= mt || mt !== prevStats.mtimeMs) {
            this.fsw._emit(EV.CHANGE, file, newStats2);
          }
          if ((isMacos || isLinux || isFreeBSD) && prevStats.ino !== newStats2.ino) {
            this.fsw._closeFile(path14);
            prevStats = newStats2;
            const closer2 = this._watchWithNodeFs(file, listener);
            if (closer2)
              this.fsw._addPathCloser(path14, closer2);
          } else {
            prevStats = newStats2;
          }
        } catch (error) {
          this.fsw._remove(dirname3, basename3);
        }
      } else if (parent.has(basename3)) {
        const at = newStats.atimeMs;
        const mt = newStats.mtimeMs;
        if (!at || at <= mt || mt !== prevStats.mtimeMs) {
          this.fsw._emit(EV.CHANGE, file, newStats);
        }
        prevStats = newStats;
      }
    };
    const closer = this._watchWithNodeFs(file, listener);
    if (!(initialAdd && this.fsw.options.ignoreInitial) && this.fsw._isntIgnored(file)) {
      if (!this.fsw._throttle(EV.ADD, file, 0))
        return;
      this.fsw._emit(EV.ADD, file, stats);
    }
    return closer;
  }
  /**
   * Handle symlinks encountered while reading a dir.
   * @param entry returned by readdirp
   * @param directory path of dir being read
   * @param path of this item
   * @param item basename of this item
   * @returns true if no more processing is needed for this entry.
   */
  async _handleSymlink(entry, directory, path14, item) {
    if (this.fsw.closed) {
      return;
    }
    const full = entry.fullPath;
    const dir = this.fsw._getWatchedDir(directory);
    if (!this.fsw.options.followSymlinks) {
      this.fsw._incrReadyCount();
      let linkPath;
      try {
        linkPath = await fsrealpath(path14);
      } catch (e) {
        this.fsw._emitReady();
        return true;
      }
      if (this.fsw.closed)
        return;
      if (dir.has(item)) {
        if (this.fsw._symlinkPaths.get(full) !== linkPath) {
          this.fsw._symlinkPaths.set(full, linkPath);
          this.fsw._emit(EV.CHANGE, path14, entry.stats);
        }
      } else {
        dir.add(item);
        this.fsw._symlinkPaths.set(full, linkPath);
        this.fsw._emit(EV.ADD, path14, entry.stats);
      }
      this.fsw._emitReady();
      return true;
    }
    if (this.fsw._symlinkPaths.has(full)) {
      return true;
    }
    this.fsw._symlinkPaths.set(full, true);
  }
  _handleRead(directory, initialAdd, wh, target, dir, depth, throttler) {
    directory = sysPath.join(directory, "");
    throttler = this.fsw._throttle("readdir", directory, 1e3);
    if (!throttler)
      return;
    const previous = this.fsw._getWatchedDir(wh.path);
    const current = /* @__PURE__ */ new Set();
    let stream = this.fsw._readdirp(directory, {
      fileFilter: (entry) => wh.filterPath(entry),
      directoryFilter: (entry) => wh.filterDir(entry)
    });
    if (!stream)
      return;
    stream.on(STR_DATA, async (entry) => {
      if (this.fsw.closed) {
        stream = void 0;
        return;
      }
      const item = entry.path;
      let path14 = sysPath.join(directory, item);
      current.add(item);
      if (entry.stats.isSymbolicLink() && await this._handleSymlink(entry, directory, path14, item)) {
        return;
      }
      if (this.fsw.closed) {
        stream = void 0;
        return;
      }
      if (item === target || !target && !previous.has(item)) {
        this.fsw._incrReadyCount();
        path14 = sysPath.join(dir, sysPath.relative(dir, path14));
        this._addToNodeFs(path14, initialAdd, wh, depth + 1);
      }
    }).on(EV.ERROR, this._boundHandleError);
    return new Promise((resolve3, reject) => {
      if (!stream)
        return reject();
      stream.once(STR_END, () => {
        if (this.fsw.closed) {
          stream = void 0;
          return;
        }
        const wasThrottled = throttler ? throttler.clear() : false;
        resolve3(void 0);
        previous.getChildren().filter((item) => {
          return item !== directory && !current.has(item);
        }).forEach((item) => {
          this.fsw._remove(directory, item);
        });
        stream = void 0;
        if (wasThrottled)
          this._handleRead(directory, false, wh, target, dir, depth, throttler);
      });
    });
  }
  /**
   * Read directory to add / remove files from `@watched` list and re-read it on change.
   * @param dir fs path
   * @param stats
   * @param initialAdd
   * @param depth relative to user-supplied path
   * @param target child path targeted for watch
   * @param wh Common watch helpers for this path
   * @param realpath
   * @returns closer for the watcher instance.
   */
  async _handleDir(dir, stats, initialAdd, depth, target, wh, realpath2) {
    const parentDir = this.fsw._getWatchedDir(sysPath.dirname(dir));
    const tracked = parentDir.has(sysPath.basename(dir));
    if (!(initialAdd && this.fsw.options.ignoreInitial) && !target && !tracked) {
      this.fsw._emit(EV.ADD_DIR, dir, stats);
    }
    parentDir.add(sysPath.basename(dir));
    this.fsw._getWatchedDir(dir);
    let throttler;
    let closer;
    const oDepth = this.fsw.options.depth;
    if ((oDepth == null || depth <= oDepth) && !this.fsw._symlinkPaths.has(realpath2)) {
      if (!target) {
        await this._handleRead(dir, initialAdd, wh, target, dir, depth, throttler);
        if (this.fsw.closed)
          return;
      }
      closer = this._watchWithNodeFs(dir, (dirPath, stats2) => {
        if (stats2 && stats2.mtimeMs === 0)
          return;
        this._handleRead(dirPath, false, wh, target, dir, depth, throttler);
      });
    }
    return closer;
  }
  /**
   * Handle added file, directory, or glob pattern.
   * Delegates call to _handleFile / _handleDir after checks.
   * @param path to file or ir
   * @param initialAdd was the file added at watch instantiation?
   * @param priorWh depth relative to user-supplied path
   * @param depth Child path actually targeted for watch
   * @param target Child path actually targeted for watch
   */
  async _addToNodeFs(path14, initialAdd, priorWh, depth, target) {
    const ready = this.fsw._emitReady;
    if (this.fsw._isIgnored(path14) || this.fsw.closed) {
      ready();
      return false;
    }
    const wh = this.fsw._getWatchHelpers(path14);
    if (priorWh) {
      wh.filterPath = (entry) => priorWh.filterPath(entry);
      wh.filterDir = (entry) => priorWh.filterDir(entry);
    }
    try {
      const stats = await statMethods[wh.statMethod](wh.watchPath);
      if (this.fsw.closed)
        return;
      if (this.fsw._isIgnored(wh.watchPath, stats)) {
        ready();
        return false;
      }
      const follow = this.fsw.options.followSymlinks;
      let closer;
      if (stats.isDirectory()) {
        const absPath = sysPath.resolve(path14);
        const targetPath = follow ? await fsrealpath(path14) : path14;
        if (this.fsw.closed)
          return;
        closer = await this._handleDir(wh.watchPath, stats, initialAdd, depth, target, wh, targetPath);
        if (this.fsw.closed)
          return;
        if (absPath !== targetPath && targetPath !== void 0) {
          this.fsw._symlinkPaths.set(absPath, targetPath);
        }
      } else if (stats.isSymbolicLink()) {
        const targetPath = follow ? await fsrealpath(path14) : path14;
        if (this.fsw.closed)
          return;
        const parent = sysPath.dirname(wh.watchPath);
        this.fsw._getWatchedDir(parent).add(wh.watchPath);
        this.fsw._emit(EV.ADD, wh.watchPath, stats);
        closer = await this._handleDir(parent, stats, initialAdd, depth, path14, wh, targetPath);
        if (this.fsw.closed)
          return;
        if (targetPath !== void 0) {
          this.fsw._symlinkPaths.set(sysPath.resolve(path14), targetPath);
        }
      } else {
        closer = this._handleFile(wh.watchPath, stats, initialAdd);
      }
      ready();
      if (closer)
        this.fsw._addPathCloser(path14, closer);
      return false;
    } catch (error) {
      if (this.fsw._handleError(error)) {
        ready();
        return path14;
      }
    }
  }
};

// node_modules/chokidar/esm/index.js
var SLASH = "/";
var SLASH_SLASH = "//";
var ONE_DOT = ".";
var TWO_DOTS = "..";
var STRING_TYPE = "string";
var BACK_SLASH_RE = /\\/g;
var DOUBLE_SLASH_RE = /\/\//;
var DOT_RE = /\..*\.(sw[px])$|~$|\.subl.*\.tmp/;
var REPLACER_RE = /^\.[/\\]/;
function arrify(item) {
  return Array.isArray(item) ? item : [item];
}
var isMatcherObject = (matcher) => typeof matcher === "object" && matcher !== null && !(matcher instanceof RegExp);
function createPattern(matcher) {
  if (typeof matcher === "function")
    return matcher;
  if (typeof matcher === "string")
    return (string) => matcher === string;
  if (matcher instanceof RegExp)
    return (string) => matcher.test(string);
  if (typeof matcher === "object" && matcher !== null) {
    return (string) => {
      if (matcher.path === string)
        return true;
      if (matcher.recursive) {
        const relative3 = sysPath2.relative(matcher.path, string);
        if (!relative3) {
          return false;
        }
        return !relative3.startsWith("..") && !sysPath2.isAbsolute(relative3);
      }
      return false;
    };
  }
  return () => false;
}
function normalizePath(path14) {
  if (typeof path14 !== "string")
    throw new Error("string expected");
  path14 = sysPath2.normalize(path14);
  path14 = path14.replace(/\\/g, "/");
  let prepend = false;
  if (path14.startsWith("//"))
    prepend = true;
  const DOUBLE_SLASH_RE2 = /\/\//;
  while (path14.match(DOUBLE_SLASH_RE2))
    path14 = path14.replace(DOUBLE_SLASH_RE2, "/");
  if (prepend)
    path14 = "/" + path14;
  return path14;
}
function matchPatterns(patterns, testString, stats) {
  const path14 = normalizePath(testString);
  for (let index = 0; index < patterns.length; index++) {
    const pattern = patterns[index];
    if (pattern(path14, stats)) {
      return true;
    }
  }
  return false;
}
function anymatch(matchers, testString) {
  if (matchers == null) {
    throw new TypeError("anymatch: specify first argument");
  }
  const matchersArray = arrify(matchers);
  const patterns = matchersArray.map((matcher) => createPattern(matcher));
  if (testString == null) {
    return (testString2, stats) => {
      return matchPatterns(patterns, testString2, stats);
    };
  }
  return matchPatterns(patterns, testString);
}
var unifyPaths = (paths_) => {
  const paths = arrify(paths_).flat();
  if (!paths.every((p) => typeof p === STRING_TYPE)) {
    throw new TypeError(`Non-string provided as watch path: ${paths}`);
  }
  return paths.map(normalizePathToUnix);
};
var toUnix = (string) => {
  let str = string.replace(BACK_SLASH_RE, SLASH);
  let prepend = false;
  if (str.startsWith(SLASH_SLASH)) {
    prepend = true;
  }
  while (str.match(DOUBLE_SLASH_RE)) {
    str = str.replace(DOUBLE_SLASH_RE, SLASH);
  }
  if (prepend) {
    str = SLASH + str;
  }
  return str;
};
var normalizePathToUnix = (path14) => toUnix(sysPath2.normalize(toUnix(path14)));
var normalizeIgnored = (cwd = "") => (path14) => {
  if (typeof path14 === "string") {
    return normalizePathToUnix(sysPath2.isAbsolute(path14) ? path14 : sysPath2.join(cwd, path14));
  } else {
    return path14;
  }
};
var getAbsolutePath = (path14, cwd) => {
  if (sysPath2.isAbsolute(path14)) {
    return path14;
  }
  return sysPath2.join(cwd, path14);
};
var EMPTY_SET = Object.freeze(/* @__PURE__ */ new Set());
var DirEntry = class {
  constructor(dir, removeWatcher) {
    this.path = dir;
    this._removeWatcher = removeWatcher;
    this.items = /* @__PURE__ */ new Set();
  }
  add(item) {
    const { items } = this;
    if (!items)
      return;
    if (item !== ONE_DOT && item !== TWO_DOTS)
      items.add(item);
  }
  async remove(item) {
    const { items } = this;
    if (!items)
      return;
    items.delete(item);
    if (items.size > 0)
      return;
    const dir = this.path;
    try {
      await readdir2(dir);
    } catch (err) {
      if (this._removeWatcher) {
        this._removeWatcher(sysPath2.dirname(dir), sysPath2.basename(dir));
      }
    }
  }
  has(item) {
    const { items } = this;
    if (!items)
      return;
    return items.has(item);
  }
  getChildren() {
    const { items } = this;
    if (!items)
      return [];
    return [...items.values()];
  }
  dispose() {
    this.items.clear();
    this.path = "";
    this._removeWatcher = EMPTY_FN;
    this.items = EMPTY_SET;
    Object.freeze(this);
  }
};
var STAT_METHOD_F = "stat";
var STAT_METHOD_L = "lstat";
var WatchHelper = class {
  constructor(path14, follow, fsw) {
    this.fsw = fsw;
    const watchPath = path14;
    this.path = path14 = path14.replace(REPLACER_RE, "");
    this.watchPath = watchPath;
    this.fullWatchPath = sysPath2.resolve(watchPath);
    this.dirParts = [];
    this.dirParts.forEach((parts) => {
      if (parts.length > 1)
        parts.pop();
    });
    this.followSymlinks = follow;
    this.statMethod = follow ? STAT_METHOD_F : STAT_METHOD_L;
  }
  entryPath(entry) {
    return sysPath2.join(this.watchPath, sysPath2.relative(this.watchPath, entry.fullPath));
  }
  filterPath(entry) {
    const { stats } = entry;
    if (stats && stats.isSymbolicLink())
      return this.filterDir(entry);
    const resolvedPath = this.entryPath(entry);
    return this.fsw._isntIgnored(resolvedPath, stats) && this.fsw._hasReadPermissions(stats);
  }
  filterDir(entry) {
    return this.fsw._isntIgnored(this.entryPath(entry), entry.stats);
  }
};
var FSWatcher = class extends EventEmitter {
  // Not indenting methods for history sake; for now.
  constructor(_opts = {}) {
    super();
    this.closed = false;
    this._closers = /* @__PURE__ */ new Map();
    this._ignoredPaths = /* @__PURE__ */ new Set();
    this._throttled = /* @__PURE__ */ new Map();
    this._streams = /* @__PURE__ */ new Set();
    this._symlinkPaths = /* @__PURE__ */ new Map();
    this._watched = /* @__PURE__ */ new Map();
    this._pendingWrites = /* @__PURE__ */ new Map();
    this._pendingUnlinks = /* @__PURE__ */ new Map();
    this._readyCount = 0;
    this._readyEmitted = false;
    const awf = _opts.awaitWriteFinish;
    const DEF_AWF = { stabilityThreshold: 2e3, pollInterval: 100 };
    const opts = {
      // Defaults
      persistent: true,
      ignoreInitial: false,
      ignorePermissionErrors: false,
      interval: 100,
      binaryInterval: 300,
      followSymlinks: true,
      usePolling: false,
      // useAsync: false,
      atomic: true,
      // NOTE: overwritten later (depends on usePolling)
      ..._opts,
      // Change format
      ignored: _opts.ignored ? arrify(_opts.ignored) : arrify([]),
      awaitWriteFinish: awf === true ? DEF_AWF : typeof awf === "object" ? { ...DEF_AWF, ...awf } : false
    };
    if (isIBMi)
      opts.usePolling = true;
    if (opts.atomic === void 0)
      opts.atomic = !opts.usePolling;
    const envPoll = process.env.CHOKIDAR_USEPOLLING;
    if (envPoll !== void 0) {
      const envLower = envPoll.toLowerCase();
      if (envLower === "false" || envLower === "0")
        opts.usePolling = false;
      else if (envLower === "true" || envLower === "1")
        opts.usePolling = true;
      else
        opts.usePolling = !!envLower;
    }
    const envInterval = process.env.CHOKIDAR_INTERVAL;
    if (envInterval)
      opts.interval = Number.parseInt(envInterval, 10);
    let readyCalls = 0;
    this._emitReady = () => {
      readyCalls++;
      if (readyCalls >= this._readyCount) {
        this._emitReady = EMPTY_FN;
        this._readyEmitted = true;
        process.nextTick(() => this.emit(EVENTS.READY));
      }
    };
    this._emitRaw = (...args) => this.emit(EVENTS.RAW, ...args);
    this._boundRemove = this._remove.bind(this);
    this.options = opts;
    this._nodeFsHandler = new NodeFsHandler(this);
    Object.freeze(opts);
  }
  _addIgnoredPath(matcher) {
    if (isMatcherObject(matcher)) {
      for (const ignored of this._ignoredPaths) {
        if (isMatcherObject(ignored) && ignored.path === matcher.path && ignored.recursive === matcher.recursive) {
          return;
        }
      }
    }
    this._ignoredPaths.add(matcher);
  }
  _removeIgnoredPath(matcher) {
    this._ignoredPaths.delete(matcher);
    if (typeof matcher === "string") {
      for (const ignored of this._ignoredPaths) {
        if (isMatcherObject(ignored) && ignored.path === matcher) {
          this._ignoredPaths.delete(ignored);
        }
      }
    }
  }
  // Public methods
  /**
   * Adds paths to be watched on an existing FSWatcher instance.
   * @param paths_ file or file list. Other arguments are unused
   */
  add(paths_, _origAdd, _internal) {
    const { cwd } = this.options;
    this.closed = false;
    this._closePromise = void 0;
    let paths = unifyPaths(paths_);
    if (cwd) {
      paths = paths.map((path14) => {
        const absPath = getAbsolutePath(path14, cwd);
        return absPath;
      });
    }
    paths.forEach((path14) => {
      this._removeIgnoredPath(path14);
    });
    this._userIgnored = void 0;
    if (!this._readyCount)
      this._readyCount = 0;
    this._readyCount += paths.length;
    Promise.all(paths.map(async (path14) => {
      const res = await this._nodeFsHandler._addToNodeFs(path14, !_internal, void 0, 0, _origAdd);
      if (res)
        this._emitReady();
      return res;
    })).then((results) => {
      if (this.closed)
        return;
      results.forEach((item) => {
        if (item)
          this.add(sysPath2.dirname(item), sysPath2.basename(_origAdd || item));
      });
    });
    return this;
  }
  /**
   * Close watchers or start ignoring events from specified paths.
   */
  unwatch(paths_) {
    if (this.closed)
      return this;
    const paths = unifyPaths(paths_);
    const { cwd } = this.options;
    paths.forEach((path14) => {
      if (!sysPath2.isAbsolute(path14) && !this._closers.has(path14)) {
        if (cwd)
          path14 = sysPath2.join(cwd, path14);
        path14 = sysPath2.resolve(path14);
      }
      this._closePath(path14);
      this._addIgnoredPath(path14);
      if (this._watched.has(path14)) {
        this._addIgnoredPath({
          path: path14,
          recursive: true
        });
      }
      this._userIgnored = void 0;
    });
    return this;
  }
  /**
   * Close watchers and remove all listeners from watched paths.
   */
  close() {
    if (this._closePromise) {
      return this._closePromise;
    }
    this.closed = true;
    this.removeAllListeners();
    const closers = [];
    this._closers.forEach((closerList) => closerList.forEach((closer) => {
      const promise = closer();
      if (promise instanceof Promise)
        closers.push(promise);
    }));
    this._streams.forEach((stream) => stream.destroy());
    this._userIgnored = void 0;
    this._readyCount = 0;
    this._readyEmitted = false;
    this._watched.forEach((dirent) => dirent.dispose());
    this._closers.clear();
    this._watched.clear();
    this._streams.clear();
    this._symlinkPaths.clear();
    this._throttled.clear();
    this._closePromise = closers.length ? Promise.all(closers).then(() => void 0) : Promise.resolve();
    return this._closePromise;
  }
  /**
   * Expose list of watched paths
   * @returns for chaining
   */
  getWatched() {
    const watchList = {};
    this._watched.forEach((entry, dir) => {
      const key = this.options.cwd ? sysPath2.relative(this.options.cwd, dir) : dir;
      const index = key || ONE_DOT;
      watchList[index] = entry.getChildren().sort();
    });
    return watchList;
  }
  emitWithAll(event, args) {
    this.emit(event, ...args);
    if (event !== EVENTS.ERROR)
      this.emit(EVENTS.ALL, event, ...args);
  }
  // Common helpers
  // --------------
  /**
   * Normalize and emit events.
   * Calling _emit DOES NOT MEAN emit() would be called!
   * @param event Type of event
   * @param path File or directory path
   * @param stats arguments to be passed with event
   * @returns the error if defined, otherwise the value of the FSWatcher instance's `closed` flag
   */
  async _emit(event, path14, stats) {
    if (this.closed)
      return;
    const opts = this.options;
    if (isWindows)
      path14 = sysPath2.normalize(path14);
    if (opts.cwd)
      path14 = sysPath2.relative(opts.cwd, path14);
    const args = [path14];
    if (stats != null)
      args.push(stats);
    const awf = opts.awaitWriteFinish;
    let pw;
    if (awf && (pw = this._pendingWrites.get(path14))) {
      pw.lastChange = /* @__PURE__ */ new Date();
      return this;
    }
    if (opts.atomic) {
      if (event === EVENTS.UNLINK) {
        this._pendingUnlinks.set(path14, [event, ...args]);
        setTimeout(() => {
          this._pendingUnlinks.forEach((entry, path15) => {
            this.emit(...entry);
            this.emit(EVENTS.ALL, ...entry);
            this._pendingUnlinks.delete(path15);
          });
        }, typeof opts.atomic === "number" ? opts.atomic : 100);
        return this;
      }
      if (event === EVENTS.ADD && this._pendingUnlinks.has(path14)) {
        event = EVENTS.CHANGE;
        this._pendingUnlinks.delete(path14);
      }
    }
    if (awf && (event === EVENTS.ADD || event === EVENTS.CHANGE) && this._readyEmitted) {
      const awfEmit = (err, stats2) => {
        if (err) {
          event = EVENTS.ERROR;
          args[0] = err;
          this.emitWithAll(event, args);
        } else if (stats2) {
          if (args.length > 1) {
            args[1] = stats2;
          } else {
            args.push(stats2);
          }
          this.emitWithAll(event, args);
        }
      };
      this._awaitWriteFinish(path14, awf.stabilityThreshold, event, awfEmit);
      return this;
    }
    if (event === EVENTS.CHANGE) {
      const isThrottled = !this._throttle(EVENTS.CHANGE, path14, 50);
      if (isThrottled)
        return this;
    }
    if (opts.alwaysStat && stats === void 0 && (event === EVENTS.ADD || event === EVENTS.ADD_DIR || event === EVENTS.CHANGE)) {
      const fullPath = opts.cwd ? sysPath2.join(opts.cwd, path14) : path14;
      let stats2;
      try {
        stats2 = await stat3(fullPath);
      } catch (err) {
      }
      if (!stats2 || this.closed)
        return;
      args.push(stats2);
    }
    this.emitWithAll(event, args);
    return this;
  }
  /**
   * Common handler for errors
   * @returns The error if defined, otherwise the value of the FSWatcher instance's `closed` flag
   */
  _handleError(error) {
    const code = error && error.code;
    if (error && code !== "ENOENT" && code !== "ENOTDIR" && (!this.options.ignorePermissionErrors || code !== "EPERM" && code !== "EACCES")) {
      this.emit(EVENTS.ERROR, error);
    }
    return error || this.closed;
  }
  /**
   * Helper utility for throttling
   * @param actionType type being throttled
   * @param path being acted upon
   * @param timeout duration of time to suppress duplicate actions
   * @returns tracking object or false if action should be suppressed
   */
  _throttle(actionType, path14, timeout) {
    if (!this._throttled.has(actionType)) {
      this._throttled.set(actionType, /* @__PURE__ */ new Map());
    }
    const action = this._throttled.get(actionType);
    if (!action)
      throw new Error("invalid throttle");
    const actionPath = action.get(path14);
    if (actionPath) {
      actionPath.count++;
      return false;
    }
    let timeoutObject;
    const clear = () => {
      const item = action.get(path14);
      const count = item ? item.count : 0;
      action.delete(path14);
      clearTimeout(timeoutObject);
      if (item)
        clearTimeout(item.timeoutObject);
      return count;
    };
    timeoutObject = setTimeout(clear, timeout);
    const thr = { timeoutObject, clear, count: 0 };
    action.set(path14, thr);
    return thr;
  }
  _incrReadyCount() {
    return this._readyCount++;
  }
  /**
   * Awaits write operation to finish.
   * Polls a newly created file for size variations. When files size does not change for 'threshold' milliseconds calls callback.
   * @param path being acted upon
   * @param threshold Time in milliseconds a file size must be fixed before acknowledging write OP is finished
   * @param event
   * @param awfEmit Callback to be called when ready for event to be emitted.
   */
  _awaitWriteFinish(path14, threshold, event, awfEmit) {
    const awf = this.options.awaitWriteFinish;
    if (typeof awf !== "object")
      return;
    const pollInterval = awf.pollInterval;
    let timeoutHandler;
    let fullPath = path14;
    if (this.options.cwd && !sysPath2.isAbsolute(path14)) {
      fullPath = sysPath2.join(this.options.cwd, path14);
    }
    const now = /* @__PURE__ */ new Date();
    const writes = this._pendingWrites;
    function awaitWriteFinishFn(prevStat) {
      statcb(fullPath, (err, curStat) => {
        if (err || !writes.has(path14)) {
          if (err && err.code !== "ENOENT")
            awfEmit(err);
          return;
        }
        const now2 = Number(/* @__PURE__ */ new Date());
        if (prevStat && curStat.size !== prevStat.size) {
          writes.get(path14).lastChange = now2;
        }
        const pw = writes.get(path14);
        const df = now2 - pw.lastChange;
        if (df >= threshold) {
          writes.delete(path14);
          awfEmit(void 0, curStat);
        } else {
          timeoutHandler = setTimeout(awaitWriteFinishFn, pollInterval, curStat);
        }
      });
    }
    if (!writes.has(path14)) {
      writes.set(path14, {
        lastChange: now,
        cancelWait: () => {
          writes.delete(path14);
          clearTimeout(timeoutHandler);
          return event;
        }
      });
      timeoutHandler = setTimeout(awaitWriteFinishFn, pollInterval);
    }
  }
  /**
   * Determines whether user has asked to ignore this path.
   */
  _isIgnored(path14, stats) {
    if (this.options.atomic && DOT_RE.test(path14))
      return true;
    if (!this._userIgnored) {
      const { cwd } = this.options;
      const ign = this.options.ignored;
      const ignored = (ign || []).map(normalizeIgnored(cwd));
      const ignoredPaths = [...this._ignoredPaths];
      const list = [...ignoredPaths.map(normalizeIgnored(cwd)), ...ignored];
      this._userIgnored = anymatch(list, void 0);
    }
    return this._userIgnored(path14, stats);
  }
  _isntIgnored(path14, stat4) {
    return !this._isIgnored(path14, stat4);
  }
  /**
   * Provides a set of common helpers and properties relating to symlink handling.
   * @param path file or directory pattern being watched
   */
  _getWatchHelpers(path14) {
    return new WatchHelper(path14, this.options.followSymlinks, this);
  }
  // Directory helpers
  // -----------------
  /**
   * Provides directory tracking objects
   * @param directory path of the directory
   */
  _getWatchedDir(directory) {
    const dir = sysPath2.resolve(directory);
    if (!this._watched.has(dir))
      this._watched.set(dir, new DirEntry(dir, this._boundRemove));
    return this._watched.get(dir);
  }
  // File helpers
  // ------------
  /**
   * Check for read permissions: https://stackoverflow.com/a/11781404/1358405
   */
  _hasReadPermissions(stats) {
    if (this.options.ignorePermissionErrors)
      return true;
    return Boolean(Number(stats.mode) & 256);
  }
  /**
   * Handles emitting unlink events for
   * files and directories, and via recursion, for
   * files and directories within directories that are unlinked
   * @param directory within which the following item is located
   * @param item      base path of item/directory
   */
  _remove(directory, item, isDirectory) {
    const path14 = sysPath2.join(directory, item);
    const fullPath = sysPath2.resolve(path14);
    isDirectory = isDirectory != null ? isDirectory : this._watched.has(path14) || this._watched.has(fullPath);
    if (!this._throttle("remove", path14, 100))
      return;
    if (!isDirectory && this._watched.size === 1) {
      this.add(directory, item, true);
    }
    const wp = this._getWatchedDir(path14);
    const nestedDirectoryChildren = wp.getChildren();
    nestedDirectoryChildren.forEach((nested) => this._remove(path14, nested));
    const parent = this._getWatchedDir(directory);
    const wasTracked = parent.has(item);
    parent.remove(item);
    if (this._symlinkPaths.has(fullPath)) {
      this._symlinkPaths.delete(fullPath);
    }
    let relPath = path14;
    if (this.options.cwd)
      relPath = sysPath2.relative(this.options.cwd, path14);
    if (this.options.awaitWriteFinish && this._pendingWrites.has(relPath)) {
      const event = this._pendingWrites.get(relPath).cancelWait();
      if (event === EVENTS.ADD)
        return;
    }
    this._watched.delete(path14);
    this._watched.delete(fullPath);
    const eventName = isDirectory ? EVENTS.UNLINK_DIR : EVENTS.UNLINK;
    if (wasTracked && !this._isIgnored(path14))
      this._emit(eventName, path14);
    this._closePath(path14);
  }
  /**
   * Closes all watchers for a path
   */
  _closePath(path14) {
    this._closeFile(path14);
    const dir = sysPath2.dirname(path14);
    this._getWatchedDir(dir).remove(sysPath2.basename(path14));
  }
  /**
   * Closes only file-specific watchers
   */
  _closeFile(path14) {
    const closers = this._closers.get(path14);
    if (!closers)
      return;
    closers.forEach((closer) => closer());
    this._closers.delete(path14);
  }
  _addPathCloser(path14, closer) {
    if (!closer)
      return;
    let list = this._closers.get(path14);
    if (!list) {
      list = [];
      this._closers.set(path14, list);
    }
    list.push(closer);
  }
  _readdirp(root, opts) {
    if (this.closed)
      return;
    const options = { type: EVENTS.ALL, alwaysStat: true, lstat: true, ...opts, depth: 0 };
    let stream = readdirp(root, options);
    this._streams.add(stream);
    stream.once(STR_CLOSE, () => {
      stream = void 0;
    });
    stream.once(STR_END, () => {
      if (stream) {
        this._streams.delete(stream);
        stream = void 0;
      }
    });
    return stream;
  }
};
function watch(paths, options = {}) {
  const watcher = new FSWatcher(options);
  watcher.add(paths);
  return watcher;
}
var esm_default = { watch, FSWatcher };

// src/worker/workspace-tree.ts
import fs6 from "node:fs/promises";
import path5 from "node:path";
var IGNORED_DIR_NAMES = /* @__PURE__ */ new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  ".orca",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  "build",
  "out",
  "target",
  "bin",
  "obj",
  "vendor",
  "Pods",
  ".gradle",
  ".dart_tool",
  ".nuxt",
  ".svelte-kit",
  ".angular",
  ".cache",
  "coverage",
  "Library",
  "Temp",
  "Intermediate",
  "DerivedData",
  ".terraform",
  ".idea",
  ".vs",
  ".turbo",
  ".parcel-cache",
  ".yarn"
]);
var MAX_GITIGNORE_BYTES = 64 * 1024;
async function loadRootGitignoreDirs(workspaceRoot) {
  const ignored = /* @__PURE__ */ new Set();
  const gitignorePath = path5.join(workspaceRoot, ".gitignore");
  try {
    const stat4 = await fs6.stat(gitignorePath);
    if (!stat4.isFile() || stat4.size > MAX_GITIGNORE_BYTES) return ignored;
    const raw = await fs6.readFile(gitignorePath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) continue;
      const cleaned = line.replace(/^\/+/, "").replace(/\/+$/, "");
      if (!cleaned) continue;
      if (/[*?[\]{}]/.test(cleaned) || cleaned.includes("/")) continue;
      ignored.add(cleaned);
    }
  } catch {
  }
  return ignored;
}
function compareTreeNodes(a, b) {
  if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
  return a.name.localeCompare(b.name);
}
function getFsErrorInfo(err) {
  if (err && typeof err === "object") {
    const e = err;
    return {
      code: typeof e.code === "string" ? e.code : void 0,
      message: typeof e.message === "string" ? e.message : String(err)
    };
  }
  return { message: String(err) };
}
async function readDirectoryChildren(workspaceRoot, relDir) {
  const normalized = relDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const rootAbs = path5.resolve(workspaceRoot);
  const absDir = path5.resolve(rootAbs, normalized);
  const rel = path5.relative(rootAbs, absDir);
  if (rel.startsWith("..") || path5.isAbsolute(rel)) {
    throw new Error("Path outside workspace");
  }
  const entries = await fs6.readdir(absDir, { withFileTypes: true });
  const gitignoreDirs = await loadRootGitignoreDirs(rootAbs);
  const depth = normalized ? normalized.split("/").length : 0;
  const nodes = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (IGNORED_DIR_NAMES.has(entry.name)) continue;
    if (entry.isDirectory() && gitignoreDirs.has(entry.name)) continue;
    const relPath = normalized ? `${normalized}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      nodes.push({ name: entry.name, relPath, kind: "dir", depth, children: [], loaded: false });
    } else if (entry.isFile()) {
      nodes.push({ name: entry.name, relPath, kind: "file", depth });
    }
  }
  nodes.sort(compareTreeNodes);
  return nodes;
}
async function buildWorkspaceTreeDetailed(workspaceRoot) {
  if (!workspaceRoot) {
    return { nodes: [], meta: { truncated: false, scannedCount: 0 } };
  }
  try {
    const nodes = await readDirectoryChildren(workspaceRoot, "");
    return { nodes, meta: { truncated: false, scannedCount: nodes.length } };
  } catch (err) {
    const info = getFsErrorInfo(err);
    return {
      nodes: [],
      meta: {
        truncated: false,
        scannedCount: 0,
        errorCode: info.code ?? "ERR_READ_DIR",
        errorMessage: info.message
      }
    };
  }
}
function injectPathsIntoTree(nodes, extraRelPaths) {
  const pathsToInject = [];
  for (const raw of extraRelPaths) {
    const normalized = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!normalized || normalized.includes("..")) continue;
    pathsToInject.push(normalized);
  }
  if (pathsToInject.length === 0) return nodes;
  const cloneTree = (list) => list.map((n) => n.children ? { ...n, children: cloneTree(n.children) } : { ...n });
  const root = cloneTree(nodes);
  for (const relPath of pathsToInject) {
    const parts = relPath.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let currentLevel = root;
    let prefix = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      prefix = prefix ? `${prefix}/${part}` : part;
      const isFile = i === parts.length - 1;
      let existing = currentLevel.find((n) => n.name === part);
      if (!existing) {
        existing = isFile ? {
          name: part,
          relPath: prefix,
          kind: "file",
          depth: i
        } : {
          name: part,
          relPath: prefix,
          kind: "dir",
          depth: i,
          children: [],
          loaded: false
        };
        currentLevel.push(existing);
        currentLevel.sort(compareTreeNodes);
      }
      if (!isFile) {
        if (!existing.children) existing.children = [];
        currentLevel = existing.children;
      }
    }
  }
  return root;
}

// src/worker/adapters/fs-fallback-adapter.ts
function isIgnoredPath(filePath, root) {
  let target = filePath;
  if (root) {
    const rel = path6.relative(root, filePath);
    if (!rel.startsWith("..") && !path6.isAbsolute(rel)) {
      target = rel;
    }
  }
  const parts = target.split(/[\\/]/);
  for (const part of parts) {
    if (part && IGNORED_DIR_NAMES.has(part)) return true;
  }
  return false;
}
var WATCH_MAX_DEPTH = 8;
var FsFallbackAdapter = class {
  constructor(workspaceRoot, onEvent, onTreeChange, onGitMetaChange) {
    this.workspaceRoot = workspaceRoot;
    this.onEvent = onEvent;
    this.onTreeChange = onTreeChange;
    this.onGitMetaChange = onGitMetaChange;
  }
  watcher = null;
  gitMetaWatcher = null;
  start() {
    if (!this.workspaceRoot) return;
    this.stop();
    const root = this.workspaceRoot;
    this.watcher = esm_default.watch(root, {
      ignored: (p) => isIgnoredPath(p, root),
      ignoreInitial: true,
      persistent: true,
      depth: WATCH_MAX_DEPTH
    });
    this.watcher.on("error", () => {
    });
    const emitChange = (filePath, action) => {
      const relPath = toWorkspaceRelative(filePath, root);
      if (!relPath) return;
      this.onEvent({
        kind: "fs_change",
        toolName: "fs_watch",
        filePath,
        relPath,
        action,
        timestamp: Date.now(),
        source: "fs-watch"
      });
    };
    this.watcher.on("add", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("add", rel);
      emitChange(p, "creating");
    });
    this.watcher.on("change", (p) => {
      emitChange(p, "recently_modified");
    });
    this.watcher.on("unlink", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("unlink", rel);
      emitChange(p, "deleting");
    });
    this.watcher.on("addDir", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("addDir", rel);
    });
    this.watcher.on("unlinkDir", (p) => {
      const rel = toWorkspaceRelative(p, root);
      if (rel) this.onTreeChange?.("unlinkDir", rel);
    });
    if (this.onGitMetaChange) {
      const gitTargets = [
        path6.join(root, ".git", "HEAD"),
        path6.join(root, ".git", "index")
      ];
      this.gitMetaWatcher = esm_default.watch(gitTargets, {
        ignoreInitial: true,
        persistent: true
      });
      this.gitMetaWatcher.on("change", () => this.onGitMetaChange?.());
      this.gitMetaWatcher.on("add", () => this.onGitMetaChange?.());
      this.gitMetaWatcher.on("error", () => {
      });
    }
  }
  setWorkspaceRoot(nextRoot) {
    if (nextRoot === this.workspaceRoot) return;
    this.stop();
    this.workspaceRoot = nextRoot;
    this.start();
  }
  stop() {
    if (this.watcher) {
      void this.watcher.close();
      this.watcher = null;
    }
    if (this.gitMetaWatcher) {
      void this.gitMetaWatcher.close();
      this.gitMetaWatcher = null;
    }
  }
};

// src/worker/adapters/transcript-tailer.ts
import fs7 from "node:fs/promises";
import os4 from "node:os";
import path7 from "node:path";
var FULL_STEP_TAIL_BYTES = 256 * 1024;
var PATH_ARG_KEYS = [
  "Path",
  "path",
  "file_path",
  "filePath",
  "SearchPath",
  "Directory",
  "target_file"
];
function extractConversationId(transcriptPath) {
  const normalized = transcriptPath.replace(/\\/g, "/");
  const match = normalized.match(/\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
  if (match?.[1]) return match[1];
  return path7.basename(path7.dirname(transcriptPath));
}
function evaluateToolCallsAffinity(toolCalls, workspaceRoot) {
  if (!workspaceRoot || !Array.isArray(toolCalls) || toolCalls.length === 0) {
    return "unknown";
  }
  const normRootLower = normalizeWindowsPath(workspaceRoot).toLowerCase();
  let sawExternalPath = false;
  for (const tc of toolCalls) {
    if (!tc?.args || typeof tc.args !== "object" || Array.isArray(tc.args)) continue;
    const args = tc.args;
    for (const key of PATH_ARG_KEYS) {
      const rawPath = unwrapArgString(args[key]);
      if (!rawPath) continue;
      if (toWorkspaceRelative(rawPath, workspaceRoot)) {
        return "match";
      }
      if (path7.isAbsolute(rawPath) && !isSharedSystemPath(rawPath)) {
        sawExternalPath = true;
      }
    }
    if (tc.name === "run_command") {
      const cmd = unwrapArgString(args.CommandLine);
      if (cmd) {
        const normCmd = cmd.replace(/\\/g, "/").toLowerCase();
        if (normCmd.includes(normRootLower)) {
          return "match";
        }
        if (extractWorkspacePathsFromCommand(cmd, workspaceRoot, 1).length > 0) {
          return "match";
        }
      }
    }
  }
  return sawExternalPath ? "other" : "unknown";
}
var TranscriptTailer = class {
  brainDir;
  pollIntervalMs;
  rescanIntervalMs;
  isEnabled;
  getWorkspaceRoot;
  subagentRegistry;
  commandStore;
  onEvent;
  onError;
  cursors = /* @__PURE__ */ new Map();
  matchedConvIds = /* @__PURE__ */ new Set();
  pollTimer = null;
  rescanTimer = null;
  reading = false;
  stopped = false;
  constructor(options) {
    this.brainDir = options.brainDir ?? path7.join(os4.homedir(), ".gemini", "antigravity-cli", "brain");
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 2e3;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.subagentRegistry = options.subagentRegistry;
    this.commandStore = options.commandStore;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
  }
  async start() {
    this.stopped = false;
    await this.discoverActiveTranscripts(true);
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.rescanTimer = setInterval(() => {
      void this.discoverActiveTranscripts(false);
    }, this.rescanIntervalMs);
  }
  stop() {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.pollTimer = null;
    this.rescanTimer = null;
  }
  async discoverActiveTranscripts(seekToEnd) {
    if (this.stopped || !this.isEnabled()) return;
    try {
      const entries = await fs7.readdir(this.brainDir, { withFileTypes: true });
      const cutoff = Date.now() - ACTIVE_TRANSCRIPT_WINDOW_MS;
      const activeSet = /* @__PURE__ */ new Set();
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = path7.join(
          this.brainDir,
          entry.name,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        try {
          const stat4 = await fs7.stat(candidate);
          if (stat4.mtimeMs >= cutoff) {
            activeSet.add(candidate);
            if (!this.cursors.has(candidate)) {
              const preMatched = this.matchedConvIds.has(entry.name);
              this.cursors.set(candidate, {
                offset: seekToEnd ? stat4.size : 0,
                partialLine: "",
                convId: entry.name,
                pendingTools: [],
                workspaceAffinity: preMatched ? "match" : "unknown"
              });
            }
          }
        } catch {
        }
      }
      for (const existing of Array.from(this.cursors.keys())) {
        if (!activeSet.has(existing)) {
          this.cursors.delete(existing);
        }
      }
    } catch {
    }
  }
  /**
   * Re-evaluate workspace affinity for active transcripts and hydrate latest Context/Cache
   * metrics from the tail of matching transcripts without reading whole files.
   */
  async hydrateForWorkspace(workspaceRoot) {
    this.matchedConvIds.clear();
    for (const cursor of this.cursors.values()) {
      cursor.workspaceAffinity = "unknown";
      cursor.pendingTools.length = 0;
    }
    if (!workspaceRoot || !this.isEnabled()) return;
    await this.discoverActiveTranscripts(true);
    for (const [transcriptPath, cursor] of this.cursors.entries()) {
      try {
        const stat4 = await fs7.stat(transcriptPath);
        if (stat4.size === 0) continue;
        const readLen = Math.min(stat4.size, TAIL_HYDRATE_BYTES);
        const startOffset = stat4.size - readLen;
        const buf = await readRangeWithRetry(transcriptPath, startOffset, readLen);
        const rawText = buf.toString("utf8");
        const lines = rawText.split("\n");
        if (startOffset > 0 && lines.length > 0) {
          lines.shift();
        }
        let affinity = "unknown";
        let latestPlanner = null;
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            continue;
          }
          const lineAff = evaluateToolCallsAffinity(parsed.tool_calls, workspaceRoot);
          if (lineAff === "match") {
            affinity = "match";
          } else if (lineAff === "other" && affinity === "unknown") {
            affinity = "other";
          }
          if (parsed.type === "PLANNER_RESPONSE" && (typeof parsed.input_tokens === "number" || typeof parsed.cache_read_tokens === "number" || typeof parsed.output_tokens === "number")) {
            latestPlanner = parsed;
          }
        }
        cursor.workspaceAffinity = affinity;
        if (affinity === "match") {
          this.matchedConvIds.add(cursor.convId);
          if (latestPlanner) {
            this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
              provider: "antigravity",
              stepIndex: latestPlanner.step_index,
              model: latestPlanner.model,
              inputTokens: latestPlanner.input_tokens,
              cacheReadTokens: latestPlanner.cache_read_tokens,
              outputTokens: latestPlanner.output_tokens,
              thinking: latestPlanner.thinking
            });
          }
        }
      } catch {
      }
    }
  }
  hasAnyMatchedCursor() {
    if (this.matchedConvIds.size > 0) return true;
    for (const c of this.cursors.values()) {
      if (c.workspaceAffinity === "match") return true;
    }
    return false;
  }
  /**
   * Exposed for deterministic testing and interval polling.
   */
  async poll() {
    if (this.stopped || !this.isEnabled() || this.reading || this.cursors.size === 0) return;
    this.reading = true;
    try {
      for (const [transcriptPath, cursor] of this.cursors.entries()) {
        await this.pollSingleFile(transcriptPath, cursor);
      }
    } finally {
      this.reading = false;
    }
  }
  async pollSingleFile(transcriptPath, cursor) {
    try {
      const stat4 = await fs7.stat(transcriptPath);
      if (stat4.size < cursor.offset) {
        cursor.offset = 0;
        cursor.partialLine = "";
      }
      if (stat4.size === cursor.offset) return;
      const deltaLen = stat4.size - cursor.offset;
      const buf = await readRangeWithRetry(transcriptPath, cursor.offset, deltaLen);
      cursor.offset += buf.length;
      const chunk = cursor.partialLine + buf.toString("utf8");
      const lines = chunk.split("\n");
      cursor.partialLine = lines.pop() ?? "";
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        await this.processLine(transcriptPath, cursor, trimmed);
      }
    } catch (err) {
      this.onError?.(err);
    }
  }
  resolveGenericStep(cursor, parsed) {
    const content = typeof parsed.content === "string" ? parsed.content : "";
    if (!content && typeof parsed.exit_code !== "number") return;
    if (cursor.pendingTools.length === 0) return;
    const looksLikeCommand = typeof parsed.exit_code === "number" || /Command exited with code\s+-?\d+/i.test(content);
    if (looksLikeCommand) {
      const cmdIdx = cursor.pendingTools.findIndex((t) => t.kind === "run_command");
      if (cmdIdx !== -1) {
        const [entry] = cursor.pendingTools.splice(cmdIdx, 1);
        if (entry.kind === "run_command") {
          this.commandStore?.completeCommand(entry.commandId, content, parsed.exit_code);
        }
        return;
      }
    }
    const looksLikeInvoke = /conversationId|subagent/i.test(content);
    if (looksLikeInvoke) {
      const invIdx = cursor.pendingTools.findIndex((t) => t.kind === "invoke_subagent");
      if (invIdx !== -1) {
        cursor.pendingTools.splice(invIdx, 1);
        const bound = this.subagentRegistry?.bindFromGenericOutput(cursor.convId, content);
        if (bound && cursor.workspaceAffinity === "match") {
          this.matchedConvIds.add(bound.id);
        }
        return;
      }
    }
    const head = cursor.pendingTools.shift();
    if (head.kind === "run_command") {
      this.commandStore?.completeCommand(head.commandId, content, parsed.exit_code);
    } else if (head.kind === "invoke_subagent") {
      const bound = this.subagentRegistry?.bindFromGenericOutput(cursor.convId, content);
      if (bound && cursor.workspaceAffinity === "match") {
        this.matchedConvIds.add(bound.id);
      }
    }
  }
  async processLine(transcriptPath, cursor, rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (Array.isArray(parsed.truncated_fields) && parsed.truncated_fields.includes("tool_calls") && typeof parsed.step_index === "number") {
      const fullEntry = await this.readFullStep(transcriptPath, parsed.step_index);
      if (fullEntry) parsed = fullEntry;
    }
    if (parsed.type === "USER_INPUT") {
      return;
    }
    if (parsed.type === "GENERIC") {
      if (cursor.workspaceAffinity !== "other") {
        this.resolveGenericStep(cursor, parsed);
      }
      return;
    }
    const root = this.getWorkspaceRoot();
    if (this.matchedConvIds.has(cursor.convId) || this.subagentRegistry?.hasAgent(cursor.convId)) {
      cursor.workspaceAffinity = "match";
    }
    const lineAffinity = evaluateToolCallsAffinity(parsed.tool_calls, root);
    if (lineAffinity === "match") {
      cursor.workspaceAffinity = "match";
      this.matchedConvIds.add(cursor.convId);
    } else if (lineAffinity === "other" && cursor.workspaceAffinity === "unknown") {
      cursor.workspaceAffinity = "other";
    }
    if (cursor.workspaceAffinity === "other") {
      return;
    }
    if (cursor.workspaceAffinity === "unknown" && this.hasAnyMatchedCursor()) {
      return;
    }
    const hasTelemetry = parsed.type === "PLANNER_RESPONSE" || typeof parsed.input_tokens === "number" || typeof parsed.cache_read_tokens === "number" || typeof parsed.output_tokens === "number" || typeof parsed.thinking === "string";
    let agent = hasTelemetry ? this.subagentRegistry?.recordTurnMetrics(cursor.convId, {
      provider: "antigravity",
      stepIndex: parsed.step_index,
      model: parsed.model,
      inputTokens: parsed.input_tokens,
      cacheReadTokens: parsed.cache_read_tokens,
      outputTokens: parsed.output_tokens,
      thinking: parsed.thinking
    }) : void 0;
    if (!Array.isArray(parsed.tool_calls) || parsed.tool_calls.length === 0) return;
    if (!agent) {
      agent = this.subagentRegistry?.touchAgent(cursor.convId, parsed.model, "antigravity");
    }
    const kind = parsed.status === "RUNNING" || parsed.status === "PENDING" ? "tool_start" : "tool_end";
    for (const tc of parsed.tool_calls) {
      if (!tc?.name) continue;
      const args = tc.args && typeof tc.args === "object" && !Array.isArray(tc.args) ? tc.args : {};
      if (tc.name === "invoke_subagent") {
        const role = unwrapArgString(args.Role) ?? "Subagent";
        const typeName = unwrapArgString(args.TypeName) ?? "subagent";
        const modelArg = unwrapArgString(args.Model);
        this.subagentRegistry?.registerPendingInvoke(
          cursor.convId,
          role,
          typeName,
          modelArg,
          "antigravity"
        );
        cursor.pendingTools.push({ kind: "invoke_subagent" });
        continue;
      }
      if (tc.name === "run_command" && this.commandStore && agent) {
        const commandLine = unwrapArgString(args.CommandLine) ?? "";
        const toolSummary = unwrapArgString(args.toolSummary) ?? "PowerShell command";
        const entry = this.commandStore.startCommand({
          agent,
          commandLine,
          toolSummary
        });
        this.subagentRegistry?.recordTimelineEvent({
          timestamp: Date.now(),
          agentId: agent.id,
          agentRole: agent.role,
          agentColor: agent.color,
          kind: "tool",
          title: `Run: ${toolSummary}`,
          ...commandLine ? { detail: commandLine } : {}
        });
        cursor.pendingTools.push({ kind: "run_command", commandId: entry.id });
        if (root && commandLine) {
          const readPaths = extractWorkspacePathsFromCommand(commandLine, root);
          for (const relPath of readPaths) {
            this.subagentRegistry?.recordFileTouch(cursor.convId, relPath, "Read", "reading");
            this.onEvent({
              kind,
              toolName: "run_command",
              filePath: path7.resolve(root, relPath),
              relPath,
              action: "reading",
              timestamp: Date.now(),
              source: "transcript",
              agentId: agent.id,
              agentRole: agent.role,
              ...agent.model ? { agentModel: agent.model } : {},
              agentColor: agent.color,
              provider: "antigravity"
            });
          }
        }
        continue;
      }
      cursor.pendingTools.push({ kind: "other" });
      if (!root) continue;
      const ev = mapToolCallToEvent(kind, tc.name, tc.args, root, "transcript");
      if (ev) {
        ev.provider = "antigravity";
        if (agent) {
          ev.agentId = agent.id;
          ev.agentRole = agent.role;
          if (agent.model) ev.agentModel = agent.model;
          ev.agentColor = agent.color;
          const verb = ev.action === "reading" ? "Read" : ev.action === "creating" ? "Created" : ev.action === "deleting" ? "Deleted" : "Modified";
          this.subagentRegistry?.recordFileTouch(
            cursor.convId,
            ev.relPath,
            verb,
            ev.action,
            "antigravity"
          );
        }
        this.onEvent(ev);
      }
    }
  }
  findStepInLines(text, stepIndex) {
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj.step_index === stepIndex) return obj;
      } catch {
      }
    }
    return null;
  }
  async readFullStep(transcriptPath, stepIndex) {
    const fullPath = path7.join(path7.dirname(transcriptPath), "transcript_full.jsonl");
    try {
      const stat4 = await fs7.stat(fullPath);
      if (stat4.size > FULL_STEP_TAIL_BYTES) {
        const tailBuf = await readRangeWithRetry(
          fullPath,
          stat4.size - FULL_STEP_TAIL_BYTES,
          FULL_STEP_TAIL_BYTES
        );
        const foundInTail = this.findStepInLines(tailBuf.toString("utf8"), stepIndex);
        if (foundInTail) return foundInTail;
      }
      const text = await readTextWithRetry(fullPath);
      return this.findStepInLines(text, stepIndex);
    } catch {
    }
    return null;
  }
  setActiveFileForTest(filePath, initialOffset = 0) {
    this.cursors.clear();
    this.matchedConvIds.clear();
    this.cursors.set(filePath, {
      offset: initialOffset,
      partialLine: "",
      convId: extractConversationId(filePath),
      pendingTools: [],
      workspaceAffinity: "unknown"
    });
  }
};

// src/worker/command-store.ts
var MAX_COMMANDS = 25;
var MAX_OUTPUT_LINES = 60;
var MAX_OUTPUT_BYTES = 4096;
function redactSecrets(text) {
  return text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]").replace(
    /(\b(?:API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]"
  );
}
function truncateOutput(text, maxLines = MAX_OUTPUT_LINES, maxBytes = MAX_OUTPUT_BYTES) {
  const lines = text.split(/\r?\n/);
  const slicedLines = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  let joined = slicedLines.join("\n");
  if (Buffer.byteLength(joined, "utf8") > maxBytes) {
    joined = Buffer.from(joined, "utf8").subarray(-maxBytes).toString("utf8");
  }
  return joined;
}
var CommandStore = class {
  constructor(safetyTimeoutMs = 3e4, onChange, onPersist) {
    this.safetyTimeoutMs = safetyTimeoutMs;
    this.onChange = onChange;
    this.onPersist = onPersist;
  }
  commands = /* @__PURE__ */ new Map();
  safetyTimers = /* @__PURE__ */ new Map();
  seq = 0;
  startCommand(params) {
    const id = `cmd-${++this.seq}-${Date.now()}`;
    const entry = {
      id,
      ...params.agent.rootConvId ? { rootConvId: params.agent.rootConvId } : {},
      agentId: params.agent.id,
      agentRole: params.agent.role,
      ...params.agent.model ? { agentModel: params.agent.model } : {},
      agentColor: params.agent.color,
      commandLine: redactSecrets(params.commandLine),
      toolSummary: params.toolSummary || "PowerShell command",
      status: "running",
      exitCode: null,
      outputPreview: "",
      startedAt: Date.now(),
      finishedAt: null
    };
    this.commands.set(id, entry);
    this.trimToMax();
    const timer = setTimeout(() => {
      this.safetyTimers.delete(id);
      const cur = this.commands.get(id);
      if (cur && cur.status === "running") {
        cur.status = "done";
        cur.finishedAt = Date.now();
        this.onChange?.();
      }
    }, this.safetyTimeoutMs);
    this.safetyTimers.set(id, timer);
    this.onChange?.();
    this.onPersist?.({ ...entry });
    return { ...entry };
  }
  completeCommand(id, rawOutput, explicitExitCode) {
    const entry = this.commands.get(id);
    if (!entry) return;
    const timer = this.safetyTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.safetyTimers.delete(id);
    }
    const exitMatch = rawOutput.match(/Command exited with code\s+(-?\d+)/i);
    const exitCode = typeof explicitExitCode === "number" ? explicitExitCode : exitMatch ? Number(exitMatch[1]) : 0;
    entry.exitCode = exitCode;
    entry.status = exitCode === 0 ? "done" : "error";
    entry.outputPreview = truncateOutput(redactSecrets(rawOutput));
    entry.finishedAt = Date.now();
    this.onChange?.();
    this.onPersist?.({ ...entry });
  }
  clearCompleted() {
    let changed = false;
    for (const [id, entry] of this.commands.entries()) {
      if (entry.status !== "running") {
        this.commands.delete(id);
        changed = true;
      }
    }
    if (changed) this.onChange?.();
  }
  hydrateCommands(entries) {
    let changed = false;
    for (const raw of entries) {
      if (this.commands.has(raw.id)) continue;
      this.commands.set(raw.id, {
        ...raw,
        status: raw.status === "running" ? "done" : raw.status,
        finishedAt: raw.finishedAt ?? raw.startedAt
      });
      changed = true;
    }
    this.trimToMax();
    if (changed) this.onChange?.();
  }
  getCommands() {
    return Array.from(this.commands.values()).map((c) => ({ ...c })).sort((a, b) => a.startedAt - b.startedAt);
  }
  trimToMax() {
    const counts = /* @__PURE__ */ new Map();
    const toDelete = [];
    const newestFirst = Array.from(this.commands.entries()).reverse();
    for (const [key, entry] of newestFirst) {
      const rootKey = entry.rootConvId ?? "__none__";
      const n = (counts.get(rootKey) ?? 0) + 1;
      counts.set(rootKey, n);
      if (n > MAX_COMMANDS) toDelete.push(key);
    }
    for (const key of toDelete) {
      const timer = this.safetyTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        this.safetyTimers.delete(key);
      }
      this.commands.delete(key);
    }
  }
  reset() {
    for (const t of this.safetyTimers.values()) clearTimeout(t);
    this.safetyTimers.clear();
    this.commands.clear();
  }
  dispose() {
    this.reset();
  }
};

// src/worker/core-client.ts
import { spawn } from "node:child_process";
import fs8 from "node:fs";
import path8 from "node:path";
import readline from "node:readline";
function resolveCoreBinaryPath(pluginRoot) {
  const override = process.env.ALE_CORE_PATH;
  if (override && override.trim().length > 0) return override;
  const binName = process.platform === "win32" ? "ale-core.exe" : "ale-core";
  return path8.join(pluginRoot, "bin", binName);
}
var CoreClient = class {
  constructor(pluginRoot) {
    this.pluginRoot = pluginRoot;
  }
  child = null;
  rl = null;
  ready = false;
  stopping = false;
  crashCount = 0;
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  eventHandlers = /* @__PURE__ */ new Set();
  isReady() {
    return this.ready && this.child !== null;
  }
  onEvent(handler) {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }
  async start() {
    this.stopping = false;
    const binPath = resolveCoreBinaryPath(this.pluginRoot);
    if (!fs8.existsSync(binPath)) {
      this.ready = false;
      return false;
    }
    const ok = await this.spawnAndHandshake(binPath);
    this.ready = ok;
    return ok;
  }
  async spawnAndHandshake(binPath) {
    this.cleanupChild();
    try {
      const child = spawn(binPath, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
      this.child = child;
      if (!child.stdout || !child.stdin) {
        this.cleanupChild();
        return false;
      }
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl = rl;
      rl.on("line", (line) => this.handleLine(line));
      child.stderr?.on("data", () => {
      });
      child.on("exit", () => {
        const wasReady = this.ready;
        this.ready = false;
        this.rejectAllPending(new Error("ale-core exited"));
        this.cleanupChild();
        if (!this.stopping && wasReady && this.crashCount < 1) {
          this.crashCount += 1;
          void this.spawnAndHandshake(binPath).then((restarted) => {
            this.ready = restarted;
          });
        }
      });
      child.on("error", () => {
        this.ready = false;
        this.rejectAllPending(new Error("ale-core spawn error"));
      });
      const res = await this.request("ping", {}, 2e3);
      return Boolean(res && typeof res.version === "string");
    } catch {
      this.cleanupChild();
      return false;
    }
  }
  handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof parsed.id === "number") {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.ok) {
        entry.resolve(parsed.data);
      } else {
        entry.reject(new Error(parsed.error ?? "ale-core request failed"));
      }
      return;
    }
    if (typeof parsed.event === "string") {
      for (const handler of this.eventHandlers) {
        try {
          handler(parsed.event, parsed.data);
        } catch {
        }
      }
    }
  }
  request(cmd, args = {}, timeoutMs = 5e3) {
    const child = this.child;
    if (!child || !child.stdin || child.killed) {
      return Promise.reject(new Error("ale-core not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve3, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ale-core timeout for ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve3,
        reject,
        timer
      });
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, args })}
`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  rejectAllPending(err) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
  cleanupChild() {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.child) {
      this.child.removeAllListeners();
      this.child = null;
    }
  }
  stop() {
    this.stopping = true;
    this.ready = false;
    this.rejectAllPending(new Error("ale-core stopped"));
    const child = this.child;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
    }
    const killTimer = setTimeout(() => {
      try {
        if (!child.killed) child.kill();
      } catch {
      }
    }, 1e3);
    child.once("exit", () => clearTimeout(killTimer));
  }
};

// src/worker/data-dir.ts
import fs9 from "node:fs";
import os5 from "node:os";
import path9 from "node:path";
var APP_FOLDER = "agent-live-explorer";
var POINTER_FILE = "data-dir.json";
function getDefaultDataDir(homeDir = os5.homedir()) {
  return path9.join(homeDir, ".orca", "plugin-data", APP_FOLDER);
}
function getLegacyDataDir(platform = process.platform, env = process.env, homeDir = os5.homedir()) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path9.join(homeDir, "AppData", "Local");
    return path9.join(base, APP_FOLDER);
  }
  if (platform === "darwin") {
    return path9.join(homeDir, "Library", "Application Support", APP_FOLDER);
  }
  const xdg = env.XDG_DATA_HOME || path9.join(homeDir, ".local", "share");
  return path9.join(xdg, APP_FOLDER);
}
function readDataDirPointer(defaultDir = getDefaultDataDir()) {
  try {
    const raw = fs9.readFileSync(path9.join(defaultDir, POINTER_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed.dataDir === "string" && parsed.dataDir.trim().length > 0) {
      return parsed.dataDir.trim();
    }
  } catch {
  }
  return null;
}
function writeDataDirPointer(targetDir, defaultDir = getDefaultDataDir()) {
  try {
    fs9.mkdirSync(defaultDir, { recursive: true });
    fs9.writeFileSync(
      path9.join(defaultDir, POINTER_FILE),
      JSON.stringify({ dataDir: targetDir }, null, 2),
      "utf8"
    );
  } catch {
  }
}
function resolveInitialDataDir(storageDataDir, defaultDir = getDefaultDataDir(), legacyDir = getLegacyDataDir()) {
  if (storageDataDir && storageDataDir.trim().length > 0) {
    return storageDataDir.trim();
  }
  const pointed = readDataDirPointer(defaultDir);
  if (pointed) {
    return pointed;
  }
  const newDb = path9.join(defaultDir, "ale.db");
  const legacyDb = path9.join(legacyDir, "ale.db");
  if (!fs9.existsSync(newDb) && fs9.existsSync(legacyDb)) {
    try {
      fs9.mkdirSync(defaultDir, { recursive: true });
      fs9.copyFileSync(legacyDb, newDb);
    } catch {
      return legacyDir;
    }
  }
  return defaultDir;
}
var SYNC_SEGMENTS = ["onedrive", "dropbox", "icloud", "mobile documents"];
function detectSyncFolderWarning(dirPath) {
  if (!dirPath) return null;
  const lower = dirPath.toLowerCase();
  for (const seg of SYNC_SEGMENTS) {
    if (lower.includes(seg)) {
      return `Warning: "${dirPath}" appears to be inside a cloud-synced folder (${seg}). Syncing SQLite WAL files can cause database corruption or locks.`;
    }
  }
  return null;
}

// src/worker/diff-engine.ts
import { execFile } from "node:child_process";
import fs10 from "node:fs/promises";
import path10 from "node:path";
import { promisify } from "node:util";

// node_modules/diff/lib/index.mjs
function Diff() {
}
Diff.prototype = {
  diff: function diff(oldString, newString) {
    var _options$timeout;
    var options = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : {};
    var callback = options.callback;
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    var self = this;
    function done(value) {
      value = self.postProcess(value, options);
      if (callback) {
        setTimeout(function() {
          callback(value);
        }, 0);
        return true;
      } else {
        return value;
      }
    }
    oldString = this.castInput(oldString, options);
    newString = this.castInput(newString, options);
    oldString = this.removeEmpty(this.tokenize(oldString, options));
    newString = this.removeEmpty(this.tokenize(newString, options));
    var newLen = newString.length, oldLen = oldString.length;
    var editLength = 1;
    var maxEditLength = newLen + oldLen;
    if (options.maxEditLength != null) {
      maxEditLength = Math.min(maxEditLength, options.maxEditLength);
    }
    var maxExecutionTime = (_options$timeout = options.timeout) !== null && _options$timeout !== void 0 ? _options$timeout : Infinity;
    var abortAfterTimestamp = Date.now() + maxExecutionTime;
    var bestPath = [{
      oldPos: -1,
      lastComponent: void 0
    }];
    var newPos = this.extractCommon(bestPath[0], newString, oldString, 0, options);
    if (bestPath[0].oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
      return done(buildValues(self, bestPath[0].lastComponent, newString, oldString, self.useLongestToken));
    }
    var minDiagonalToConsider = -Infinity, maxDiagonalToConsider = Infinity;
    function execEditLength() {
      for (var diagonalPath = Math.max(minDiagonalToConsider, -editLength); diagonalPath <= Math.min(maxDiagonalToConsider, editLength); diagonalPath += 2) {
        var basePath = void 0;
        var removePath = bestPath[diagonalPath - 1], addPath = bestPath[diagonalPath + 1];
        if (removePath) {
          bestPath[diagonalPath - 1] = void 0;
        }
        var canAdd = false;
        if (addPath) {
          var addPathNewPos = addPath.oldPos - diagonalPath;
          canAdd = addPath && 0 <= addPathNewPos && addPathNewPos < newLen;
        }
        var canRemove = removePath && removePath.oldPos + 1 < oldLen;
        if (!canAdd && !canRemove) {
          bestPath[diagonalPath] = void 0;
          continue;
        }
        if (!canRemove || canAdd && removePath.oldPos < addPath.oldPos) {
          basePath = self.addToPath(addPath, true, false, 0, options);
        } else {
          basePath = self.addToPath(removePath, false, true, 1, options);
        }
        newPos = self.extractCommon(basePath, newString, oldString, diagonalPath, options);
        if (basePath.oldPos + 1 >= oldLen && newPos + 1 >= newLen) {
          return done(buildValues(self, basePath.lastComponent, newString, oldString, self.useLongestToken));
        } else {
          bestPath[diagonalPath] = basePath;
          if (basePath.oldPos + 1 >= oldLen) {
            maxDiagonalToConsider = Math.min(maxDiagonalToConsider, diagonalPath - 1);
          }
          if (newPos + 1 >= newLen) {
            minDiagonalToConsider = Math.max(minDiagonalToConsider, diagonalPath + 1);
          }
        }
      }
      editLength++;
    }
    if (callback) {
      (function exec() {
        setTimeout(function() {
          if (editLength > maxEditLength || Date.now() > abortAfterTimestamp) {
            return callback();
          }
          if (!execEditLength()) {
            exec();
          }
        }, 0);
      })();
    } else {
      while (editLength <= maxEditLength && Date.now() <= abortAfterTimestamp) {
        var ret = execEditLength();
        if (ret) {
          return ret;
        }
      }
    }
  },
  addToPath: function addToPath(path14, added, removed, oldPosInc, options) {
    var last = path14.lastComponent;
    if (last && !options.oneChangePerToken && last.added === added && last.removed === removed) {
      return {
        oldPos: path14.oldPos + oldPosInc,
        lastComponent: {
          count: last.count + 1,
          added,
          removed,
          previousComponent: last.previousComponent
        }
      };
    } else {
      return {
        oldPos: path14.oldPos + oldPosInc,
        lastComponent: {
          count: 1,
          added,
          removed,
          previousComponent: last
        }
      };
    }
  },
  extractCommon: function extractCommon(basePath, newString, oldString, diagonalPath, options) {
    var newLen = newString.length, oldLen = oldString.length, oldPos = basePath.oldPos, newPos = oldPos - diagonalPath, commonCount = 0;
    while (newPos + 1 < newLen && oldPos + 1 < oldLen && this.equals(oldString[oldPos + 1], newString[newPos + 1], options)) {
      newPos++;
      oldPos++;
      commonCount++;
      if (options.oneChangePerToken) {
        basePath.lastComponent = {
          count: 1,
          previousComponent: basePath.lastComponent,
          added: false,
          removed: false
        };
      }
    }
    if (commonCount && !options.oneChangePerToken) {
      basePath.lastComponent = {
        count: commonCount,
        previousComponent: basePath.lastComponent,
        added: false,
        removed: false
      };
    }
    basePath.oldPos = oldPos;
    return newPos;
  },
  equals: function equals(left, right, options) {
    if (options.comparator) {
      return options.comparator(left, right);
    } else {
      return left === right || options.ignoreCase && left.toLowerCase() === right.toLowerCase();
    }
  },
  removeEmpty: function removeEmpty(array) {
    var ret = [];
    for (var i = 0; i < array.length; i++) {
      if (array[i]) {
        ret.push(array[i]);
      }
    }
    return ret;
  },
  castInput: function castInput(value) {
    return value;
  },
  tokenize: function tokenize(value) {
    return Array.from(value);
  },
  join: function join3(chars) {
    return chars.join("");
  },
  postProcess: function postProcess(changeObjects) {
    return changeObjects;
  }
};
function buildValues(diff2, lastComponent, newString, oldString, useLongestToken) {
  var components = [];
  var nextComponent;
  while (lastComponent) {
    components.push(lastComponent);
    nextComponent = lastComponent.previousComponent;
    delete lastComponent.previousComponent;
    lastComponent = nextComponent;
  }
  components.reverse();
  var componentPos = 0, componentLen = components.length, newPos = 0, oldPos = 0;
  for (; componentPos < componentLen; componentPos++) {
    var component = components[componentPos];
    if (!component.removed) {
      if (!component.added && useLongestToken) {
        var value = newString.slice(newPos, newPos + component.count);
        value = value.map(function(value2, i) {
          var oldValue = oldString[oldPos + i];
          return oldValue.length > value2.length ? oldValue : value2;
        });
        component.value = diff2.join(value);
      } else {
        component.value = diff2.join(newString.slice(newPos, newPos + component.count));
      }
      newPos += component.count;
      if (!component.added) {
        oldPos += component.count;
      }
    } else {
      component.value = diff2.join(oldString.slice(oldPos, oldPos + component.count));
      oldPos += component.count;
    }
  }
  return components;
}
var characterDiff = new Diff();
function longestCommonPrefix(str1, str2) {
  var i;
  for (i = 0; i < str1.length && i < str2.length; i++) {
    if (str1[i] != str2[i]) {
      return str1.slice(0, i);
    }
  }
  return str1.slice(0, i);
}
function longestCommonSuffix(str1, str2) {
  var i;
  if (!str1 || !str2 || str1[str1.length - 1] != str2[str2.length - 1]) {
    return "";
  }
  for (i = 0; i < str1.length && i < str2.length; i++) {
    if (str1[str1.length - (i + 1)] != str2[str2.length - (i + 1)]) {
      return str1.slice(-i);
    }
  }
  return str1.slice(-i);
}
function replacePrefix(string, oldPrefix, newPrefix) {
  if (string.slice(0, oldPrefix.length) != oldPrefix) {
    throw Error("string ".concat(JSON.stringify(string), " doesn't start with prefix ").concat(JSON.stringify(oldPrefix), "; this is a bug"));
  }
  return newPrefix + string.slice(oldPrefix.length);
}
function replaceSuffix(string, oldSuffix, newSuffix) {
  if (!oldSuffix) {
    return string + newSuffix;
  }
  if (string.slice(-oldSuffix.length) != oldSuffix) {
    throw Error("string ".concat(JSON.stringify(string), " doesn't end with suffix ").concat(JSON.stringify(oldSuffix), "; this is a bug"));
  }
  return string.slice(0, -oldSuffix.length) + newSuffix;
}
function removePrefix(string, oldPrefix) {
  return replacePrefix(string, oldPrefix, "");
}
function removeSuffix(string, oldSuffix) {
  return replaceSuffix(string, oldSuffix, "");
}
function maximumOverlap(string1, string2) {
  return string2.slice(0, overlapCount(string1, string2));
}
function overlapCount(a, b) {
  var startA = 0;
  if (a.length > b.length) {
    startA = a.length - b.length;
  }
  var endB = b.length;
  if (a.length < b.length) {
    endB = a.length;
  }
  var map = Array(endB);
  var k = 0;
  map[0] = 0;
  for (var j = 1; j < endB; j++) {
    if (b[j] == b[k]) {
      map[j] = map[k];
    } else {
      map[j] = k;
    }
    while (k > 0 && b[j] != b[k]) {
      k = map[k];
    }
    if (b[j] == b[k]) {
      k++;
    }
  }
  k = 0;
  for (var i = startA; i < a.length; i++) {
    while (k > 0 && a[i] != b[k]) {
      k = map[k];
    }
    if (a[i] == b[k]) {
      k++;
    }
  }
  return k;
}
var extendedWordChars = "a-zA-Z0-9_\\u{C0}-\\u{FF}\\u{D8}-\\u{F6}\\u{F8}-\\u{2C6}\\u{2C8}-\\u{2D7}\\u{2DE}-\\u{2FF}\\u{1E00}-\\u{1EFF}";
var tokenizeIncludingWhitespace = new RegExp("[".concat(extendedWordChars, "]+|\\s+|[^").concat(extendedWordChars, "]"), "ug");
var wordDiff = new Diff();
wordDiff.equals = function(left, right, options) {
  if (options.ignoreCase) {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  return left.trim() === right.trim();
};
wordDiff.tokenize = function(value) {
  var options = arguments.length > 1 && arguments[1] !== void 0 ? arguments[1] : {};
  var parts;
  if (options.intlSegmenter) {
    if (options.intlSegmenter.resolvedOptions().granularity != "word") {
      throw new Error('The segmenter passed must have a granularity of "word"');
    }
    parts = Array.from(options.intlSegmenter.segment(value), function(segment) {
      return segment.segment;
    });
  } else {
    parts = value.match(tokenizeIncludingWhitespace) || [];
  }
  var tokens = [];
  var prevPart = null;
  parts.forEach(function(part) {
    if (/\s/.test(part)) {
      if (prevPart == null) {
        tokens.push(part);
      } else {
        tokens.push(tokens.pop() + part);
      }
    } else if (/\s/.test(prevPart)) {
      if (tokens[tokens.length - 1] == prevPart) {
        tokens.push(tokens.pop() + part);
      } else {
        tokens.push(prevPart + part);
      }
    } else {
      tokens.push(part);
    }
    prevPart = part;
  });
  return tokens;
};
wordDiff.join = function(tokens) {
  return tokens.map(function(token, i) {
    if (i == 0) {
      return token;
    } else {
      return token.replace(/^\s+/, "");
    }
  }).join("");
};
wordDiff.postProcess = function(changes, options) {
  if (!changes || options.oneChangePerToken) {
    return changes;
  }
  var lastKeep = null;
  var insertion = null;
  var deletion = null;
  changes.forEach(function(change) {
    if (change.added) {
      insertion = change;
    } else if (change.removed) {
      deletion = change;
    } else {
      if (insertion || deletion) {
        dedupeWhitespaceInChangeObjects(lastKeep, deletion, insertion, change);
      }
      lastKeep = change;
      insertion = null;
      deletion = null;
    }
  });
  if (insertion || deletion) {
    dedupeWhitespaceInChangeObjects(lastKeep, deletion, insertion, null);
  }
  return changes;
};
function dedupeWhitespaceInChangeObjects(startKeep, deletion, insertion, endKeep) {
  if (deletion && insertion) {
    var oldWsPrefix = deletion.value.match(/^\s*/)[0];
    var oldWsSuffix = deletion.value.match(/\s*$/)[0];
    var newWsPrefix = insertion.value.match(/^\s*/)[0];
    var newWsSuffix = insertion.value.match(/\s*$/)[0];
    if (startKeep) {
      var commonWsPrefix = longestCommonPrefix(oldWsPrefix, newWsPrefix);
      startKeep.value = replaceSuffix(startKeep.value, newWsPrefix, commonWsPrefix);
      deletion.value = removePrefix(deletion.value, commonWsPrefix);
      insertion.value = removePrefix(insertion.value, commonWsPrefix);
    }
    if (endKeep) {
      var commonWsSuffix = longestCommonSuffix(oldWsSuffix, newWsSuffix);
      endKeep.value = replacePrefix(endKeep.value, newWsSuffix, commonWsSuffix);
      deletion.value = removeSuffix(deletion.value, commonWsSuffix);
      insertion.value = removeSuffix(insertion.value, commonWsSuffix);
    }
  } else if (insertion) {
    if (startKeep) {
      insertion.value = insertion.value.replace(/^\s*/, "");
    }
    if (endKeep) {
      endKeep.value = endKeep.value.replace(/^\s*/, "");
    }
  } else if (startKeep && endKeep) {
    var newWsFull = endKeep.value.match(/^\s*/)[0], delWsStart = deletion.value.match(/^\s*/)[0], delWsEnd = deletion.value.match(/\s*$/)[0];
    var newWsStart = longestCommonPrefix(newWsFull, delWsStart);
    deletion.value = removePrefix(deletion.value, newWsStart);
    var newWsEnd = longestCommonSuffix(removePrefix(newWsFull, newWsStart), delWsEnd);
    deletion.value = removeSuffix(deletion.value, newWsEnd);
    endKeep.value = replacePrefix(endKeep.value, newWsFull, newWsEnd);
    startKeep.value = replaceSuffix(startKeep.value, newWsFull, newWsFull.slice(0, newWsFull.length - newWsEnd.length));
  } else if (endKeep) {
    var endKeepWsPrefix = endKeep.value.match(/^\s*/)[0];
    var deletionWsSuffix = deletion.value.match(/\s*$/)[0];
    var overlap = maximumOverlap(deletionWsSuffix, endKeepWsPrefix);
    deletion.value = removeSuffix(deletion.value, overlap);
  } else if (startKeep) {
    var startKeepWsSuffix = startKeep.value.match(/\s*$/)[0];
    var deletionWsPrefix = deletion.value.match(/^\s*/)[0];
    var _overlap = maximumOverlap(startKeepWsSuffix, deletionWsPrefix);
    deletion.value = removePrefix(deletion.value, _overlap);
  }
}
var wordWithSpaceDiff = new Diff();
wordWithSpaceDiff.tokenize = function(value) {
  var regex = new RegExp("(\\r?\\n)|[".concat(extendedWordChars, "]+|[^\\S\\n\\r]+|[^").concat(extendedWordChars, "]"), "ug");
  return value.match(regex) || [];
};
var lineDiff = new Diff();
lineDiff.tokenize = function(value, options) {
  if (options.stripTrailingCr) {
    value = value.replace(/\r\n/g, "\n");
  }
  var retLines = [], linesAndNewlines = value.split(/(\n|\r\n)/);
  if (!linesAndNewlines[linesAndNewlines.length - 1]) {
    linesAndNewlines.pop();
  }
  for (var i = 0; i < linesAndNewlines.length; i++) {
    var line = linesAndNewlines[i];
    if (i % 2 && !options.newlineIsToken) {
      retLines[retLines.length - 1] += line;
    } else {
      retLines.push(line);
    }
  }
  return retLines;
};
lineDiff.equals = function(left, right, options) {
  if (options.ignoreWhitespace) {
    if (!options.newlineIsToken || !left.includes("\n")) {
      left = left.trim();
    }
    if (!options.newlineIsToken || !right.includes("\n")) {
      right = right.trim();
    }
  } else if (options.ignoreNewlineAtEof && !options.newlineIsToken) {
    if (left.endsWith("\n")) {
      left = left.slice(0, -1);
    }
    if (right.endsWith("\n")) {
      right = right.slice(0, -1);
    }
  }
  return Diff.prototype.equals.call(this, left, right, options);
};
function diffLines(oldStr, newStr, callback) {
  return lineDiff.diff(oldStr, newStr, callback);
}
var sentenceDiff = new Diff();
sentenceDiff.tokenize = function(value) {
  return value.split(/(\S.+?[.!?])(?=\s+|$)/);
};
var cssDiff = new Diff();
cssDiff.tokenize = function(value) {
  return value.split(/([{}:;,]|\s+)/);
};
function _typeof(o) {
  "@babel/helpers - typeof";
  return _typeof = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof(o);
}
var jsonDiff = new Diff();
jsonDiff.useLongestToken = true;
jsonDiff.tokenize = lineDiff.tokenize;
jsonDiff.castInput = function(value, options) {
  var undefinedReplacement = options.undefinedReplacement, _options$stringifyRep = options.stringifyReplacer, stringifyReplacer = _options$stringifyRep === void 0 ? function(k, v) {
    return typeof v === "undefined" ? undefinedReplacement : v;
  } : _options$stringifyRep;
  return typeof value === "string" ? value : JSON.stringify(canonicalize(value, null, null, stringifyReplacer), stringifyReplacer, "  ");
};
jsonDiff.equals = function(left, right, options) {
  return Diff.prototype.equals.call(jsonDiff, left.replace(/,([\r\n])/g, "$1"), right.replace(/,([\r\n])/g, "$1"), options);
};
function canonicalize(obj, stack, replacementStack, replacer, key) {
  stack = stack || [];
  replacementStack = replacementStack || [];
  if (replacer) {
    obj = replacer(key, obj);
  }
  var i;
  for (i = 0; i < stack.length; i += 1) {
    if (stack[i] === obj) {
      return replacementStack[i];
    }
  }
  var canonicalizedObj;
  if ("[object Array]" === Object.prototype.toString.call(obj)) {
    stack.push(obj);
    canonicalizedObj = new Array(obj.length);
    replacementStack.push(canonicalizedObj);
    for (i = 0; i < obj.length; i += 1) {
      canonicalizedObj[i] = canonicalize(obj[i], stack, replacementStack, replacer, key);
    }
    stack.pop();
    replacementStack.pop();
    return canonicalizedObj;
  }
  if (obj && obj.toJSON) {
    obj = obj.toJSON();
  }
  if (_typeof(obj) === "object" && obj !== null) {
    stack.push(obj);
    canonicalizedObj = {};
    replacementStack.push(canonicalizedObj);
    var sortedKeys = [], _key;
    for (_key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, _key)) {
        sortedKeys.push(_key);
      }
    }
    sortedKeys.sort();
    for (i = 0; i < sortedKeys.length; i += 1) {
      _key = sortedKeys[i];
      canonicalizedObj[_key] = canonicalize(obj[_key], stack, replacementStack, replacer, _key);
    }
    stack.pop();
    replacementStack.pop();
  } else {
    canonicalizedObj = obj;
  }
  return canonicalizedObj;
}
var arrayDiff = new Diff();
arrayDiff.tokenize = function(value) {
  return value.slice();
};
arrayDiff.join = arrayDiff.removeEmpty = function(value) {
  return value;
};

// src/worker/diff-engine.ts
var execFileAsync = promisify(execFile);
var MAX_DIFF_FILE_BYTES = 500 * 1024;
var MAX_CACHE_ENTRIES = 30;
function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}
function computeFocusedDiff(oldText, newText, contextLines = 10) {
  const changes = diffLines(oldText, newText);
  const rawLines = [];
  let oldLine = 1;
  let newLine = 1;
  let added = 0;
  let removed = 0;
  for (const part of changes) {
    const split = part.value.split(/\r?\n/);
    if (split.length > 0 && split[split.length - 1] === "") {
      split.pop();
    }
    for (const lineText of split) {
      if (part.added) {
        added += 1;
        rawLines.push({
          type: "added",
          content: lineText,
          oldLineNumber: null,
          newLineNumber: newLine
        });
        newLine += 1;
      } else if (part.removed) {
        removed += 1;
        rawLines.push({
          type: "removed",
          content: lineText,
          oldLineNumber: oldLine,
          newLineNumber: null
        });
        oldLine += 1;
      } else {
        rawLines.push({
          type: "context",
          content: lineText,
          oldLineNumber: oldLine,
          newLineNumber: newLine
        });
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  const windows = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (rawLines[i].type === "context") continue;
    const start = Math.max(0, i - contextLines);
    const end = Math.min(rawLines.length - 1, i + contextLines);
    const prev = windows[windows.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      windows.push({ start, end });
    }
  }
  const hunks = windows.map((w) => {
    const slice = rawLines.slice(w.start, w.end + 1);
    const firstOld = slice.find((l) => l.oldLineNumber !== null)?.oldLineNumber ?? 1;
    const firstNew = slice.find((l) => l.newLineNumber !== null)?.newLineNumber ?? 1;
    const oldCount = slice.filter((l) => l.oldLineNumber !== null).length;
    const newCount = slice.filter((l) => l.newLineNumber !== null).length;
    return {
      oldStart: firstOld,
      oldLines: oldCount,
      newStart: firstNew,
      newLines: newCount,
      lines: slice
    };
  });
  return { hunks, added, removed };
}
var DiffEngine = class {
  cache = /* @__PURE__ */ new Map();
  revealedPaths = /* @__PURE__ */ new Set();
  coreClient = null;
  setCoreClient(client) {
    this.coreClient = client;
  }
  revealPath(relPath) {
    this.revealedPaths.add(relPath);
  }
  clearRevealed() {
    this.revealedPaths.clear();
  }
  async captureBaseline(workspaceRoot, relPath) {
    if (isSecretPath(relPath) && !this.revealedPaths.has(relPath)) return;
    if (this.cache.has(relPath)) return;
    const absPath = path10.join(workspaceRoot, relPath);
    try {
      const stat4 = await fs10.stat(absPath);
      if (stat4.size > MAX_DIFF_FILE_BYTES) return;
      const buf = await fs10.readFile(absPath);
      if (isBinaryBuffer(buf)) return;
      this.setCache(relPath, buf.toString("utf8"));
    } catch {
    }
  }
  setCache(relPath, content) {
    if (this.cache.has(relPath)) {
      this.cache.delete(relPath);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== void 0) this.cache.delete(oldest);
    }
    this.cache.set(relPath, content);
  }
  async readGitHead(workspaceRoot, relPath) {
    const posixRel = relPath.replace(/\\/g, "/");
    try {
      const { stdout } = await execFileAsync("git", ["show", `HEAD:${posixRel}`], {
        cwd: workspaceRoot,
        maxBuffer: MAX_DIFF_FILE_BYTES,
        encoding: "utf8"
      });
      return stdout;
    } catch {
      return null;
    }
  }
  async getDiff(workspaceRoot, relPath, mode, state, guardedPatterns) {
    const isGuarded = isGuardedPath(relPath, guardedPatterns);
    const isSecret = isSecretPath(relPath);
    const language = detectLanguage(relPath);
    if (isSecret && !this.revealedPaths.has(relPath)) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: false,
        isTooLarge: false,
        isMasked: true,
        isGuarded: true,
        language
      };
    }
    const absPath = path10.join(workspaceRoot, relPath);
    let buf;
    try {
      const stat4 = await fs10.stat(absPath);
      if (stat4.size > MAX_DIFF_FILE_BYTES) {
        return {
          relPath,
          state,
          added: 0,
          removed: 0,
          hunks: [],
          isBinary: false,
          isTooLarge: true,
          sizeBytes: stat4.size,
          isMasked: false,
          isGuarded,
          language
        };
      }
      buf = await fs10.readFile(absPath);
    } catch (err) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: false,
        isTooLarge: false,
        isMasked: false,
        isGuarded,
        language,
        error: String(err)
      };
    }
    if (isBinaryBuffer(buf)) {
      return {
        relPath,
        state,
        added: 0,
        removed: 0,
        hunks: [],
        isBinary: true,
        isTooLarge: false,
        sizeBytes: buf.length,
        isMasked: false,
        isGuarded,
        language: "text"
      };
    }
    const newText = buf.toString("utf8");
    if (this.coreClient?.isReady() && mode === "focused" && !this.cache.has(relPath)) {
      try {
        const res = await this.coreClient.request("file_diff", { root: workspaceRoot, rel: relPath, newText });
        if (res && Array.isArray(res.hunks)) {
          return {
            relPath,
            state,
            added: res.added ?? 0,
            removed: res.removed ?? 0,
            hunks: res.hunks,
            isBinary: Boolean(res.isBinary),
            isTooLarge: Boolean(res.tooLarge),
            sizeBytes: buf.length,
            isMasked: false,
            isGuarded,
            language
          };
        }
      } catch {
      }
    }
    let oldText = this.cache.get(relPath);
    if (oldText === void 0) {
      const headText = await this.readGitHead(workspaceRoot, relPath);
      oldText = headText ?? "";
      if (headText !== null) {
        this.setCache(relPath, headText);
      }
    }
    const { hunks, added, removed } = computeFocusedDiff(oldText, newText, 10);
    return {
      relPath,
      state,
      added,
      removed,
      hunks,
      ...mode === "full" ? { fullContent: newText } : {},
      isBinary: false,
      isTooLarge: false,
      sizeBytes: buf.length,
      isMasked: false,
      isGuarded,
      language
    };
  }
};

// src/worker/file-actions.ts
import { execFile as execFile2 } from "node:child_process";
import path11 from "node:path";
import { promisify as promisify2 } from "node:util";
var execFileAsync2 = promisify2(execFile2);
async function openFileInOrca(orca, workspaceId, workspaceRoot, relPath) {
  if (!workspaceId || !workspaceRoot) {
    return { opened: false, error: "No active workspace" };
  }
  const absPath = path11.resolve(workspaceRoot, relPath);
  if (!isInsideWorkspace(absPath, workspaceRoot)) {
    return { opened: false, error: "Path outside workspace" };
  }
  try {
    await orca.host.call("editor.open", {
      workspaceId,
      path: absPath
    });
    return { opened: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { opened: false, error: message };
  }
}
async function revertWorkspaceFile(workspaceRoot, relPath) {
  if (!workspaceRoot) {
    return { reverted: false, error: "No active workspace" };
  }
  const absPath = path11.resolve(workspaceRoot, relPath);
  if (!isInsideWorkspace(absPath, workspaceRoot)) {
    return { reverted: false, error: "Path outside workspace" };
  }
  const posixRel = toWorkspaceRelative(absPath, workspaceRoot);
  if (!posixRel || posixRel === ".git" || posixRel.startsWith(".git/")) {
    return { reverted: false, error: "Protected git path" };
  }
  try {
    await execFileAsync2("git", ["checkout", "--", posixRel], {
      cwd: workspaceRoot,
      windowsHide: true
    });
    return { reverted: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { reverted: false, error: message };
  }
}

// src/worker/git-changes.ts
import { execFile as execFile3 } from "node:child_process";
import path12 from "node:path";
import { promisify as promisify3 } from "node:util";
var execFileAsync3 = promisify3(execFile3);
function normalizeGitPath(rawPath, workspaceRoot) {
  let cleaned = rawPath.trim();
  if (cleaned.includes(" -> ")) {
    cleaned = cleaned.split(" -> ").pop()?.trim() ?? cleaned;
  }
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  cleaned = cleaned.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned) return null;
  if (workspaceRoot) {
    return toWorkspaceRelative(path12.resolve(workspaceRoot, cleaned), workspaceRoot);
  }
  return cleaned;
}
function parseNumstatInto(raw, statsMap, workspaceRoot) {
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("	");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const removed = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const relPath = normalizeGitPath(parts.slice(2).join("	"), workspaceRoot);
    if (!relPath) continue;
    const prev = statsMap.get(relPath);
    if (prev) {
      prev.added += added;
      prev.removed += removed;
    } else {
      statsMap.set(relPath, { added, removed });
    }
  }
}
function parsePorcelainAndNumstat(porcelainOut, unstagedNumstat, stagedNumstat, workspaceRoot) {
  const statsMap = /* @__PURE__ */ new Map();
  parseNumstatInto(unstagedNumstat, statsMap, workspaceRoot);
  parseNumstatInto(stagedNumstat, statsMap, workspaceRoot);
  const result = {};
  for (const line of porcelainOut.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    const rawPath = line.slice(3);
    const relPath = normalizeGitPath(rawPath, workspaceRoot);
    if (!relPath) continue;
    let status = "M";
    if (xy === "??") {
      status = "?";
    } else if (xy.includes("D")) {
      status = "D";
    } else if (xy.includes("A")) {
      status = "A";
    } else {
      status = "M";
    }
    const stat4 = statsMap.get(relPath);
    result[relPath] = {
      relPath,
      status,
      added: stat4?.added ?? 0,
      removed: stat4?.removed ?? 0
    };
  }
  return result;
}
async function runGitCommand(workspaceRoot, args) {
  const { stdout } = await execFileAsync3(
    "git",
    ["-c", "core.quotepath=false", ...args],
    {
      cwd: workspaceRoot,
      windowsHide: true,
      timeout: 3e3,
      maxBuffer: 2 * 1024 * 1024
    }
  );
  return stdout;
}
async function readGitChanges(workspaceRoot) {
  if (!workspaceRoot) return {};
  try {
    const [porcelain, unstaged, staged] = await Promise.all([
      runGitCommand(workspaceRoot, ["status", "--porcelain", "-uall"]),
      runGitCommand(workspaceRoot, ["diff", "--numstat"]).catch(() => ""),
      runGitCommand(workspaceRoot, ["diff", "--cached", "--numstat"]).catch(() => "")
    ]);
    return parsePorcelainAndNumstat(porcelain, unstaged, staged, workspaceRoot);
  } catch {
    return {};
  }
}

// src/worker/ipc-bridge.ts
var IpcBridge = class {
  constructor(deps) {
    this.deps = deps;
    this.coalesceMs = deps.coalesceMs ?? 80;
  }
  coalesceMs;
  flushTimer = null;
  pendingTreeChanged = false;
  disposables = [];
  registerHandlers() {
    const { orca, stateMachine, diffEngine, getWorkspaceInfo, getSettings, saveSettings } = this.deps;
    this.disposables.push(
      orca.panels.handle("ping", () => ({
        ok: true,
        workspaceRoot: getWorkspaceInfo().workspaceRoot
      }))
    );
    this.disposables.push(
      orca.panels.handle("getSnapshot", () => {
        const info = getWorkspaceInfo();
        return {
          workspaceRoot: info.workspaceRoot,
          workspaceName: info.workspaceName,
          branch: info.branch,
          tree: info.tree,
          treeMeta: info.treeMeta,
          statuses: stateMachine.getStatuses(),
          fileStatuses: stateMachine.getStatusEntries(),
          gitChanges: this.deps.getGitChanges?.() ?? {},
          pinnedFiles: stateMachine.getPinnedFiles(),
          lastModifiedFile: stateMachine.getLastModifiedFile(),
          agents: this.deps.getAgents(),
          commands: this.deps.getCommands(),
          tokenMetrics: this.deps.getTokenMetrics?.() ?? {
            contextTokens: 0,
            latestCacheReadTokens: 0,
            cacheHitPct: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTurns: 0
          },
          timeline: this.deps.getTimeline?.() ?? [],
          settings: getSettings(),
          codexDiagnostics: this.deps.getCodexDiagnostics?.()
        };
      })
    );
    this.disposables.push(
      orca.panels.handle("refreshTree", async () => {
        if (this.deps.refreshTree) {
          return this.deps.refreshTree();
        }
        const info = getWorkspaceInfo();
        return {
          tree: info.tree,
          treeMeta: info.treeMeta ?? { truncated: false, scannedCount: info.tree.length }
        };
      })
    );
    this.disposables.push(
      orca.panels.handle("expandDir", async (input) => {
        if (!this.deps.expandDir) {
          return { relPath: input.relPath, children: [], error: "Not supported" };
        }
        return this.deps.expandDir(input.relPath);
      })
    );
    this.disposables.push(
      orca.panels.handle("getFileDiff", async (input) => {
        const info = getWorkspaceInfo();
        const root = info.workspaceRoot;
        if (!root) {
          return {
            relPath: input.relPath,
            state: "idle",
            added: 0,
            removed: 0,
            hunks: [],
            isBinary: false,
            isTooLarge: false,
            isMasked: false,
            isGuarded: false,
            language: "text",
            error: "No active workspace"
          };
        }
        const entry = stateMachine.getStatuses()[input.relPath];
        return diffEngine.getDiff(
          root,
          input.relPath,
          input.mode,
          entry?.state ?? "idle",
          getSettings().guardedPaths
        );
      })
    );
    this.disposables.push(
      orca.panels.handle("revealMaskedFile", (input) => {
        diffEngine.revealPath(input.relPath);
        return { ok: true };
      })
    );
    this.disposables.push(
      orca.panels.handle("updateSettings", async (input) => {
        const updated = await saveSettings(input);
        stateMachine.updateSettings(updated);
        this.scheduleDelta(false);
        return updated;
      })
    );
    this.disposables.push(
      orca.panels.handle("clearCompletedCommands", () => {
        this.deps.clearCompletedCommands();
        this.scheduleDelta(false);
        return { ok: true };
      })
    );
    this.disposables.push(
      orca.panels.handle("openInEditor", async (input) => {
        if (!this.deps.openInEditor) {
          return { opened: false, error: "Not supported" };
        }
        return this.deps.openInEditor(input.path);
      })
    );
    this.disposables.push(
      orca.panels.handle("revertFile", async (input) => {
        if (!this.deps.revertFile) {
          return { reverted: false, error: "Not supported" };
        }
        const res = await this.deps.revertFile(input.path);
        if (res.reverted) {
          this.scheduleDelta(true);
        }
        return res;
      })
    );
    this.disposables.push(
      orca.panels.handle("getUsageSummary", async () => {
        if (!this.deps.getUsageSummary) return null;
        return this.deps.getUsageSummary();
      })
    );
    this.disposables.push(
      orca.panels.handle("queryActivityLogs", async (input) => {
        if (!this.deps.queryActivityLogs) {
          return { rows: [], nextCursor: null };
        }
        return this.deps.queryActivityLogs(input ?? {});
      })
    );
    this.disposables.push(
      orca.panels.handle("switchDataDir", async (input) => {
        if (!this.deps.switchDataDir) {
          return { ok: false, dataDir: input.dataDir, error: "Not supported" };
        }
        return this.deps.switchDataDir(input);
      })
    );
  }
  scheduleDelta(treeChanged = false) {
    if (treeChanged) this.pendingTreeChanged = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, this.coalesceMs);
  }
  flushNow() {
    const { orca, stateMachine } = this.deps;
    const payload = {
      statuses: stateMachine.getStatuses(),
      fileStatuses: stateMachine.getStatusEntries(),
      gitChanges: this.deps.getGitChanges?.() ?? {},
      pinnedFiles: stateMachine.getPinnedFiles(),
      lastModifiedFile: stateMachine.getLastModifiedFile(),
      agents: this.deps.getAgents(),
      commands: this.deps.getCommands(),
      tokenMetrics: this.deps.getTokenMetrics?.() ?? {
        contextTokens: 0,
        latestCacheReadTokens: 0,
        cacheHitPct: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTurns: 0
      },
      timeline: this.deps.getTimeline?.() ?? [],
      codexDiagnostics: this.deps.getCodexDiagnostics?.()
    };
    if (this.pendingTreeChanged) {
      payload.treeChanged = true;
      payload.treeMeta = this.deps.getWorkspaceInfo().treeMeta;
      this.pendingTreeChanged = false;
    }
    orca.panels.post("state:delta", payload);
  }
  notifyWorkspaceSwitched() {
    const { orca, stateMachine, getWorkspaceInfo, getSettings } = this.deps;
    const info = getWorkspaceInfo();
    const snapshot = {
      workspaceRoot: info.workspaceRoot,
      workspaceName: info.workspaceName,
      branch: info.branch,
      tree: [],
      treeMeta: info.treeMeta,
      statuses: stateMachine.getStatuses(),
      fileStatuses: stateMachine.getStatusEntries(),
      gitChanges: this.deps.getGitChanges?.() ?? {},
      pinnedFiles: stateMachine.getPinnedFiles(),
      lastModifiedFile: stateMachine.getLastModifiedFile(),
      agents: this.deps.getAgents(),
      commands: this.deps.getCommands(),
      tokenMetrics: this.deps.getTokenMetrics?.() ?? {
        contextTokens: 0,
        latestCacheReadTokens: 0,
        cacheHitPct: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTurns: 0
      },
      timeline: this.deps.getTimeline?.() ?? [],
      settings: getSettings(),
      codexDiagnostics: this.deps.getCodexDiagnostics?.()
    };
    orca.panels.post("workspace:switched", snapshot);
  }
  dispose() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
};

// src/worker/state-machine.ts
var PRIORITY = {
  deleting: 5,
  creating: 4,
  writing: 3,
  reading: 2,
  recently_modified: 1,
  idle: 0
};
var FileStateMachine = class _FileStateMachine {
  minDisplayMs;
  readDisplayMs;
  decayMs;
  safetyTimeoutMs;
  maxPinned;
  settings;
  entries = /* @__PURE__ */ new Map();
  timers = /* @__PURE__ */ new Map();
  lastModifiedFile = null;
  onChange;
  constructor(options = {}) {
    this.minDisplayMs = options.minDisplayMs ?? 1200;
    this.readDisplayMs = options.readDisplayMs ?? 6e3;
    this.decayMs = options.decayMs ?? 3e3;
    this.safetyTimeoutMs = options.safetyTimeoutMs ?? 15e3;
    this.maxPinned = options.maxPinned ?? 8;
    this.settings = options.settings ?? { ...DEFAULT_PLUGIN_SETTINGS };
    this.onChange = options.onChange;
  }
  static keyOf(rootConvId, relPath) {
    return `${rootConvId ?? "__fs__"}::${relPath}`;
  }
  updateSettings(next) {
    this.settings = next;
    const changed = [];
    for (const entry of this.entries.values()) {
      const relPath = entry.relPath;
      const isGuarded = isGuardedPath(relPath, next.guardedPaths);
      if (entry.isGuarded !== isGuarded) {
        entry.isGuarded = isGuarded;
        changed.push(relPath);
      }
    }
    if (changed.length > 0) this.onChange?.(changed);
  }
  applyEvent(ev) {
    const relPath = ev.relPath;
    const now = ev.timestamp || Date.now();
    const key = _FileStateMachine.keyOf(ev.rootConvId, relPath);
    const existing = this.entries.get(key);
    const entry = existing ?? {
      relPath,
      state: "idle",
      isGuarded: isGuardedPath(relPath, this.settings.guardedPaths),
      isSecret: isSecretPath(relPath),
      lastToolName: ev.toolName,
      lastSource: ev.source,
      updatedAt: now,
      startedAt: now
    };
    entry.lastToolName = ev.toolName;
    entry.lastSource = ev.source;
    entry.updatedAt = now;
    entry.isGuarded = isGuardedPath(relPath, this.settings.guardedPaths);
    entry.isSecret = isSecretPath(relPath);
    if (ev.agentId !== void 0) entry.agentId = ev.agentId;
    if (ev.agentRole !== void 0) entry.agentRole = ev.agentRole;
    if (ev.agentModel !== void 0) entry.agentModel = ev.agentModel;
    if (ev.agentColor !== void 0) entry.agentColor = ev.agentColor;
    if (ev.provider !== void 0) entry.provider = ev.provider;
    if (ev.rootConvId !== void 0) entry.rootConvId = ev.rootConvId;
    if (ev.kind === "tool_start") {
      this.clearTimers(key);
      entry.state = ev.action;
      entry.startedAt = now;
      this.entries.set(key, entry);
      if (ev.action === "writing" || ev.action === "creating") {
        this.lastModifiedFile = relPath;
      }
      this.scheduleSafetyTimeout(key);
      this.onChange?.([relPath]);
      return;
    }
    if (ev.kind === "tool_end") {
      const elapsed = now - entry.startedAt;
      const isMutating = ev.action === "writing" || ev.action === "creating";
      if (isMutating) {
        this.lastModifiedFile = relPath;
      }
      if (entry.state === "idle") {
        entry.state = ev.action;
        entry.startedAt = now;
        this.entries.set(key, entry);
        this.onChange?.([relPath]);
      }
      const targetDisplayMs = ev.action === "deleting" ? this.decayMs : isMutating ? this.minDisplayMs : this.readDisplayMs;
      const remainingMin = Math.max(0, targetDisplayMs - elapsed);
      this.clearTimers(key);
      const t = this.getOrCreateTimers(key);
      t.decayTimer = setTimeout(() => {
        if (isMutating) {
          this.transitionTo(key, "recently_modified");
          this.scheduleIdleAfterDecay(key);
        } else {
          this.transitionTo(key, "idle");
        }
      }, remainingMin);
      this.scheduleSafetyTimeout(key);
      return;
    }
    if (ev.kind === "fs_change") {
      if (ev.action === "deleting") {
        this.clearTimers(key);
        entry.state = "deleting";
        entry.startedAt = now;
        this.entries.set(key, entry);
        this.scheduleIdleAfterDecay(key);
        this.scheduleSafetyTimeout(key);
        this.onChange?.([relPath]);
        return;
      }
      this.lastModifiedFile = relPath;
      if ((entry.state === "writing" || entry.state === "creating") && now - entry.startedAt < this.minDisplayMs) {
        return;
      }
      this.clearTimers(key);
      entry.state = ev.action === "creating" ? "creating" : "recently_modified";
      if (entry.state === "creating") {
        entry.startedAt = now;
        this.entries.set(key, entry);
        const t = this.getOrCreateTimers(key);
        t.decayTimer = setTimeout(() => {
          this.transitionTo(key, "recently_modified");
          this.scheduleIdleAfterDecay(key);
        }, this.minDisplayMs);
      } else {
        this.entries.set(key, entry);
        this.scheduleIdleAfterDecay(key);
      }
      this.scheduleSafetyTimeout(key);
      this.onChange?.([relPath]);
    }
  }
  transitionTo(key, nextState) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.state = nextState;
    entry.updatedAt = Date.now();
    if (nextState === "idle") {
      this.clearTimers(key);
    }
    this.onChange?.([entry.relPath]);
  }
  scheduleIdleAfterDecay(key) {
    const t = this.getOrCreateTimers(key);
    if (t.idleTimer) clearTimeout(t.idleTimer);
    t.idleTimer = setTimeout(() => {
      this.transitionTo(key, "idle");
    }, this.decayMs);
  }
  scheduleSafetyTimeout(key) {
    const t = this.getOrCreateTimers(key);
    if (t.safetyTimer) clearTimeout(t.safetyTimer);
    t.safetyTimer = setTimeout(() => {
      this.transitionTo(key, "idle");
    }, this.safetyTimeoutMs);
  }
  getOrCreateTimers(key) {
    let t = this.timers.get(key);
    if (!t) {
      t = {};
      this.timers.set(key, t);
    }
    return t;
  }
  clearTimers(key) {
    const t = this.timers.get(key);
    if (!t) return;
    if (t.decayTimer) clearTimeout(t.decayTimer);
    if (t.safetyTimer) clearTimeout(t.safetyTimer);
    if (t.idleTimer) clearTimeout(t.idleTimer);
    this.timers.delete(key);
  }
  /** One entry per relPath (most recently updated owner wins) for legacy/global consumers. */
  getStatuses() {
    const out = {};
    for (const v of this.entries.values()) {
      if (v.state === "idle") continue;
      const prev = out[v.relPath];
      if (!prev || v.updatedAt >= prev.updatedAt) out[v.relPath] = { ...v };
    }
    return out;
  }
  /** All non-idle entries including per-conversation owners (for panel-side filtering). */
  getStatusEntries() {
    return Array.from(this.entries.values()).filter((e) => e.state !== "idle").map((e) => ({ ...e }));
  }
  getPinnedFiles() {
    return Array.from(this.entries.values()).filter((e) => e.state !== "idle").sort((a, b) => {
      const pDiff = PRIORITY[b.state] - PRIORITY[a.state];
      if (pDiff !== 0) return pDiff;
      return b.updatedAt - a.updatedAt;
    }).slice(0, this.maxPinned).map((e) => ({ ...e }));
  }
  getLastModifiedFile() {
    return this.lastModifiedFile;
  }
  reset() {
    for (const k of Array.from(this.timers.keys())) {
      this.clearTimers(k);
    }
    this.entries.clear();
    this.lastModifiedFile = null;
  }
  dispose() {
    this.reset();
  }
};

// src/worker/status-notifier.ts
var STATUS_ITEM_ID = "live-status";
var MAX_STATUS_TEXT_LEN = 64;
var MAX_TOOLTIP_LEN = 256;
function truncateText(text, maxLen) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}
var StatusBarUpdater = class {
  constructor(orca, debounceMs = 500) {
    this.orca = orca;
    this.debounceMs = debounceMs;
  }
  timer = null;
  lastPayloadKey = "";
  settings = { ...DEFAULT_PLUGIN_SETTINGS };
  updateSettings(settings) {
    this.settings = { ...settings };
  }
  schedule(agents, metrics, activeFile) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(agents, metrics, activeFile);
    }, this.debounceMs);
  }
  async flush(agents, metrics, activeFile) {
    const working = agents.filter((a) => a.status === "working");
    const workingCount = working.length;
    const activeModel = metrics.activeModel ?? agents.find((a) => a.isMain)?.model ?? agents[0]?.model;
    const ctxEval = evaluateContextUsage(metrics.contextTokens, activeModel, this.settings);
    const ctxLabel = `${formatContextTokens(metrics.contextTokens)}/${formatContextLimit(ctxEval.maxTokens)}`;
    let rawText = "Agent Idle";
    let tone = "neutral";
    if (workingCount > 0) {
      tone = "accent";
      const filePart = activeFile ? ` \xB7 ${activeFile.split("/").pop() ?? activeFile}` : "";
      rawText = metrics.contextTokens > 0 ? `${workingCount} working \xB7 ${ctxLabel}${filePart}` : `${workingCount} working${filePart}`;
    } else if (metrics.totalTurns > 0 || metrics.contextTokens > 0) {
      rawText = `Idle \xB7 ${ctxLabel} \xB7 ${metrics.totalTurns}t`;
    }
    const text = truncateText(rawText, MAX_STATUS_TEXT_LEN);
    const workingNames = working.map((a) => a.role).join(", ") || "None";
    const modelPart = activeModel ? ` (${activeModel})` : "";
    const tooltip = truncateText(
      `Working: ${workingNames} | Context: ${metrics.contextTokens.toLocaleString()} / ${ctxEval.maxTokens.toLocaleString()} (${ctxEval.usedPct}%)${modelPart} | Cache Hit: ${metrics.cacheHitPct}% | Output: ${metrics.outputTokens.toLocaleString()}`,
      MAX_TOOLTIP_LEN
    );
    const payloadKey = `${tone}|${text}|${tooltip}`;
    if (payloadKey === this.lastPayloadKey) return;
    this.lastPayloadKey = payloadKey;
    try {
      await this.orca.host.call("statusBar.update", {
        id: STATUS_ITEM_ID,
        text,
        icon: "activity",
        tone,
        tooltip,
        visible: true
      });
    } catch {
    }
  }
  dispose() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
};
var SmartNotifier = class {
  constructor(orca, cooldownMs = 1e4, minRunDurationMs = 2e4) {
    this.orca = orca;
    this.cooldownMs = cooldownMs;
    this.minRunDurationMs = minRunDurationMs;
  }
  lastGuardedAt = /* @__PURE__ */ new Map();
  workingStartedAt = null;
  lastStatusNotifyAt = null;
  enabled = true;
  minRunDurationMs;
  settings = { ...DEFAULT_PLUGIN_SETTINGS };
  lastEffectiveCompactTokens = 0;
  contextWarned = false;
  updateSettings(settings) {
    this.enabled = settings.notificationsEnabled;
    this.minRunDurationMs = Math.max(1, settings.longRunThresholdSec) * 1e3;
    const changed = settings.contextWarnMode !== this.settings.contextWarnMode || settings.contextWarnTokens !== this.settings.contextWarnTokens || settings.customContextMaxTokens !== this.settings.customContextMaxTokens;
    this.settings = { ...settings };
    if (changed) {
      this.contextWarned = false;
    }
  }
  resetWorkspace() {
    this.contextWarned = false;
    this.lastEffectiveCompactTokens = 0;
    this.workingStartedAt = null;
  }
  async checkContextThreshold(contextTokens, activeModel) {
    const ctxEval = evaluateContextUsage(contextTokens, activeModel, this.settings);
    if (ctxEval.compactTokens !== this.lastEffectiveCompactTokens) {
      this.lastEffectiveCompactTokens = ctxEval.compactTokens;
      this.contextWarned = false;
    }
    if (contextTokens < ctxEval.compactTokens * 0.7) {
      this.contextWarned = false;
      return false;
    }
    if (!this.enabled || this.contextWarned || ctxEval.level !== "high") {
      return false;
    }
    this.contextWarned = true;
    const modelSuffix = activeModel ? ` on ${activeModel}` : "";
    try {
      await this.orca.host.call("notifications.show", {
        title: "Context Window High",
        body: `Reached ${formatContextTokens(contextTokens)} / ${formatContextLimit(ctxEval.maxTokens)} (${ctxEval.usedPct}%)${modelSuffix}. Consider running /compact.`
      });
      return true;
    } catch {
      return false;
    }
  }
  async notifyGuardedPath(relPath, agentRole, now = Date.now()) {
    if (!this.enabled) return false;
    const prev = this.lastGuardedAt.get(relPath);
    if (prev !== void 0 && now - prev < this.cooldownMs) return false;
    this.lastGuardedAt.set(relPath, now);
    const prefix = agentRole ? `[${agentRole}] ` : "";
    try {
      await this.orca.host.call("notifications.show", {
        title: "Guarded Path Touched",
        body: `${prefix}${relPath}`
      });
      return true;
    } catch {
      return false;
    }
  }
  async onAgentStatusChanged(state, agentName, now = Date.now()) {
    if (state === "working") {
      if (this.workingStartedAt === null) {
        this.workingStartedAt = now;
      }
      return false;
    }
    const startedAt = this.workingStartedAt;
    if (state === "done") {
      this.workingStartedAt = null;
      if (startedAt === null || now - startedAt < this.minRunDurationMs) {
        return false;
      }
    } else if (state === "blocked") {
      this.workingStartedAt = null;
    } else {
      return false;
    }
    if (!this.enabled) return false;
    if (this.lastStatusNotifyAt !== null && now - this.lastStatusNotifyAt < this.cooldownMs) {
      return false;
    }
    this.lastStatusNotifyAt = now;
    const elapsedSec = startedAt !== null ? Math.round((now - startedAt) / 1e3) : 0;
    const label = agentName ? `${agentName} ` : "Agent ";
    const title = state === "blocked" ? "Agent Blocked" : "Agent Finished";
    const body = state === "blocked" ? `${label}needs input or approval.` : `${label}completed after ${elapsedSec}s.`;
    try {
      await this.orca.host.call("notifications.show", { title, body });
      return true;
    } catch {
      return false;
    }
  }
};

// src/shared/metrics.ts
function computeTokenMetrics(agents) {
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let totalTurns = 0;
  let bestWorkingMain;
  let bestIdleMain;
  let bestAnyWithCtx;
  let bestAnyMain;
  for (const a of agents) {
    cacheReadTokens += a.cacheReadTokens;
    outputTokens += a.outputTokens;
    totalTurns += a.turns;
    if (a.isMain) {
      if (!bestAnyMain || a.lastActivityAt >= bestAnyMain.lastActivityAt) {
        bestAnyMain = a;
      }
      if (a.contextTokens > 0) {
        if (a.status === "working") {
          if (!bestWorkingMain || a.lastActivityAt >= bestWorkingMain.lastActivityAt) {
            bestWorkingMain = a;
          }
        } else if (!bestIdleMain || a.lastActivityAt >= bestIdleMain.lastActivityAt) {
          bestIdleMain = a;
        }
      }
    }
    if (a.contextTokens > 0) {
      if (!bestAnyWithCtx || a.lastActivityAt >= bestAnyWithCtx.lastActivityAt) {
        bestAnyWithCtx = a;
      }
    }
  }
  const focusAgent = bestWorkingMain ?? bestIdleMain ?? bestAnyWithCtx ?? bestAnyMain;
  const contextTokens = focusAgent?.contextTokens ?? 0;
  const latestCacheReadTokens = focusAgent?.latestCacheReadTokens ?? 0;
  const activeModel = focusAgent?.model;
  const activeProvider = focusAgent?.provider;
  const cacheHitPct = contextTokens > 0 ? Math.min(100, Math.round(latestCacheReadTokens / contextTokens * 100)) : 0;
  return {
    contextTokens,
    ...activeModel ? { activeModel } : {},
    ...activeProvider ? { activeProvider } : {},
    latestCacheReadTokens,
    cacheHitPct,
    cacheReadTokens,
    outputTokens,
    totalTurns
  };
}

// src/worker/subagent-registry.ts
var PROVIDER_MAIN_COLORS = {
  antigravity: "#f59e0b",
  "claude-code": "#d97757",
  codex: "#10b981"
};
var PROVIDER_MAIN_ROLES = {
  antigravity: "Main Agent",
  "claude-code": "Claude Code",
  codex: "Codex CLI"
};
var SUBAGENT_PALETTE = [
  "#a855f7",
  // Purple
  "#06b6d4",
  // Cyan
  "#ec4899",
  // Pink
  "#10b981",
  // Emerald
  "#6366f1",
  // Indigo
  "#f97316"
  // Orange
];
var UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
var MAX_TIMELINE_EVENTS = 50;
var MAX_SEEN_STEPS = 2e3;
function addBounded(set, value, maxSize) {
  set.add(value);
  if (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== void 0) set.delete(oldest);
  }
}
var SubagentRegistry = class {
  constructor(idleTimeoutMs = 8e3, onChange, onTimelinePersist) {
    this.idleTimeoutMs = idleTimeoutMs;
    this.onChange = onChange;
    this.onTimelinePersist = onTimelinePersist;
  }
  agents = /* @__PURE__ */ new Map();
  pendingInvokes = [];
  idleTimers = /* @__PURE__ */ new Map();
  seenSteps = /* @__PURE__ */ new Set();
  touchedFilesByAgent = /* @__PURE__ */ new Map();
  timeline = [];
  mainConvIdByRoot = /* @__PURE__ */ new Map();
  parentByConv = /* @__PURE__ */ new Map();
  subagentCounter = 0;
  timelineCounter = 0;
  /**
   * Declares that `convId` is a child (subagent) of `parentConvId`. Its `rootConvId` becomes the
   * parent's root. Safe to call before the agent exists or repeatedly.
   */
  registerParent(convId, parentConvId) {
    if (!convId || !parentConvId || convId === parentConvId) return;
    this.parentByConv.set(convId, parentConvId);
    const existing = this.agents.get(convId);
    if (existing) {
      if (this.mainConvIdByRoot.get(existing.rootConvId ?? convId) === convId) {
        this.mainConvIdByRoot.delete(existing.rootConvId ?? convId);
      }
      existing.parentConvId = parentConvId;
      existing.rootConvId = this.resolveRootConvId(convId);
      existing.isMain = false;
    }
  }
  /** Follows parent links to the conversation root (cycle-safe). */
  resolveRootConvId(convId) {
    let cur = convId;
    const seen = /* @__PURE__ */ new Set();
    while (this.parentByConv.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = this.parentByConv.get(cur);
    }
    return cur;
  }
  getRootConvId(agentId) {
    if (!agentId) return void 0;
    return this.agents.get(agentId)?.rootConvId ?? this.resolveRootConvId(agentId);
  }
  ensureAgent(convId, isMainHint = false, provider = "antigravity", isSubagentHint = false) {
    const existing = this.agents.get(convId);
    if (existing) {
      if (!existing.provider) existing.provider = provider;
      return existing;
    }
    const now = Date.now();
    const rootConvId = this.resolveRootConvId(convId);
    const recentPendingIdx = !isMainHint ? this.pendingInvokes.findIndex(
      (p) => p.provider === provider && p.parentConvId !== convId && now - p.createdAt <= 3e3
    ) : -1;
    let isMain = isMainHint && !isSubagentHint && rootConvId === convId;
    if (!isSubagentHint && rootConvId === convId && !this.mainConvIdByRoot.has(rootConvId) && recentPendingIdx === -1) {
      isMain = true;
    }
    if (isMain) this.mainConvIdByRoot.set(rootConvId, convId);
    let parentConvId = this.parentByConv.get(convId);
    let role = isMain ? PROVIDER_MAIN_ROLES[provider] : `Subagent #${++this.subagentCounter}`;
    let typeName = isMain ? "main" : "subagent";
    let model;
    if (recentPendingIdx !== -1) {
      const [pending] = this.pendingInvokes.splice(recentPendingIdx, 1);
      role = pending.role || role;
      typeName = pending.typeName || typeName;
      model = pending.model;
      isMain = false;
      parentConvId = pending.parentConvId;
      this.parentByConv.set(convId, parentConvId);
    }
    const finalRoot = this.resolveRootConvId(convId);
    const color = isMain ? PROVIDER_MAIN_COLORS[provider] : SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length];
    const info = {
      id: convId,
      role,
      typeName,
      provider,
      rootConvId: finalRoot,
      ...parentConvId ? { parentConvId } : {},
      ...model ? { model } : {},
      color,
      isMain,
      status: "idle",
      lastActivityAt: now,
      startedAt: now,
      inputTokens: 0,
      contextTokens: 0,
      latestCacheReadTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      filesTouched: 0
    };
    this.agents.set(convId, info);
    return info;
  }
  registerPendingInvoke(parentConvId, role, typeName, model, provider = "antigravity") {
    this.ensureAgent(parentConvId, true, provider);
    this.pendingInvokes.push({
      parentConvId,
      provider,
      role: role || "Subagent",
      typeName: typeName || "subagent",
      ...model ? { model } : {},
      createdAt: Date.now()
    });
  }
  bindFromGenericOutput(parentConvId, content) {
    if (this.pendingInvokes.length === 0) return null;
    const match = content.match(UUID_REGEX);
    if (!match) return null;
    const targetConvId = match[0];
    if (targetConvId === parentConvId) return null;
    const idx = this.pendingInvokes.findIndex((p) => p.parentConvId === parentConvId);
    if (idx === -1) return null;
    const [pending] = this.pendingInvokes.splice(idx, 1);
    this.registerParent(targetConvId, pending.parentConvId);
    const existing = this.agents.get(targetConvId);
    if (existing) {
      existing.role = pending.role || existing.role;
      existing.typeName = pending.typeName || existing.typeName;
      existing.provider = pending.provider;
      if (pending.model && !existing.model) existing.model = pending.model;
      existing.isMain = false;
      this.onChange?.();
      return existing;
    }
    this.subagentCounter += 1;
    const now = Date.now();
    const info = {
      id: targetConvId,
      role: pending.role || `Subagent #${this.subagentCounter}`,
      typeName: pending.typeName || "subagent",
      provider: pending.provider,
      rootConvId: this.resolveRootConvId(targetConvId),
      parentConvId: pending.parentConvId,
      ...pending.model ? { model: pending.model } : {},
      color: SUBAGENT_PALETTE[(this.subagentCounter - 1) % SUBAGENT_PALETTE.length],
      isMain: false,
      status: "working",
      lastActivityAt: now,
      startedAt: now,
      inputTokens: 0,
      contextTokens: 0,
      latestCacheReadTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      turns: 0,
      filesTouched: 0
    };
    this.agents.set(targetConvId, info);
    this.scheduleIdle(targetConvId);
    this.recordTimelineEvent({
      timestamp: now,
      agentId: info.id,
      agentRole: info.role,
      agentColor: info.color,
      provider: pending.provider,
      kind: "status",
      title: `Spawned ${info.role}`,
      ...info.model ? { detail: info.model } : {}
    });
    this.onChange?.();
    return info;
  }
  hasAgent(convId) {
    return this.agents.has(convId);
  }
  touchAgent(convId, model, provider = "antigravity", isSubagentHint = false) {
    const info = this.ensureAgent(convId, false, provider, isSubagentHint);
    info.status = "working";
    if (info.restored) delete info.restored;
    info.lastActivityAt = Date.now();
    if (model) {
      info.model = model;
    }
    this.scheduleIdle(convId);
    return info;
  }
  recordTurnMetrics(convId, opts) {
    const provider = opts.provider ?? this.agents.get(convId)?.provider ?? "antigravity";
    const info = this.touchAgent(convId, opts.model, provider, opts.isSubagent ?? false);
    if (typeof opts.thinking === "string") {
      const cleaned = opts.thinking.replace(/\s+/g, " ").trim();
      if (cleaned) {
        info.lastThinking = cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
      }
    }
    const dedupKey = typeof opts.stepKey === "string" && opts.stepKey.length > 0 ? `${convId}:k:${opts.stepKey}` : typeof opts.stepIndex === "number" ? `${convId}:${opts.stepIndex}` : null;
    if (dedupKey) {
      if (this.seenSteps.has(dedupKey)) {
        return info;
      }
      addBounded(this.seenSteps, dedupKey, MAX_SEEN_STEPS);
    }
    const hasTokenData = typeof opts.inputTokens === "number" || typeof opts.cacheReadTokens === "number" || typeof opts.contextTokens === "number" || typeof opts.outputTokens === "number";
    if (hasTokenData) {
      info.turns += 1;
      const turnInput = typeof opts.inputTokens === "number" && opts.inputTokens >= 0 ? opts.inputTokens : 0;
      const turnCacheRead = typeof opts.cacheReadTokens === "number" && opts.cacheReadTokens >= 0 ? opts.cacheReadTokens : 0;
      const turnContext = typeof opts.contextTokens === "number" && opts.contextTokens >= 0 ? opts.contextTokens : turnInput + turnCacheRead;
      if (typeof opts.inputTokens === "number" && opts.inputTokens >= 0) {
        info.inputTokens = turnInput;
      }
      if (typeof opts.cacheReadTokens === "number" && opts.cacheReadTokens >= 0) {
        info.latestCacheReadTokens = turnCacheRead;
        info.cacheReadTokens += turnCacheRead;
      } else {
        info.latestCacheReadTokens = 0;
      }
      if (turnContext > 0) {
        info.contextTokens = turnContext;
      }
      if (typeof opts.outputTokens === "number" && opts.outputTokens >= 0) {
        info.outputTokens += opts.outputTokens;
      }
    }
    if (info.lastThinking) {
      this.recordTimelineEvent({
        timestamp: Date.now(),
        agentId: info.id,
        agentRole: info.role,
        agentColor: info.color,
        provider: info.provider,
        kind: "thinking",
        title: info.lastThinking
      });
    }
    this.onChange?.();
    return info;
  }
  recordFileTouch(convId, relPath, verb = "Modified", action, provider, isSubagentHint = false) {
    const resolvedProvider = provider ?? this.agents.get(convId)?.provider ?? "antigravity";
    const info = this.ensureAgent(convId, false, resolvedProvider, isSubagentHint);
    let set = this.touchedFilesByAgent.get(convId);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.touchedFilesByAgent.set(convId, set);
    }
    set.add(relPath);
    info.filesTouched = set.size;
    info.activeFile = relPath;
    if (action) {
      info.activeAction = action;
    }
    this.recordTimelineEvent({
      timestamp: Date.now(),
      agentId: info.id,
      agentRole: info.role,
      agentColor: info.color,
      provider: info.provider,
      kind: "file",
      title: `${verb} ${relPath}`
    });
  }
  recordTimelineEvent(ev, explicitId) {
    const id = explicitId || `tl-${ev.agentId}-${ev.kind}-${ev.timestamp}-${++this.timelineCounter}`;
    if (this.timeline.some((t) => t.id === id)) return;
    const rootConvId = ev.rootConvId ?? this.agents.get(ev.agentId)?.rootConvId;
    const item = {
      id,
      timestamp: ev.timestamp,
      agentId: ev.agentId,
      agentRole: ev.agentRole,
      agentColor: ev.agentColor,
      ...ev.provider ? { provider: ev.provider } : {},
      ...rootConvId ? { rootConvId } : {},
      kind: ev.kind,
      title: ev.title,
      ...ev.detail ? { detail: ev.detail } : {}
    };
    this.timeline.unshift(item);
    this.trimTimelinePerRoot();
    this.onTimelinePersist?.(item);
  }
  /** Keeps at most MAX_TIMELINE_EVENTS newest events per conversation root. */
  trimTimelinePerRoot() {
    const counts = /* @__PURE__ */ new Map();
    const kept = [];
    for (const t of this.timeline) {
      const key = t.rootConvId ?? "__none__";
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      if (n <= MAX_TIMELINE_EVENTS) kept.push(t);
    }
    if (kept.length !== this.timeline.length) {
      this.timeline.length = 0;
      this.timeline.push(...kept);
    }
  }
  hydrateAgents(agents) {
    const now = Date.now();
    for (const ag of agents) {
      if (this.agents.has(ag.id)) continue;
      const restoredRoot = ag.rootConvId ?? ag.id;
      if (restoredRoot !== ag.id) this.parentByConv.set(ag.id, restoredRoot);
      if (ag.isMain && restoredRoot === ag.id) this.mainConvIdByRoot.set(restoredRoot, ag.id);
      const inputTokens = Number.isFinite(ag.inputTokens) ? Number(ag.inputTokens) : 0;
      const outputTokens = Number.isFinite(ag.outputTokens) ? Number(ag.outputTokens) : 0;
      const cacheReadTokens = Number.isFinite(ag.cacheReadTokens) ? Number(ag.cacheReadTokens) : 0;
      const latestCacheReadTokens = Number.isFinite(ag.latestCacheReadTokens) ? Number(ag.latestCacheReadTokens) : 0;
      const contextTokens = Number.isFinite(ag.contextTokens) ? Number(ag.contextTokens) : 0;
      const startedAt = Number.isFinite(ag.startedAt) ? Number(ag.startedAt) : now;
      const lastActivityAt = Number.isFinite(ag.lastActivityAt) ? Number(ag.lastActivityAt) : Number.isFinite(ag.updatedAt) ? Number(ag.updatedAt) : startedAt;
      this.agents.set(ag.id, {
        id: ag.id,
        role: ag.role || "Agent",
        typeName: ag.typeName || "agent",
        ...ag.provider ? { provider: ag.provider } : {},
        rootConvId: restoredRoot,
        restored: true,
        ...ag.parentConvId ? { parentConvId: ag.parentConvId } : {},
        ...ag.model ? { model: ag.model } : {},
        color: ag.color || "#f59e0b",
        isMain: Boolean(ag.isMain),
        status: "idle",
        startedAt,
        lastActivityAt,
        turns: Number.isFinite(ag.turns) ? Number(ag.turns) : 0,
        filesTouched: Number.isFinite(ag.filesTouched) ? Number(ag.filesTouched) : 0,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        latestCacheReadTokens,
        contextTokens,
        ...ag.lastThinking ? { lastThinking: ag.lastThinking } : {}
      });
    }
    this.onChange?.();
  }
  hydrateTimeline(events) {
    for (const ev of events) {
      if (!ev.id || this.timeline.some((t) => t.id === ev.id)) continue;
      this.timeline.push(ev);
    }
    this.timeline.sort((a, b) => b.timestamp - a.timestamp);
    this.trimTimelinePerRoot();
    this.onChange?.();
  }
  getTokenMetrics() {
    return computeTokenMetrics(this.agents.values());
  }
  getTimeline() {
    return this.timeline.map((t) => ({ ...t }));
  }
  scheduleIdle(convId) {
    const prev = this.idleTimers.get(convId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.idleTimers.delete(convId);
      const entry = this.agents.get(convId);
      if (entry && entry.status !== "idle") {
        entry.status = "idle";
        this.onChange?.();
      }
    }, this.idleTimeoutMs);
    this.idleTimers.set(convId, timer);
  }
  getAgents() {
    return Array.from(this.agents.values()).map((a) => ({ ...a })).sort((a, b) => {
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
      return b.lastActivityAt - a.lastActivityAt;
    });
  }
  reset() {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    this.agents.clear();
    this.pendingInvokes.length = 0;
    this.seenSteps.clear();
    this.touchedFilesByAgent.clear();
    this.timeline.length = 0;
    this.mainConvIdByRoot.clear();
    this.parentByConv.clear();
    this.subagentCounter = 0;
    this.timelineCounter = 0;
  }
  dispose() {
    this.reset();
  }
};

// src/worker/index.ts
function formatLocalDay(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function getProjectKey(workspaceRoot, workspaceName) {
  return workspaceRoot ? normalizeWindowsPath(workspaceRoot) : workspaceName || "default";
}
var SETTINGS_STORAGE_KEY = "agent-live-explorer.settings";
var cleanupFn = null;
async function activate(orca) {
  let workspaceId = null;
  let workspaceRoot = null;
  let workspaceName = null;
  let branch = null;
  let tree = [];
  let treeMeta = { truncated: false, scannedCount: 0 };
  let treeScanSeq = 0;
  let gitChanges = {};
  let settings = { ...DEFAULT_PLUGIN_SETTINGS };
  let treeRefreshTimer = null;
  let gitRefreshTimer = null;
  let gitRefreshInFlight = false;
  let gitRefreshQueued = false;
  try {
    const saved = await orca.storage.get(SETTINGS_STORAGE_KEY);
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      const obj = saved;
      if (Array.isArray(obj.guardedPaths)) {
        settings.guardedPaths = obj.guardedPaths.filter(
          (x) => typeof x === "string"
        );
      }
      if (typeof obj.autoExpandActiveFolders === "boolean") {
        settings.autoExpandActiveFolders = obj.autoExpandActiveFolders;
      }
      if (typeof obj.notificationsEnabled === "boolean") {
        settings.notificationsEnabled = obj.notificationsEnabled;
      }
      if (typeof obj.soundEnabled === "boolean") {
        settings.soundEnabled = obj.soundEnabled;
      }
      if (typeof obj.longRunThresholdSec === "number" && Number.isFinite(obj.longRunThresholdSec)) {
        settings.longRunThresholdSec = obj.longRunThresholdSec;
      }
      if (obj.contextWarnMode === "auto" || obj.contextWarnMode === "manual") {
        settings.contextWarnMode = obj.contextWarnMode;
        if (typeof obj.contextWarnTokens === "number" && Number.isFinite(obj.contextWarnTokens)) {
          settings.contextWarnTokens = obj.contextWarnTokens;
        }
      } else if (typeof obj.contextWarnTokens === "number" && Number.isFinite(obj.contextWarnTokens)) {
        if (obj.contextWarnTokens === LEGACY_DEFAULT_CONTEXT_WARN_TOKENS) {
          settings.contextWarnMode = "auto";
          settings.contextWarnTokens = DEFAULT_PLUGIN_SETTINGS.contextWarnTokens;
        } else {
          settings.contextWarnMode = "manual";
          settings.contextWarnTokens = obj.contextWarnTokens;
        }
      }
      if ("customContextMaxTokens" in obj) {
        settings.customContextMaxTokens = sanitizeCustomContextMax(obj.customContextMaxTokens);
      }
      if (obj.enabledProviders && typeof obj.enabledProviders === "object" && !Array.isArray(obj.enabledProviders)) {
        const ep = obj.enabledProviders;
        settings.enabledProviders = {
          antigravity: typeof ep.antigravity === "boolean" ? ep.antigravity : true,
          claudeCode: typeof ep.claudeCode === "boolean" ? ep.claudeCode : true,
          codex: typeof ep.codex === "boolean" ? ep.codex : true
        };
      }
      if (typeof obj.customCodexPath === "string" && obj.customCodexPath.trim()) {
        settings.customCodexPath = obj.customCodexPath.trim();
      }
      if (typeof obj.dataDir === "string" && obj.dataDir.trim()) {
        settings.dataDir = obj.dataDir;
      }
      if (typeof obj.dailyBudgetUsd === "number" && Number.isFinite(obj.dailyBudgetUsd)) {
        settings.dailyBudgetUsd = obj.dailyBudgetUsd;
      }
      if (typeof obj.monthlyBudgetUsd === "number" && Number.isFinite(obj.monthlyBudgetUsd)) {
        settings.monthlyBudgetUsd = obj.monthlyBudgetUsd;
      }
      if (obj.customModelRates && typeof obj.customModelRates === "object" && !Array.isArray(obj.customModelRates)) {
        settings.customModelRates = obj.customModelRates;
      }
    }
  } catch {
  }
  const pluginRoot = path13.resolve(path13.dirname(fileURLToPath(import.meta.url)), "..");
  const coreClient = new CoreClient(pluginRoot);
  const coreReady = await coreClient.start();
  orca.log(`[agent-live-explorer] ale-core ${coreReady ? "active" : "unavailable, using JS fallback"}`);
  let activeDataDir = resolveInitialDataDir(settings.dataDir);
  if (coreReady) {
    try {
      await coreClient.request("db_init", { dataDir: activeDataDir });
    } catch (err) {
      orca.log(`[agent-live-explorer] db_init failed: ${String(err)}`);
    }
  }
  const diffEngine = new DiffEngine();
  if (coreReady) {
    diffEngine.setCoreClient(coreClient);
  }
  const statusBarUpdater = new StatusBarUpdater(orca);
  const smartNotifier = new SmartNotifier(orca);
  statusBarUpdater.updateSettings(settings);
  smartNotifier.updateSettings(settings);
  let ipcBridge = null;
  const subagentRegistry = new SubagentRegistry(
    8e3,
    () => {
      ipcBridge?.scheduleDelta(false);
      syncStatusBar();
      const metrics = subagentRegistry.getTokenMetrics();
      void smartNotifier.checkContextThreshold(metrics.contextTokens, metrics.activeModel);
      if (coreClient.isReady()) {
        const proj = getProjectKey(workspaceRoot, workspaceName);
        for (const ag of subagentRegistry.getAgents()) {
          void coreClient.request("upsert_agent", {
            id: ag.id,
            project: proj,
            sessionId: ag.rootConvId ?? ag.id,
            role: ag.role,
            typeName: ag.typeName,
            provider: ag.provider ?? "",
            model: ag.model ?? "",
            color: ag.color,
            isMain: ag.isMain,
            status: ag.status,
            startedAt: ag.startedAt,
            updatedAt: ag.lastActivityAt,
            turns: ag.turns,
            filesTouched: ag.filesTouched,
            inputTokens: ag.inputTokens,
            outputTokens: ag.outputTokens,
            cacheReadTokens: ag.cacheReadTokens,
            lastThinking: ag.lastThinking ?? ""
          }).catch(() => {
          });
        }
      }
    },
    (ev) => {
      if (!coreClient.isReady()) return;
      const proj = getProjectKey(workspaceRoot, workspaceName);
      const dayStr = formatLocalDay(ev.timestamp);
      void coreClient.request("record_log", {
        sessionId: ev.rootConvId ?? ev.agentId,
        project: proj,
        kind: ev.kind,
        day: dayStr,
        ts: ev.timestamp,
        payload: ev.title,
        agentId: ev.agentId,
        agentRole: ev.agentRole,
        agentColor: ev.agentColor,
        title: ev.title,
        detail: ev.detail ?? ""
      }).catch(() => {
      });
    }
  );
  const commandStore = new CommandStore(
    3e4,
    () => {
      ipcBridge?.scheduleDelta(false);
    },
    (cmd) => {
      if (!coreClient.isReady()) return;
      const proj = getProjectKey(workspaceRoot, workspaceName);
      void coreClient.request("upsert_command", {
        id: cmd.id,
        sessionId: cmd.rootConvId ?? cmd.agentId,
        agentId: cmd.agentId,
        project: proj,
        commandLine: cmd.commandLine,
        toolSummary: cmd.toolSummary,
        status: cmd.status,
        exitCode: cmd.exitCode,
        outputPreview: cmd.outputPreview,
        startedAt: cmd.startedAt,
        finishedAt: cmd.finishedAt
      }).catch(() => {
      });
    }
  );
  const stateMachine = new FileStateMachine({
    settings,
    onChange: () => {
      ipcBridge?.scheduleDelta(false);
      syncStatusBar();
    }
  });
  function syncStatusBar() {
    statusBarUpdater.schedule(
      subagentRegistry.getAgents(),
      subagentRegistry.getTokenMetrics(),
      stateMachine.getLastModifiedFile()
    );
  }
  const fetchGitChanges = async (root) => {
    if (!root) return {};
    if (coreClient.isReady()) {
      try {
        const res = await coreClient.request(
          "git_status",
          { root }
        );
        if (res?.changes) return res.changes;
      } catch {
      }
    }
    return readGitChanges(root);
  };
  const runGitRefresh = async () => {
    if (gitRefreshInFlight) {
      gitRefreshQueued = true;
      return;
    }
    gitRefreshInFlight = true;
    try {
      gitChanges = await fetchGitChanges(workspaceRoot);
      ipcBridge?.scheduleDelta(false);
    } finally {
      gitRefreshInFlight = false;
      if (gitRefreshQueued) {
        gitRefreshQueued = false;
        void runGitRefresh();
      }
    }
  };
  const scheduleGitRefresh = () => {
    if (gitRefreshInFlight) {
      gitRefreshQueued = true;
      return;
    }
    if (gitRefreshTimer) return;
    gitRefreshTimer = setTimeout(() => {
      gitRefreshTimer = null;
      void runGitRefresh();
    }, 400);
  };
  const recentHookEvents = /* @__PURE__ */ new Map();
  const handleEvent = (ev) => {
    if (!ev.rootConvId) {
      const resolvedRoot = subagentRegistry.getRootConvId(ev.agentId);
      if (resolvedRoot) ev.rootConvId = resolvedRoot;
    }
    const now = Date.now();
    if (ev.kind === "fs_change") {
      const startKey = `${ev.relPath}|${ev.action}|tool_start`;
      const endKey = `${ev.relPath}|${ev.action}|tool_end`;
      const prevStart = recentHookEvents.get(startKey);
      const prevEnd = recentHookEvents.get(endKey);
      if (prevStart && now - prevStart.at < 400 || prevEnd && now - prevEnd.at < 400) {
        return;
      }
    } else {
      const dedupKey = `${ev.relPath}|${ev.action}|${ev.kind}`;
      const prev = recentHookEvents.get(dedupKey);
      if (prev && prev.source !== ev.source && now - prev.at < 400) {
        return;
      }
      recentHookEvents.set(dedupKey, { source: ev.source, at: now });
      if (recentHookEvents.size > 160) {
        recentHookEvents.clear();
      }
    }
    if (workspaceRoot && (ev.kind === "tool_start" || ev.action === "reading")) {
      void diffEngine.captureBaseline(workspaceRoot, ev.relPath);
    }
    if (ev.action !== "reading" && isGuardedPath(ev.relPath, settings.guardedPaths)) {
      void smartNotifier.notifyGuardedPath(ev.relPath, ev.agentRole);
    }
    stateMachine.applyEvent(ev);
    if (treeMeta.truncated && ev.relPath) {
      tree = injectPathsIntoTree(tree, [ev.relPath]);
      ipcBridge?.scheduleDelta(true);
    }
    if (ev.action !== "reading") {
      scheduleGitRefresh();
    }
    if (coreClient.isReady() && ev.kind !== "tool_start") {
      const nowMs = ev.timestamp || Date.now();
      const dayStr = formatLocalDay(nowMs);
      const proj = getProjectKey(workspaceRoot, workspaceName);
      void coreClient.request("record_log", {
        sessionId: ev.rootConvId ?? (ev.agentId || "main"),
        project: proj,
        kind: `${ev.source}:${ev.toolName}`,
        day: dayStr,
        ts: nowMs,
        payload: `${ev.action} ${ev.relPath}`
      }).catch(() => {
      });
    }
  };
  const collectPinnedTreePaths = () => {
    const extra = /* @__PURE__ */ new Set();
    for (const relPath of Object.keys(stateMachine.getStatuses())) {
      extra.add(relPath);
    }
    for (const relPath of Object.keys(gitChanges)) {
      extra.add(relPath);
    }
    return Array.from(extra);
  };
  const rebuildTree = async (targetRoot) => {
    const seq = ++treeScanSeq;
    let scanned = null;
    if (targetRoot && coreClient.isReady()) {
      try {
        const res = await coreClient.request("read_dir", {
          root: targetRoot,
          rel: ""
        });
        if (Array.isArray(res?.nodes)) {
          scanned = {
            nodes: res.nodes,
            meta: { truncated: false, scannedCount: res.nodes.length }
          };
        }
      } catch {
      }
    }
    if (!scanned) {
      scanned = await buildWorkspaceTreeDetailed(targetRoot);
    }
    if (seq !== treeScanSeq || targetRoot !== workspaceRoot) {
      return { tree, treeMeta };
    }
    const mergedNodes = injectPathsIntoTree(scanned.nodes, collectPinnedTreePaths());
    tree = mergedNodes;
    treeMeta = scanned.meta;
    return { tree, treeMeta };
  };
  const scheduleTreeRefresh = () => {
    if (treeRefreshTimer) return;
    treeRefreshTimer = setTimeout(async () => {
      treeRefreshTimer = null;
      await rebuildTree(workspaceRoot);
      ipcBridge?.scheduleDelta(true);
      scheduleGitRefresh();
    }, 150);
  };
  const fsAdapter = new FsFallbackAdapter(
    null,
    handleEvent,
    () => {
      scheduleTreeRefresh();
    },
    () => {
      scheduleGitRefresh();
    }
  );
  const isProviderEnabled = (provider) => {
    if (provider === "antigravity") return settings.enabledProviders.antigravity;
    if (provider === "claude-code") return settings.enabledProviders.claudeCode;
    if (provider === "codex") return settings.enabledProviders.codex;
    return true;
  };
  const hookAdapter = new OrcaHookAdapter(
    orca,
    () => workspaceRoot,
    handleEvent,
    isProviderEnabled
  );
  const tailer = new TranscriptTailer({
    isEnabled: () => settings.enabledProviders.antigravity,
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onError: (err) => {
      orca.log(`[agent-live-explorer] Antigravity tailer error: ${String(err)}`);
    }
  });
  const claudeTailer = new ClaudeCodeTailer({
    isEnabled: () => settings.enabledProviders.claudeCode,
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onUsageTurn: (turn) => {
      if (!coreClient.isReady()) return;
      const proj = getProjectKey(workspaceRoot, workspaceName);
      void coreClient.request("record_usage", {
        sessionId: turn.sessionId,
        requestId: turn.requestId,
        messageId: turn.messageId,
        project: proj,
        model: turn.model,
        day: formatLocalDay(turn.ts),
        ts: turn.ts,
        tokensIn: turn.tokensIn,
        tokensOut: turn.tokensOut,
        cacheWrite5m: turn.cacheWrite5m,
        cacheWrite1h: turn.cacheWrite1h,
        cacheRead: turn.cacheRead,
        customRates: settings.customModelRates ?? {}
      }).catch(() => {
      });
    },
    onError: (err) => {
      orca.log(`[agent-live-explorer] Claude Code tailer error: ${String(err)}`);
    }
  });
  const codexTailer = new CodexTailer({
    isEnabled: () => settings.enabledProviders.codex,
    getCustomCodexPath: () => settings.customCodexPath,
    getWorkspaceRoot: () => workspaceRoot,
    subagentRegistry,
    commandStore,
    onEvent: handleEvent,
    onError: (err) => {
      orca.log(`[agent-live-explorer] Codex tailer error: ${String(err)}`);
    }
  });
  ipcBridge = new IpcBridge({
    orca,
    stateMachine,
    diffEngine,
    getWorkspaceInfo: () => ({ workspaceRoot, workspaceName, branch, tree, treeMeta }),
    refreshTree: async () => {
      const res = await rebuildTree(workspaceRoot);
      ipcBridge?.scheduleDelta(true);
      return res;
    },
    expandDir: async (relPath) => {
      if (!workspaceRoot) return { relPath, children: [], error: "No active workspace" };
      try {
        if (coreClient.isReady()) {
          try {
            const res = await coreClient.request("read_dir", {
              root: workspaceRoot,
              rel: relPath
            });
            if (Array.isArray(res?.nodes)) {
              return { relPath, children: res.nodes };
            }
          } catch {
          }
        }
        return { relPath, children: await readDirectoryChildren(workspaceRoot, relPath) };
      } catch (err) {
        return {
          relPath,
          children: [],
          error: err instanceof Error ? err.message : String(err)
        };
      }
    },
    getSettings: () => settings,
    saveSettings: async (partial) => {
      const prevProviders = settings.enabledProviders;
      const prevCodexPath = settings.customCodexPath;
      const next = {
        ...settings,
        ...partial,
        enabledProviders: {
          ...settings.enabledProviders,
          ...partial.enabledProviders ?? {}
        }
      };
      if ("customCodexPath" in partial) {
        const trimmed = typeof partial.customCodexPath === "string" ? partial.customCodexPath.trim() : "";
        next.customCodexPath = trimmed || void 0;
      }
      if ("customContextMaxTokens" in partial) {
        next.customContextMaxTokens = sanitizeCustomContextMax(partial.customContextMaxTokens);
      }
      settings = next;
      statusBarUpdater.updateSettings(settings);
      smartNotifier.updateSettings(settings);
      syncStatusBar();
      const metrics = subagentRegistry.getTokenMetrics();
      void smartNotifier.checkContextThreshold(metrics.contextTokens, metrics.activeModel);
      if (prevCodexPath !== next.customCodexPath) {
        await codexTailer.clearAndRehydrate(workspaceRoot);
      } else if (workspaceRoot) {
        if (!prevProviders.antigravity && next.enabledProviders.antigravity) {
          void tailer.hydrateForWorkspace(workspaceRoot);
        }
        if (!prevProviders.claudeCode && next.enabledProviders.claudeCode) {
          void claudeTailer.hydrateForWorkspace(workspaceRoot);
        }
        if (!prevProviders.codex && next.enabledProviders.codex) {
          void codexTailer.hydrateForWorkspace(workspaceRoot);
        }
      }
      try {
        await orca.storage.set(SETTINGS_STORAGE_KEY, settings);
      } catch {
      }
      return settings;
    },
    getAgents: () => subagentRegistry.getAgents(),
    getCommands: () => commandStore.getCommands(),
    getGitChanges: () => gitChanges,
    getTokenMetrics: () => subagentRegistry.getTokenMetrics(),
    getTimeline: () => subagentRegistry.getTimeline(),
    getCodexDiagnostics: () => codexTailer.getDiagnostics(),
    clearCompletedCommands: () => commandStore.clearCompleted(),
    openInEditor: (relPath) => openFileInOrca(orca, workspaceId, workspaceRoot, relPath),
    revertFile: async (relPath) => {
      const res = await revertWorkspaceFile(workspaceRoot, relPath);
      if (res.reverted && workspaceRoot) {
        await diffEngine.captureBaseline(workspaceRoot, relPath);
        scheduleGitRefresh();
      }
      return res;
    },
    getUsageSummary: async () => {
      if (!coreClient.isReady()) return null;
      try {
        return await coreClient.request("query_summary", {
          today: formatLocalDay(Date.now())
        });
      } catch {
        return null;
      }
    },
    queryActivityLogs: async (input) => {
      if (!coreClient.isReady()) return { rows: [], nextCursor: null };
      try {
        return await coreClient.request("query_logs", {
          // Default to the current workspace so history search never crosses projects
          project: input.project || getProjectKey(workspaceRoot, workspaceName),
          sessionId: input.sessionId ?? "",
          query: input.query ?? "",
          cursorTs: input.cursorTs,
          cursorId: input.cursorId,
          limit: input.limit ?? 50
        });
      } catch {
        return { rows: [], nextCursor: null };
      }
    },
    switchDataDir: async ({ dataDir, migrate }) => {
      const target = dataDir.trim();
      if (!target) return { ok: false, dataDir: activeDataDir, error: "Empty data directory" };
      const warning = detectSyncFolderWarning(target);
      if (coreClient.isReady()) {
        try {
          await coreClient.request("switch_data_dir", { dataDir: target, migrate });
        } catch (err) {
          return {
            ok: false,
            dataDir: activeDataDir,
            warning,
            error: err instanceof Error ? err.message : String(err)
          };
        }
      }
      activeDataDir = target;
      settings = { ...settings, dataDir: target };
      writeDataDirPointer(target);
      try {
        await orca.storage.set(SETTINGS_STORAGE_KEY, settings);
      } catch {
      }
      return { ok: true, dataDir: target, warning };
    }
  });
  ipcBridge.registerHandlers();
  hookAdapter.start();
  await Promise.all([tailer.start(), claudeTailer.start(), codexTailer.start()]);
  const resolveActiveWorkspace = async (targetWorkspaceId) => {
    try {
      const listRes = await orca.host.call("workspace.list");
      const workspaces = listRes.workspaces ?? [];
      let match = targetWorkspaceId ? workspaces.find((w) => w.id === targetWorkspaceId) : void 0;
      if (!match) {
        const ctx = await orca.host.call("workspace.readContext");
        if (ctx?.workspaceId) {
          match = workspaces.find((w) => w.id === ctx.workspaceId);
        }
      }
      if (!match) {
        match = workspaces.find((w) => !w.hostId || w.hostId === "local") ?? workspaces[0];
      }
      const nextId = match?.id ?? null;
      const nextRoot = match?.path ? normalizeWindowsPath(match.path) : null;
      const nextName = match?.name ?? null;
      const nextBranch = match?.branch ?? null;
      workspaceId = nextId;
      if (nextRoot !== workspaceRoot) {
        workspaceRoot = nextRoot;
        workspaceName = nextName;
        branch = nextBranch;
        stateMachine.reset();
        subagentRegistry.reset();
        commandStore.reset();
        smartNotifier.resetWorkspace();
        diffEngine.clearRevealed();
        gitChanges = await fetchGitChanges(workspaceRoot);
        await rebuildTree(workspaceRoot);
        if (coreClient.isReady() && workspaceRoot) {
          const proj = getProjectKey(workspaceRoot, workspaceName);
          try {
            const latest = await coreClient.request(
              "query_latest_session",
              { project: proj }
            );
            const sessionId = latest?.sessionId;
            if (sessionId) {
              const [agRes, cmdRes, logRes] = await Promise.all([
                coreClient.request("query_agents", {
                  project: proj,
                  sessionId,
                  limit: 30
                }),
                coreClient.request("query_commands", {
                  project: proj,
                  sessionId,
                  limit: 25
                }),
                coreClient.request("query_logs", {
                  project: proj,
                  sessionId,
                  limit: 50
                })
              ]);
              const agentRows = Array.isArray(agRes?.rows) ? agRes.rows : [];
              const agentById = new Map(agentRows.map((a) => [a.id, a]));
              if (agentRows.length > 0) {
                subagentRegistry.hydrateAgents(
                  agentRows.map((a) => ({ ...a, rootConvId: sessionId }))
                );
              }
              if (Array.isArray(cmdRes?.rows)) {
                commandStore.hydrateCommands(
                  cmdRes.rows.map((c) => {
                    const owner = agentById.get(c.agentId);
                    return {
                      id: c.id,
                      rootConvId: sessionId,
                      agentId: c.agentId,
                      agentRole: owner?.role ?? "Agent",
                      ...owner?.model ? { agentModel: owner.model } : {},
                      agentColor: owner?.color ?? "#f59e0b",
                      commandLine: c.commandLine,
                      toolSummary: c.toolSummary,
                      status: c.status,
                      exitCode: c.exitCode,
                      outputPreview: c.outputPreview,
                      startedAt: c.startedAt,
                      finishedAt: c.finishedAt
                    };
                  })
                );
              }
              if (Array.isArray(logRes?.rows)) {
                const tl = logRes.rows.filter(
                  (r) => r.kind === "file" || r.kind === "tool" || r.kind === "thinking" || r.kind === "status"
                ).map((r) => ({
                  id: `db-${r.id}`,
                  timestamp: r.ts,
                  agentId: r.agentId || "main",
                  agentRole: r.agentRole || "Agent",
                  agentColor: r.agentColor || "#f59e0b",
                  rootConvId: sessionId,
                  kind: r.kind,
                  title: r.title || r.payload,
                  ...r.detail ? { detail: r.detail } : {}
                }));
                subagentRegistry.hydrateTimeline(tl);
              }
            }
          } catch {
          }
        }
        await Promise.all([
          tailer.hydrateForWorkspace(workspaceRoot),
          claudeTailer.hydrateForWorkspace(workspaceRoot),
          codexTailer.hydrateForWorkspace(workspaceRoot)
        ]);
        if (treeMeta.truncated) {
          tree = injectPathsIntoTree(tree, collectPinnedTreePaths());
        }
        if (coreClient.isReady() && workspaceRoot) {
          void coreClient.request("watch", { root: workspaceRoot }).catch(() => {
            fsAdapter.setWorkspaceRoot(workspaceRoot);
          });
        } else {
          fsAdapter.setWorkspaceRoot(workspaceRoot);
        }
        syncStatusBar();
        ipcBridge?.notifyWorkspaceSwitched();
      } else {
        workspaceName = nextName;
        branch = nextBranch;
      }
    } catch (err) {
      orca.log(`[agent-live-explorer] Workspace resolve failed: ${String(err)}`);
    }
  };
  await resolveActiveWorkspace();
  syncStatusBar();
  const wsSub = orca.events.on("workspace.changed", (payload) => {
    void resolveActiveWorkspace(payload.context?.workspaceId);
  });
  const agentStatusSub = orca.events.on("agent.status.changed", (payload) => {
    void smartNotifier.onAgentStatusChanged(payload.state, payload.title);
  });
  const unsubCoreEvents = coreClient.onEvent((event, data) => {
    if (event === "rescan") {
      scheduleTreeRefresh();
      scheduleGitRefresh();
      return;
    }
    if (event === "fs" && data && typeof data === "object") {
      const d = data;
      if (!d.relPath || !workspaceRoot) return;
      scheduleTreeRefresh();
      handleEvent({
        kind: "fs_change",
        toolName: "ale_core_watch",
        filePath: path13.join(workspaceRoot, d.relPath),
        relPath: d.relPath,
        action: d.kind === "unlink" ? "deleting" : "recently_modified",
        timestamp: Date.now(),
        source: "fs-watch"
      });
    }
  });
  cleanupFn = () => {
    unsubCoreEvents();
    coreClient.stop();
    wsSub.dispose();
    agentStatusSub.dispose();
    statusBarUpdater.dispose();
    hookAdapter.dispose();
    tailer.stop();
    claudeTailer.stop();
    codexTailer.stop();
    fsAdapter.stop();
    if (treeRefreshTimer) clearTimeout(treeRefreshTimer);
    if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
    stateMachine.dispose();
    subagentRegistry.dispose();
    commandStore.dispose();
    ipcBridge?.dispose();
  };
  orca.log("[agent-live-explorer] Worker ready.");
}
function deactivate() {
  cleanupFn?.();
  cleanupFn = null;
}
export {
  deactivate,
  activate as default
};
/*! Bundled license information:

chokidar/esm/index.js:
  (*! chokidar - MIT License (c) 2012 Paul Miller (paulmillr.com) *)
*/

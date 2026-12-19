import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);

// src/worker/index.ts
import fs3 from "node:fs/promises";
import os2 from "node:os";
import { spawn as spawn3 } from "node:child_process";
import path3 from "node:path";
import { fileURLToPath } from "node:url";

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
  customModelRates: {},
  subscriptionProviders: ["antigravity", "codex"],
  checkForUpdates: true
};

// src/shared/update-check.ts
var NPM_LATEST_URL = "https://registry.npmjs.org/agent-live-explorer/latest";
var UPDATE_INSTALL_CMD = "npx agent-live-explorer@latest";
function parseSemverTuple(raw) {
  const cleaned = String(raw || "").trim().replace(/^v/i, "").split("-")[0].split("+")[0];
  const parts = cleaned.split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => /^\d+$/.test(p) ? Number(p) : NaN);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return [nums[0], nums[1], nums[2]];
}
function isNewerSemver(latest, current) {
  const a = parseSemverTuple(latest);
  const b = parseSemverTuple(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}
async function fetchLatestVersion(registryUrl = NPM_LATEST_URL, timeoutMs = 5e3) {
  try {
    const res = await fetch(registryUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.version === "string" && data.version.trim() ? data.version.trim() : null;
  } catch {
    return null;
  }
}

// src/worker/core-client.ts
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
function resolveCoreBinaryPath(pluginRoot) {
  const override = process.env.ALE_CORE_PATH;
  if (override && override.trim().length > 0) return override;
  const binName = process.platform === "win32" ? "ale-core.exe" : "ale-core";
  const distBin = path.join(pluginRoot, "dist", "bin", binName);
  if (fs.existsSync(distBin)) return distBin;
  return path.join(pluginRoot, "bin", binName);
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
  startPromise = null;
  readySince = 0;
  onRestart;
  setOnRestart(cb) {
    this.onRestart = cb;
  }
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
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }
  async doStart() {
    this.stopping = false;
    const binPath = resolveCoreBinaryPath(this.pluginRoot);
    if (!fs.existsSync(binPath)) {
      this.ready = false;
      return false;
    }
    const ok = await this.spawnAndHandshake(binPath);
    this.ready = ok;
    if (ok) this.readySince = Date.now();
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
      const swallow = () => {
        this.ready = false;
      };
      child.stdin.on("error", swallow);
      child.stdout.on("error", swallow);
      child.stderr?.on("error", swallow);
      child.on("exit", () => {
        const wasReady = this.ready;
        this.ready = false;
        this.rejectAllPending(new Error("ale-core exited"));
        this.cleanupChild();
        if (wasReady && this.readySince > 0 && Date.now() - this.readySince > 6e4) {
          this.crashCount = 0;
        }
        if (!this.stopping && wasReady && this.crashCount < 3 && !this.startPromise) {
          this.crashCount += 1;
          this.startPromise = this.spawnAndHandshake(binPath).then((restarted) => {
            this.ready = restarted;
            if (restarted) {
              this.readySince = Date.now();
              void this.onRestart?.();
            }
            return restarted;
          }).finally(() => {
            this.startPromise = null;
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ale-core timeout for ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve,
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
      const old = this.child;
      old.removeAllListeners();
      old.on("error", () => {
      });
      old.stdin?.on("error", () => {
      });
      try {
        if (!old.killed && old.exitCode === null) old.kill();
      } catch {
      }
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

// src/worker/self-updater.ts
import { execFileSync, spawn as spawn2 } from "node:child_process";
import crypto from "node:crypto";
import fs2 from "node:fs/promises";
import os from "node:os";
import path2 from "node:path";
var DEFAULT_GATE_URL = "https://ale-release-gate.lelong-06062002.workers.dev";
var PLATFORM_MAP = {
  "win32:x64": "windows-x64",
  "darwin:arm64": "macos-arm64",
  "darwin:x64": "macos-x64",
  "linux:x64": "linux-x64"
};
function getAccessKeyFilePath(homeDir = os.homedir()) {
  return path2.join(homeDir, ".orca", "plugin-data", "agent-live-explorer", "access-key.json");
}
function getUpdateLogPath(homeDir = os.homedir()) {
  return path2.join(homeDir, ".orca", "plugin-data", "agent-live-explorer", "last-update.log");
}
function maskAccessKey(key) {
  const clean = key.trim();
  if (!clean) return "";
  if (clean.length <= 4) return "****";
  const tail = clean.slice(-4);
  const dash = clean.indexOf("-");
  if (dash > 0 && dash < clean.length - 4) {
    return `${clean.slice(0, dash)}-****-${tail}`;
  }
  return `****${tail}`;
}
async function loadSavedAccessKey(filePath = getAccessKeyFilePath()) {
  try {
    const raw = await fs2.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const key = typeof parsed?.key === "string" ? parsed.key.trim() : "";
    return key || null;
  } catch {
    return null;
  }
}
async function getAccessKeyStatus(filePath = getAccessKeyFilePath()) {
  const key = await loadSavedAccessKey(filePath);
  return {
    hasKey: Boolean(key),
    maskedKey: key ? maskAccessKey(key) : null
  };
}
async function saveAccessKey(key, filePath = getAccessKeyFilePath()) {
  const clean = key.trim();
  if (!clean) {
    throw new Error("Access key cannot be empty.");
  }
  await fs2.mkdir(path2.dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify({ key: clean, savedAt: Date.now() }, null, 2)}
`;
  await fs2.writeFile(filePath, payload, { encoding: "utf8", mode: 384 });
  if (process.platform !== "win32") {
    await fs2.chmod(filePath, 384).catch(() => {
    });
  }
}
async function clearSavedAccessKey(filePath = getAccessKeyFilePath()) {
  try {
    await fs2.rm(filePath, { force: true });
  } catch {
  }
}
function resolvePlatformAsset(platform, arch, version) {
  const platKey = `${platform}:${arch}`;
  const suffix = PLATFORM_MAP[platKey];
  if (!suffix) {
    throw new Error(
      `Unsupported platform/architecture "${platKey}". Supported: ${Object.keys(PLATFORM_MAP).join(", ")}.`
    );
  }
  const cleanVer = String(version).replace(/^v/i, "").trim();
  if (!cleanVer || !/^[0-9A-Za-z._-]+$/.test(cleanVer)) {
    throw new Error("Invalid target version string.");
  }
  const bundleName = `agent-live-explorer-v${cleanVer}-${suffix}`;
  return {
    suffix,
    version: cleanVer,
    bundleName,
    assetName: `${bundleName}.zip`
  };
}
function parseSha256Sums(text, fileName) {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const [, hash, name] = match;
    if (name.trim() === fileName || path2.basename(name.trim()) === fileName) {
      return hash.toLowerCase();
    }
  }
  return null;
}
function verifySha256(buffer, expectedHex) {
  const actual = crypto.createHash("sha256").update(buffer).digest("hex").toLowerCase();
  const expected = expectedHex.toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch: expected ${expected}, got ${actual}`);
  }
  return actual;
}
var AccessDeniedError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "AccessDeniedError";
  }
};
async function downloadBuffer(url, accessKey) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "agent-live-explorer-updater",
      Authorization: `Bearer ${accessKey}`
    },
    redirect: "follow"
  });
  if (res.status === 401 || res.status === 403) {
    throw new AccessDeniedError("Access key is invalid, expired, or revoked.");
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}
function cleanWindowsPsEnv() {
  const env = { ...process.env };
  delete env.PSModulePath;
  return env;
}
function extractZipArchive(zipPath, extractDir) {
  if (process.platform === "win32") {
    try {
      execFileSync("tar.exe", ["-xf", zipPath, "-C", extractDir], { stdio: "ignore" });
      return;
    } catch {
    }
    const zipEsc = zipPath.replace(/'/g, "''");
    const dirEsc = extractDir.replace(/'/g, "''");
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipEsc}', '${dirEsc}')`
      ],
      { stdio: "ignore", env: cleanWindowsPsEnv() }
    );
    return;
  }
  execFileSync("unzip", ["-q", zipPath, "-d", extractDir], { stdio: "ignore" });
}
async function resolveExtractedRoot(extractDir, bundleName) {
  const nested = path2.join(extractDir, bundleName);
  try {
    await fs2.access(path2.join(nested, "orca-plugin.json"));
    return nested;
  } catch {
    return extractDir;
  }
}
function psSingleQuote(value) {
  return value.replace(/'/g, "''");
}
function shSingleQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
async function spawnDetachedInstaller(bundleRoot, tmpDir, logFilePath) {
  await fs2.mkdir(path2.dirname(logFilePath), { recursive: true });
  if (process.platform === "win32") {
    const runnerPath2 = path2.join(tmpDir, "run-update.ps1");
    const installScript2 = path2.join(bundleRoot, "scripts", "install.ps1");
    const scriptBody2 = [
      "Start-Sleep -Milliseconds 600",
      "try {",
      `  "Y" | & '${psSingleQuote(installScript2)}' --no-pause *> '${psSingleQuote(logFilePath)}'`,
      "} finally {",
      `  Remove-Item -LiteralPath '${psSingleQuote(tmpDir)}' -Recurse -Force -ErrorAction SilentlyContinue`,
      "}",
      ""
    ].join("\r\n");
    await fs2.writeFile(runnerPath2, scriptBody2, "utf8");
    const child2 = spawn2(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", runnerPath2],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: cleanWindowsPsEnv()
      }
    );
    child2.unref();
    return;
  }
  const runnerPath = path2.join(tmpDir, "run-update.sh");
  const installScript = path2.join(bundleRoot, "install.sh");
  await fs2.chmod(installScript, 493);
  const scriptBody = [
    "#!/bin/sh",
    "sleep 1",
    `cleanup() { rm -rf ${shSingleQuote(tmpDir)}; }`,
    "trap cleanup EXIT",
    `sh ${shSingleQuote(installScript)} > ${shSingleQuote(logFilePath)} 2>&1`,
    ""
  ].join("\n");
  await fs2.writeFile(runnerPath, scriptBody, { encoding: "utf8", mode: 493 });
  const child = spawn2("sh", [runnerPath], {
    detached: true,
    stdio: "ignore"
  });
  child.unref();
}
async function runSelfUpdate(opts) {
  const keyFilePath = opts.keyFilePath ?? getAccessKeyFilePath();
  const logFilePath = opts.logFilePath ?? getUpdateLogPath();
  const gateBase = (opts.gateUrl ?? DEFAULT_GATE_URL).trim().replace(/\/+$/, "");
  const resolvedKey = (opts.key?.trim() || await loadSavedAccessKey(keyFilePath) || "").trim();
  if (!resolvedKey) {
    return {
      ok: false,
      needKey: true,
      error: "Enter your release access key to install updates."
    };
  }
  let assetInfo;
  try {
    assetInfo = resolvePlatformAsset(
      opts.platform ?? process.platform,
      opts.arch ?? process.arch,
      opts.version
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
  const baseUrl = `${gateBase}/v/${assetInfo.version}`;
  const sumsUrl = `${baseUrl}/SHA256SUMS.txt`;
  const zipUrl = `${baseUrl}/${assetInfo.assetName}`;
  let sumsBuf;
  let zipBuf;
  try {
    [sumsBuf, zipBuf] = await Promise.all([
      downloadBuffer(sumsUrl, resolvedKey),
      downloadBuffer(zipUrl, resolvedKey)
    ]);
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      await clearSavedAccessKey(keyFilePath);
      return {
        ok: false,
        needKey: true,
        error: err.message
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
  const expectedHash = parseSha256Sums(sumsBuf.toString("utf8"), assetInfo.assetName);
  if (!expectedHash) {
    return {
      ok: false,
      error: `Checksum for ${assetInfo.assetName} missing in SHA256SUMS.txt`
    };
  }
  try {
    verifySha256(zipBuf, expectedHash);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
  await saveAccessKey(resolvedKey, keyFilePath).catch(() => {
  });
  const tmpDir = await fs2.mkdtemp(path2.join(os.tmpdir(), "ale-self-update-"));
  try {
    const zipPath = path2.join(tmpDir, assetInfo.assetName);
    const extractDir = path2.join(tmpDir, "extracted");
    await fs2.mkdir(extractDir, { recursive: true });
    await fs2.writeFile(zipPath, zipBuf);
    const doExtract = opts.extractArchive ?? extractZipArchive;
    doExtract(zipPath, extractDir);
    const bundleRoot = await resolveExtractedRoot(extractDir, assetInfo.bundleName);
    const doSpawn = opts.spawnInstaller ?? spawnDetachedInstaller;
    await doSpawn(bundleRoot, tmpDir, logFilePath);
    return {
      ok: true,
      installing: true,
      version: assetInfo.version,
      maskedKey: maskAccessKey(resolvedKey)
    };
  } catch (err) {
    await fs2.rm(tmpDir, { recursive: true, force: true }).catch(() => {
    });
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

// src/shared/model-context.ts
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
  const usedPct = maxTokens > 0 && Number.isFinite(safeTokens) ? Math.max(0, Math.round(safeTokens / maxTokens * 100)) : 0;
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

// src/worker/index.ts
var SETTINGS_KEY = "agent-live-explorer.settings";
var EMPTY_METRICS = {
  contextTokens: 0,
  latestCacheReadTokens: 0,
  cacheHitPct: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTurns: 0
};
var cleanupFn = null;
function normWin(p) {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}
function defaultDataDir() {
  return path3.join(os2.homedir(), ".orca", "plugin-data", "agent-live-explorer");
}
function formatLocalDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
async function activate(orca) {
  let workspaceId = null;
  let workspaceRoot = null;
  let workspaceName = null;
  let branch = null;
  let tree = [];
  let treeMeta = { truncated: false, scannedCount: 0 };
  let gitChanges = {};
  let settings = { ...DEFAULT_PLUGIN_SETTINGS };
  let coreEpoch = 0;
  let coreLastSeq = 0;
  let lastAgents = [];
  let lastMetrics = { ...EMPTY_METRICS };
  let lastFile = null;
  let gitTimer = null;
  let gitBurstStart = 0;
  let manualWorkspaceId = null;
  const startupTimers = [];
  const UI_CACHE_CAP = 5;
  const workspaceUiCache = /* @__PURE__ */ new Map();
  const saveUiCache = (root) => {
    if (!root) return;
    workspaceUiCache.delete(root);
    workspaceUiCache.set(root, { tree, treeMeta, gitChanges });
    while (workspaceUiCache.size > UI_CACHE_CAP) {
      const oldest = workspaceUiCache.keys().next().value;
      if (oldest === void 0) break;
      workspaceUiCache.delete(oldest);
    }
  };
  const takeUiCache = (root) => {
    if (!root) return void 0;
    const hit = workspaceUiCache.get(root);
    if (hit) workspaceUiCache.delete(root);
    return hit;
  };
  try {
    const saved = await orca.storage.get(SETTINGS_KEY);
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      settings = { ...DEFAULT_PLUGIN_SETTINGS, ...saved };
    }
  } catch {
  }
  const pluginRoot = path3.resolve(path3.dirname(fileURLToPath(import.meta.url)), "..");
  let currentVersion = "0.0.0";
  try {
    const manifest = JSON.parse(
      await fs3.readFile(path3.join(pluginRoot, "orca-plugin.json"), "utf8")
    );
    if (typeof manifest.version === "string" && manifest.version.trim()) {
      currentVersion = manifest.version.trim();
    }
  } catch {
  }
  let latestUpdateInfo = null;
  let updateBootTimer = null;
  let updateIntervalTimer = null;
  const checkForPluginUpdate = async () => {
    if (settings.checkForUpdates === false) {
      if (latestUpdateInfo !== null) {
        latestUpdateInfo = null;
        safePostPanel("state:delta", { updateInfo: null });
      }
      return;
    }
    const latest = await fetchLatestVersion();
    if (!latest) return;
    const nextInfo = isNewerSemver(latest, currentVersion) ? { currentVersion, latestVersion: latest, command: UPDATE_INSTALL_CMD } : null;
    if (nextInfo?.latestVersion !== latestUpdateInfo?.latestVersion) {
      latestUpdateInfo = nextInfo;
      safePostPanel("state:delta", { updateInfo: nextInfo });
    }
  };
  updateBootTimer = setTimeout(() => {
    updateBootTimer = null;
    void checkForPluginUpdate();
  }, 3e3);
  updateIntervalTimer = setInterval(() => {
    void checkForPluginUpdate();
  }, 6 * 60 * 60 * 1e3);
  const coreClient = new CoreClient(pluginRoot);
  const coreReady = await coreClient.start();
  let activeDataDir = settings.dataDir?.trim() || defaultDataDir();
  let initializedDataDir = null;
  let coreSynced = false;
  const statusBar = new StatusBarUpdater(orca);
  const notifier = new SmartNotifier(orca);
  statusBar.updateSettings(settings);
  notifier.updateSettings(settings);
  const syncCoreContext = async () => {
    if (!coreClient.isReady()) return;
    try {
      if (initializedDataDir !== activeDataDir) {
        await coreClient.request("db_init", { dataDir: activeDataDir });
        initializedDataDir = activeDataDir;
      }
      await coreClient.request("update_settings", {
        settings: { ...settings, tzOffsetMinutes: -(/* @__PURE__ */ new Date()).getTimezoneOffset() }
      });
      const projectKey = workspaceRoot ? normWin(workspaceRoot) : workspaceName || "default";
      const res = await coreClient.request("set_workspace", {
        workspaceRoot,
        workspaceName,
        projectKey
      });
      coreEpoch = res?.epoch ?? coreEpoch;
      coreLastSeq = res?.seq ?? 0;
      coreSynced = true;
      if (workspaceRoot) {
        await coreClient.request("watch", { root: workspaceRoot });
      }
    } catch (err) {
      orca.log(`[agent-live-explorer] ale-core sync failed: ${String(err)}`);
    }
  };
  coreClient.setOnRestart(async () => {
    initializedDataDir = null;
    coreSynced = false;
    await syncCoreContext();
  });
  let treeBusy = false;
  let treePending = false;
  const refreshTree = async () => {
    if (!workspaceRoot || !coreClient.isReady()) return;
    if (treeBusy) {
      treePending = true;
      return;
    }
    treeBusy = true;
    try {
      do {
        treePending = false;
        try {
          const res = await coreClient.request("read_dir", {
            root: workspaceRoot,
            rel: ""
          });
          tree = Array.isArray(res?.nodes) ? res.nodes : [];
          treeMeta = { truncated: false, scannedCount: tree.length };
        } catch {
        }
      } while (treePending);
    } finally {
      treeBusy = false;
    }
  };
  let gitBusy = false;
  let gitPending = false;
  const refreshGit = async () => {
    if (!workspaceRoot || !coreClient.isReady()) {
      gitChanges = {};
      return;
    }
    if (gitBusy) {
      gitPending = true;
      return;
    }
    gitBusy = true;
    try {
      do {
        gitPending = false;
        try {
          const res = await coreClient.request(
            "git_status",
            { root: workspaceRoot },
            15e3
          );
          gitChanges = res?.changes ?? {};
        } catch {
        }
      } while (gitPending);
    } finally {
      gitBusy = false;
    }
  };
  const PANEL_POST_LIMIT_BYTES = 22e4;
  function safePostPanel(event, payload) {
    try {
      const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
      if (event === "workspace:switched") {
        const snap = payload;
        if (bytes <= PANEL_POST_LIMIT_BYTES) {
          orca.panels.post("workspace:switched", snap);
          return;
        }
        const compact = {
          ...snap,
          tree: [],
          gitChanges: {},
          timeline: (snap.timeline ?? []).slice(0, 30)
        };
        if (Buffer.byteLength(JSON.stringify(compact), "utf8") <= PANEL_POST_LIMIT_BYTES) {
          orca.panels.post("workspace:switched", compact);
        } else {
          orca.panels.post("workspace:switched", {
            ...compact,
            statuses: {},
            fileStatuses: void 0,
            pinnedFiles: [],
            commands: [],
            timeline: []
          });
        }
        return;
      }
      const delta = payload;
      if (bytes <= PANEL_POST_LIMIT_BYTES) {
        orca.panels.post("state:delta", delta);
      } else if (delta.treeChanged) {
        orca.panels.post("state:delta", { treeChanged: true });
      } else {
        orca.panels.post("state:delta", { needsSnapshot: true });
      }
    } catch {
    }
  }
  const readActiveWorkspaceId = async () => {
    try {
      const ctx = await orca.host.call("workspace.readContext");
      return ctx?.workspaceId || void 0;
    } catch {
      return void 0;
    }
  };
  let resolveBusy = false;
  let resolvePending = false;
  let pendingTargetId;
  let pendingForce = false;
  const resolveWorkspace = async (targetId, opts) => {
    pendingTargetId = targetId;
    if (opts?.force) pendingForce = true;
    if (resolveBusy) {
      resolvePending = true;
      return;
    }
    resolveBusy = true;
    try {
      do {
        resolvePending = false;
        const currentTargetId = pendingTargetId;
        const forceRefresh = pendingForce;
        pendingTargetId = void 0;
        pendingForce = false;
        try {
          const [list, contextWorkspaceId] = await Promise.all([
            orca.host.call("workspace.list"),
            currentTargetId || manualWorkspaceId ? Promise.resolve(void 0) : readActiveWorkspaceId()
          ]);
          const desiredId = currentTargetId ?? manualWorkspaceId ?? contextWorkspaceId ?? list?.activeWorkspaceId;
          const pick = (desiredId ? list?.workspaces?.find((w) => w.id === desiredId) : void 0) ?? list?.workspaces?.[0];
          const nextRoot = pick?.rootPath ?? pick?.path ?? null;
          workspaceId = pick?.id ?? null;
          workspaceName = pick?.name ?? (nextRoot ? path3.basename(nextRoot) : null);
          branch = pick?.branch ?? null;
          const rootChanged = nextRoot !== workspaceRoot;
          if (rootChanged || !coreSynced || forceRefresh) {
            const uiHit = rootChanged && !forceRefresh ? takeUiCache(nextRoot) : void 0;
            if (rootChanged && !forceRefresh) {
              saveUiCache(workspaceRoot);
            }
            workspaceRoot = nextRoot;
            if (uiHit) {
              tree = uiHit.tree;
              treeMeta = uiHit.treeMeta;
              gitChanges = uiHit.gitChanges;
              await syncCoreContext();
              const fastSnap = await buildSnapshot({ syncing: true });
              safePostPanel("workspace:switched", fastSnap);
              void Promise.all([refreshTree(), refreshGit()]).then(async () => {
                if (workspaceRoot !== nextRoot) return;
                saveUiCache(nextRoot);
                const freshSnap = await buildSnapshot({ syncing: false });
                safePostPanel("workspace:switched", freshSnap);
              });
            } else {
              await syncCoreContext();
              if (rootChanged || forceRefresh) {
                await Promise.all([refreshTree(), refreshGit()]);
                saveUiCache(nextRoot);
                const snap = await buildSnapshot({ syncing: false });
                safePostPanel("workspace:switched", snap);
              }
            }
          }
        } catch (err) {
          orca.log(`[agent-live-explorer] Workspace resolve failed: ${String(err)}`);
        }
      } while (resolvePending);
    } finally {
      resolveBusy = false;
    }
  };
  const buildSnapshot = async (overrides) => {
    if (!coreClient.isReady()) {
      const restarted = await coreClient.start();
      if (restarted) {
        await syncCoreContext();
        await resolveWorkspace();
      }
    }
    if (!coreClient.isReady()) {
      return {
        workspaceRoot,
        workspaceName,
        branch,
        tree: [],
        treeMeta,
        statuses: {},
        gitChanges: {},
        pinnedFiles: [],
        lastModifiedFile: null,
        agents: [],
        commands: [],
        tokenMetrics: EMPTY_METRICS,
        timeline: [],
        settings,
        syncing: overrides?.syncing ?? false,
        coreUnavailable: {
          binPath: resolveCoreBinaryPath(pluginRoot),
          error: "ale-core process is not running"
        }
      };
    }
    let core;
    try {
      core = await coreClient.request(
        "get_snapshot",
        {}
      );
    } catch (err) {
      orca.log(`[agent-live-explorer] get_snapshot failed: ${String(err)}`);
      core = {};
    }
    coreEpoch = core.epoch ?? coreEpoch;
    coreLastSeq = core.seq ?? coreLastSeq;
    lastAgents = core.agents ?? [];
    lastMetrics = core.tokenMetrics ?? EMPTY_METRICS;
    lastFile = core.lastModifiedFile ?? null;
    statusBar.schedule(lastAgents, lastMetrics, lastFile);
    return {
      workspaceRoot,
      workspaceName,
      branch,
      tree,
      treeMeta,
      statuses: core.statuses ?? {},
      fileStatuses: core.fileStatuses,
      gitChanges,
      pinnedFiles: core.pinnedFiles ?? [],
      lastModifiedFile: lastFile,
      agents: lastAgents,
      commands: core.commands ?? [],
      tokenMetrics: lastMetrics,
      timeline: core.timeline ?? [],
      settings,
      syncing: overrides?.syncing ?? false,
      codexDiagnostics: core.codexDiagnostics,
      providerBilling: core.providerBilling,
      updateInfo: latestUpdateInfo
    };
  };
  if (coreReady) {
    await resolveWorkspace();
    for (const delayMs of [1500, 4e3]) {
      startupTimers.push(
        setTimeout(() => {
          if (!manualWorkspaceId) {
            void resolveWorkspace();
          }
        }, delayMs)
      );
    }
  }
  const disposables = [
    orca.panels.handle("ping", () => ({ ok: coreClient.isReady(), workspaceRoot })),
    orca.panels.handle("getSnapshot", async () => {
      if (!manualWorkspaceId) {
        const activeId = await readActiveWorkspaceId();
        if (activeId && activeId !== workspaceId) {
          await resolveWorkspace(activeId);
        }
      }
      return buildSnapshot();
    }),
    orca.panels.handle("getAccessKeyStatus", () => getAccessKeyStatus()),
    orca.panels.handle("setAccessKey", async (input) => {
      const clean = (input?.key ?? "").trim();
      if (!clean) {
        await clearSavedAccessKey();
      } else {
        await saveAccessKey(clean);
      }
      return getAccessKeyStatus();
    }),
    orca.panels.handle("installUpdate", async (input) => {
      const targetVersion = (input?.version || latestUpdateInfo?.latestVersion || "").trim();
      if (!targetVersion) {
        return { ok: false, error: "No newer version detected yet." };
      }
      return runSelfUpdate({
        version: targetVersion,
        key: input?.key
      });
    }),
    orca.panels.handle("listWorkspaces", async () => {
      try {
        const list = await orca.host.call("workspace.list");
        return (list?.workspaces ?? []).filter((w) => Boolean(w.id && (w.rootPath ?? w.path))).map((w) => {
          const rp = w.rootPath ?? w.path ?? "";
          return {
            id: w.id,
            name: w.name ?? (rp ? path3.basename(rp) : w.id),
            rootPath: rp,
            branch: w.branch ?? null,
            active: w.id === workspaceId
          };
        });
      } catch {
        return [];
      }
    }),
    orca.panels.handle("selectWorkspace", async (input) => {
      const targetId = input?.workspaceId;
      if (!targetId) return buildSnapshot();
      manualWorkspaceId = targetId;
      await resolveWorkspace(targetId, { force: true });
      return buildSnapshot({ syncing: false });
    }),
    orca.panels.handle("resyncWorkspace", async () => {
      workspaceUiCache.clear();
      if (coreClient.isReady()) {
        await coreClient.request("clear_workspace_cache", {}).catch(() => {
        });
      }
      await resolveWorkspace(manualWorkspaceId ?? void 0, { force: true });
      return buildSnapshot({ syncing: false });
    }),
    orca.panels.handle("restartCore", async () => {
      workspaceUiCache.clear();
      coreClient.stop();
      initializedDataDir = null;
      coreSynced = false;
      const started = await coreClient.start();
      if (started) {
        await resolveWorkspace(manualWorkspaceId ?? void 0, { force: true });
      }
      return { ok: coreClient.isReady(), snapshot: await buildSnapshot({ syncing: false }) };
    }),
    orca.panels.handle("clearLocalData", async (input) => {
      if (!coreClient.isReady()) {
        return { ok: false, error: "Core unavailable" };
      }
      const scope = input?.scope === "all" ? "all" : "project";
      try {
        if (scope === "all") {
          await coreClient.request("reset_all_data", {});
          workspaceUiCache.clear();
        } else {
          const projectKey = workspaceRoot ? normWin(workspaceRoot) : workspaceName || "default";
          await coreClient.request("clear_project_data", { project: projectKey });
          if (workspaceRoot) workspaceUiCache.delete(workspaceRoot);
        }
        await resolveWorkspace(manualWorkspaceId ?? void 0, { force: true });
        return { ok: true, snapshot: await buildSnapshot({ syncing: false }) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle("refreshTree", async () => {
      await Promise.all([refreshTree(), refreshGit()]);
      return { tree, treeMeta };
    }),
    orca.panels.handle("expandDir", async (input) => {
      const relPath = typeof input === "string" ? input : input && typeof input === "object" && "relPath" in input ? String(input.relPath ?? "") : "";
      if (!coreClient.isReady()) {
        await coreClient.start();
        await syncCoreContext();
      }
      if (!workspaceRoot || !coreClient.isReady()) {
        const msg = !workspaceRoot ? "No workspaceRoot" : "ale-core not ready";
        orca.log(`[agent-live-explorer] expandDir skipped (${relPath}): ${msg}`);
        return { relPath, children: [], error: msg };
      }
      try {
        const res = await coreClient.request("read_dir", {
          root: workspaceRoot,
          rel: relPath
        });
        return { relPath, children: res?.nodes ?? [] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        orca.log(`[agent-live-explorer] expandDir failed (${relPath}): ${msg}`);
        return { relPath, children: [], error: msg };
      }
    }),
    orca.panels.handle("expandDirs", async (input) => {
      const dirs = Array.isArray(input) ? input : input && typeof input === "object" && "dirs" in input && Array.isArray(input.dirs) ? input.dirs : [];
      if (!coreClient.isReady()) {
        await coreClient.start();
        await syncCoreContext();
      }
      if (!workspaceRoot || !coreClient.isReady()) {
        const msg = !workspaceRoot ? "No workspaceRoot" : "ale-core not ready";
        orca.log(`[agent-live-explorer] expandDirs skipped (${dirs.length} dirs): ${msg}`);
        return { dirs: {}, error: msg };
      }
      try {
        const res = await coreClient.request("read_dirs", {
          root: workspaceRoot,
          dirs
        });
        return { dirs: res?.dirs ?? {} };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        orca.log(`[agent-live-explorer] expandDirs failed: ${msg}`);
        return { dirs: {}, error: msg };
      }
    }),
    orca.panels.handle("getFileDiff", async (input) => {
      const lang = detectLanguage(input.relPath);
      if (!workspaceRoot || !coreClient.isReady()) {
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
          language: lang,
          error: "Core unavailable"
        };
      }
      try {
        const res = await coreClient.request("file_diff", { root: workspaceRoot, rel: input.relPath });
        return {
          relPath: input.relPath,
          state: "idle",
          added: res.added ?? 0,
          removed: res.removed ?? 0,
          hunks: res.hunks ?? [],
          ...input.mode === "full" && res.fullContent !== void 0 ? { fullContent: res.fullContent } : {},
          isBinary: Boolean(res.isBinary),
          isTooLarge: Boolean(res.isTooLarge),
          isMasked: false,
          isGuarded: false,
          language: lang
        };
      } catch (err) {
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
          language: lang,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }),
    orca.panels.handle("revealMaskedFile", () => ({ ok: true })),
    orca.panels.handle("updateSettings", async (partial) => {
      settings = {
        ...settings,
        ...partial,
        enabledProviders: { ...settings.enabledProviders, ...partial.enabledProviders ?? {} }
      };
      statusBar.updateSettings(settings);
      notifier.updateSettings(settings);
      if (coreClient.isReady()) {
        await coreClient.request("update_settings", {
          settings: { ...settings, tzOffsetMinutes: -(/* @__PURE__ */ new Date()).getTimezoneOffset() }
        }).catch((err) => {
          orca.log(`[agent-live-explorer] update_settings failed: ${String(err)}`);
        });
      }
      await orca.storage.set(SETTINGS_KEY, settings).catch(() => {
      });
      if (partial.checkForUpdates !== void 0) {
        void checkForPluginUpdate();
      }
      return settings;
    }),
    orca.panels.handle("clearCompletedCommands", async () => {
      try {
        if (coreClient.isReady()) await coreClient.request("clear_completed_commands", {});
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle("openInEditor", async (input) => {
      if (!workspaceRoot) return { opened: false, error: "No workspace" };
      const rawPath = (input.path || "").trim();
      if (!rawPath) return { opened: false, error: "Missing path" };
      const abs = path3.resolve(workspaceRoot, rawPath);
      const rel = path3.relative(workspaceRoot, abs);
      if (rel === ".." || rel.startsWith(`..${path3.sep}`) || path3.isAbsolute(rel)) {
        return { opened: false, error: "Outside workspace" };
      }
      try {
        await orca.host.call("editor.open", { path: abs, workspaceId: workspaceId ?? void 0 });
        return { opened: true };
      } catch (err) {
        if (workspaceId && rel) {
          try {
            const relPosix = rel.replace(/\\/g, "/").replace(/^\/+/, "");
            await orca.host.call("editor.open", { path: relPosix, workspaceId });
            return { opened: true };
          } catch (retryErr) {
            return {
              opened: false,
              error: retryErr instanceof Error ? retryErr.message : String(retryErr)
            };
          }
        }
        return { opened: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle("revertFile", async (input) => {
      if (!workspaceRoot || !coreClient.isReady()) return { reverted: false, error: "Core unavailable" };
      try {
        const res = await coreClient.request("revert_file", {
          workspaceRoot,
          relPath: input.path
        });
        if (res.reverted) {
          await refreshGit();
          safePostPanel("state:delta", { gitChanges });
        }
        return res;
      } catch (err) {
        return { reverted: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle("revealInFolder", async (input) => {
      if (!workspaceRoot) return { ok: false, error: "No workspace" };
      const rawPath = (input.path || "").trim();
      if (!rawPath) return { ok: false, error: "Missing path" };
      const abs = path3.resolve(workspaceRoot, rawPath);
      const rel = path3.relative(workspaceRoot, abs);
      if (rel === ".." || rel.startsWith(`..${path3.sep}`) || path3.isAbsolute(rel)) {
        return { ok: false, error: "Outside workspace" };
      }
      try {
        let child;
        if (process.platform === "win32") {
          child = spawn3("explorer.exe", [`/select,${abs}`], { detached: true, stdio: "ignore" });
        } else if (process.platform === "darwin") {
          child = spawn3("open", ["-R", abs], { detached: true, stdio: "ignore" });
        } else {
          child = spawn3("xdg-open", [path3.dirname(abs)], { detached: true, stdio: "ignore" });
        }
        child.on("error", () => {
        });
        child.unref();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.panels.handle("getUsageSummary", async () => {
      if (!coreClient.isReady()) return null;
      try {
        return await coreClient.request("query_summary", { today: formatLocalDay(Date.now()) });
      } catch {
        return null;
      }
    }),
    orca.panels.handle("queryActivityLogs", async (input) => {
      if (!coreClient.isReady()) return { rows: [], nextCursor: null };
      try {
        const res = await coreClient.request(
          "query_logs",
          {
            project: input.project || (workspaceRoot ? normWin(workspaceRoot) : workspaceName || "default"),
            sessionId: input.sessionId ?? "",
            query: input.query ?? "",
            cursorTs: input.cursorTs,
            cursorId: input.cursorId,
            limit: input.limit ?? 50
          }
        );
        return {
          rows: Array.isArray(res?.rows) ? res.rows : [],
          nextCursor: res?.nextCursor ?? null
        };
      } catch {
        return { rows: [], nextCursor: null };
      }
    }),
    orca.panels.handle("switchDataDir", async (input) => {
      if (!coreClient.isReady()) return { ok: false, dataDir: activeDataDir, error: "Core unavailable" };
      try {
        await coreClient.request("switch_data_dir", input);
      } catch (err) {
        return { ok: false, dataDir: activeDataDir, error: err instanceof Error ? err.message : String(err) };
      }
      activeDataDir = input.dataDir;
      initializedDataDir = input.dataDir;
      settings = { ...settings, dataDir: input.dataDir };
      await orca.storage.set(SETTINGS_KEY, settings).catch(() => {
      });
      return { ok: true, dataDir: input.dataDir };
    }),
    orca.events.on("workspace.changed", (p) => {
      manualWorkspaceId = null;
      void resolveWorkspace(p.context?.workspaceId);
    }),
    orca.events.on("agent.status.changed", (p) => void notifier.onAgentStatusChanged(p.state, p.title))
  ];
  const unsubCore = coreClient.onEvent((event, data) => {
    if (event === "state_delta" && data && typeof data === "object") {
      const d = data;
      if ((d.epoch ?? 0) < coreEpoch || (d.epoch ?? 0) === coreEpoch && (d.seq ?? 0) <= coreLastSeq) {
        return;
      }
      coreLastSeq = d.seq ?? coreLastSeq;
      if ((d.epoch ?? 0) > coreEpoch) coreEpoch = d.epoch ?? coreEpoch;
      if (d.agents) lastAgents = d.agents;
      if (d.tokenMetrics) lastMetrics = d.tokenMetrics;
      if (d.lastModifiedFile !== void 0) lastFile = d.lastModifiedFile;
      statusBar.schedule(lastAgents, lastMetrics, lastFile);
      safePostPanel("state:delta", d);
      return;
    }
    if ((event === "fs" || event === "rescan") && workspaceRoot) {
      const run = () => {
        gitTimer = null;
        gitBurstStart = 0;
        void refreshTree().then(() => {
          safePostPanel("state:delta", {
            treeChanged: true,
            tree,
            treeMeta
          });
        });
        void refreshGit().then(() => {
          safePostPanel("state:delta", {
            gitChanges
          });
        });
      };
      if (gitTimer) clearTimeout(gitTimer);
      const now = Date.now();
      if (gitBurstStart === 0) gitBurstStart = now;
      gitTimer = setTimeout(run, now - gitBurstStart >= 250 ? 0 : 120);
    }
  });
  cleanupFn = () => {
    unsubCore();
    coreClient.stop();
    statusBar.dispose();
    if (gitTimer) clearTimeout(gitTimer);
    if (updateBootTimer) clearTimeout(updateBootTimer);
    if (updateIntervalTimer) clearInterval(updateIntervalTimer);
    for (const t of startupTimers) clearTimeout(t);
    for (const d of disposables) d.dispose();
  };
}
function deactivate() {
  cleanupFn?.();
  cleanupFn = null;
}
export {
  deactivate,
  activate as default
};

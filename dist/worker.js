import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);

// src/worker/index.ts
import os from "node:os";
import { spawn as spawn2 } from "node:child_process";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// src/shared/types.ts
var DEFAULT_PLUGIN_SETTINGS = {
  guardedPaths: [".env*", "migrations/**", "package.json", "*.pem", "*.key"],
  ignoredPaths: [],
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
  }
};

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
  return path2.join(os.homedir(), ".orca", "plugin-data", "agent-live-explorer");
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
  const pluginRoot = path2.resolve(path2.dirname(fileURLToPath(import.meta.url)), "..");
  const coreClient = new CoreClient(pluginRoot);
  const coreReady = await coreClient.start();
  const activeDataDir = defaultDataDir();
  let initializedDataDir = null;
  let coreSynced = false;
  const statusBar = new StatusBarUpdater(orca);
  statusBar.updateSettings(settings);
  const syncCoreContext = async () => {
    if (!coreClient.isReady()) return;
    try {
      if (initializedDataDir !== activeDataDir) {
        await coreClient.request("bridge_init", { dataDir: activeDataDir });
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
          workspaceName = pick?.name ?? (nextRoot ? path2.basename(nextRoot) : null);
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
      codexDiagnostics: core.codexDiagnostics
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
    orca.panels.handle("listWorkspaces", async () => {
      try {
        const list = await orca.host.call("workspace.list");
        return (list?.workspaces ?? []).filter((w) => Boolean(w.id && (w.rootPath ?? w.path))).map((w) => {
          const rp = w.rootPath ?? w.path ?? "";
          return {
            id: w.id,
            name: w.name ?? (rp ? path2.basename(rp) : w.id),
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
    orca.panels.handle("updateSettings", async (partial) => {
      settings = {
        ...settings,
        ...partial,
        enabledProviders: { ...settings.enabledProviders, ...partial.enabledProviders ?? {} }
      };
      statusBar.updateSettings(settings);
      if (coreClient.isReady()) {
        await coreClient.request("update_settings", {
          settings: { ...settings, tzOffsetMinutes: -(/* @__PURE__ */ new Date()).getTimezoneOffset() }
        }).catch((err) => {
          orca.log(`[agent-live-explorer] update_settings failed: ${String(err)}`);
        });
      }
      await orca.storage.set(SETTINGS_KEY, settings).catch(() => {
      });
      return settings;
    }),
    orca.panels.handle("openInEditor", async (input) => {
      if (!workspaceRoot) return { opened: false, error: "No workspace" };
      const rawPath = (input.path || "").trim();
      if (!rawPath) return { opened: false, error: "Missing path" };
      const abs = path2.resolve(workspaceRoot, rawPath);
      const rel = path2.relative(workspaceRoot, abs);
      if (rel === ".." || rel.startsWith(`..${path2.sep}`) || path2.isAbsolute(rel)) {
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
      const abs = path2.resolve(workspaceRoot, rawPath);
      const rel = path2.relative(workspaceRoot, abs);
      if (rel === ".." || rel.startsWith(`..${path2.sep}`) || path2.isAbsolute(rel)) {
        return { ok: false, error: "Outside workspace" };
      }
      try {
        let child;
        if (process.platform === "win32") {
          child = spawn2("explorer.exe", [`/select,${abs}`], { detached: true, stdio: "ignore" });
        } else if (process.platform === "darwin") {
          child = spawn2("open", ["-R", abs], { detached: true, stdio: "ignore" });
        } else {
          child = spawn2("xdg-open", [path2.dirname(abs)], { detached: true, stdio: "ignore" });
        }
        child.on("error", () => {
        });
        child.unref();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
    orca.events.on("workspace.changed", (p) => {
      manualWorkspaceId = null;
      void resolveWorkspace(p.context?.workspaceId);
    })
  ];
  const unsubCore = coreClient.onEvent((event, data) => {
    if (event === "state_delta" && data && typeof data === "object") {
      const d = data;
      if ((d.epoch ?? 0) < coreEpoch || (d.epoch ?? 0) === coreEpoch && (d.seq ?? 0) <= coreLastSeq) {
        return;
      }
      const nextSeq = d.seq ?? coreLastSeq;
      const seqGap = (d.epoch ?? 0) === coreEpoch && coreLastSeq > 0 && nextSeq > coreLastSeq + 1;
      coreLastSeq = nextSeq;
      if ((d.epoch ?? 0) > coreEpoch) coreEpoch = d.epoch ?? coreEpoch;
      if (d.agents) lastAgents = d.agents;
      if (d.tokenMetrics) lastMetrics = d.tokenMetrics;
      if (d.lastModifiedFile !== void 0) lastFile = d.lastModifiedFile;
      statusBar.schedule(lastAgents, lastMetrics, lastFile);
      if (seqGap) {
        safePostPanel("state:delta", { needsSnapshot: true });
        return;
      }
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

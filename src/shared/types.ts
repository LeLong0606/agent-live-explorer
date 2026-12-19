export type FileActivityState =
  | 'idle'
  | 'reading'
  | 'writing'
  | 'creating'
  | 'deleting'
  | 'recently_modified';

export type SignalSource = 'orca-hook' | 'transcript' | 'fs-watch';

export type AgentProvider = 'antigravity' | 'claude-code' | 'codex';

export type EnabledProviders = {
  antigravity: boolean;
  claudeCode: boolean;
  codex: boolean;
};

export function formatProviderLabel(provider?: AgentProvider): string {
  if (provider === 'claude-code') return 'Claude';
  if (provider === 'codex') return 'Codex';
  if (provider === 'antigravity') return 'Antigravity';
  return '';
}

export type TokenMetrics = {
  contextTokens: number;
  activeModel?: string;
  activeProvider?: AgentProvider;
  latestCacheReadTokens: number;
  cacheHitPct: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTurns: number;
};

export type TimelineEvent = {
  id: string;
  timestamp: number;
  agentId: string;
  agentRole: string;
  agentColor: string;
  provider?: AgentProvider;
  rootConvId?: string;
  kind: 'tool' | 'thinking' | 'status' | 'file';
  title: string;
  detail?: string;
};

export type AgentInfo = {
  id: string;
  role: string;
  typeName: string;
  provider?: AgentProvider;
  rootConvId?: string;
  parentConvId?: string;
  /** True for agents rebuilt from the local DB after a restart until live activity arrives. */
  restored?: boolean;
  model?: string;
  color: string;
  isMain: boolean;
  status: 'working' | 'idle';
  lastActivityAt: number;
  startedAt: number;
  inputTokens: number;
  contextTokens: number;
  latestCacheReadTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  turns: number;
  filesTouched: number;
  lastThinking?: string;
  activeFile?: string;
  activeAction?: FileActivityState;
};

export type CommandWindowEntry = {
  id: string;
  rootConvId?: string;
  agentId: string;
  agentRole: string;
  agentModel?: string;
  agentColor: string;
  commandLine: string;
  toolSummary: string;
  status: 'running' | 'done' | 'error';
  exitCode: number | null;
  outputPreview: string;
  startedAt: number;
  finishedAt: number | null;
};

export type NormalizedToolEvent = {
  kind: 'tool_start' | 'tool_end' | 'fs_change';
  toolName: string;
  filePath: string;
  relPath: string;
  action: Exclude<FileActivityState, 'idle'>;
  timestamp: number;
  source: SignalSource;
  agentId?: string;
  agentRole?: string;
  agentModel?: string;
  agentColor?: string;
  provider?: AgentProvider;
  rootConvId?: string;
  previewTarget?: string;
  previewReplacement?: string;
  previewContent?: string;
};

export type FileStatusEntry = {
  relPath: string;
  state: FileActivityState;
  isGuarded: boolean;
  isSecret: boolean;
  lastToolName: string;
  lastSource: SignalSource;
  updatedAt: number;
  startedAt: number;
  agentId?: string;
  agentRole?: string;
  agentModel?: string;
  agentColor?: string;
  provider?: AgentProvider;
  rootConvId?: string;
  added?: number;
  removed?: number;
};

export type TreeNode = {
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  depth: number;
  children?: TreeNode[];
  /** For dirs: false until their children have been fetched from disk. */
  loaded?: boolean;
  ignored?: boolean;
};

export type TreeScanMeta = {
  truncated: boolean;
  scannedCount: number;
  errorCode?: string;
  errorMessage?: string;
};

export type HunkLine = {
  type: 'context' | 'added' | 'removed';
  content: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
};

export type DiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: HunkLine[];
};

export type DiffPayload = {
  relPath: string;
  state: FileActivityState;
  added: number;
  removed: number;
  hunks: DiffHunk[];
  fullContent?: string;
  isBinary: boolean;
  isTooLarge: boolean;
  sizeBytes?: number;
  isMasked: boolean;
  isGuarded: boolean;
  language: string;
  error?: string;
};

export type GitStatusCode = 'M' | 'A' | 'D' | 'R' | 'U' | '!' | '?';

export type GitFileChange = {
  relPath: string;
  status: GitStatusCode;
  staged?: boolean;
  unstaged?: boolean;
  added: number;
  removed: number;
};

export type ContextWarnMode = 'auto' | 'manual';

export type CustomModelRate = {
  input: number;
  output: number;
  cacheWrite?: number;
  cacheRead?: number;
};

export type RollupBucket = {
  tokensIn: number;
  tokensOut: number;
  cacheWrite: number;
  cacheRead: number;
  costUsd: number;
};

export type UsageSummaryPayload = {
  dataDir: string;
  todayDay: string;
  monthPrefix: string;
  today: RollupBucket;
  month: RollupBucket;
  byProject: Record<string, RollupBucket>;
};

export type ActivityLogRow = {
  id: number;
  sessionId: string;
  project: string;
  kind: string;
  day: string;
  ts: number;
  payload: string;
  title?: string;
  detail?: string;
  provider?: string;
};

export type ActivityLogsPage = {
  rows: ActivityLogRow[];
  nextCursor: [number, number] | null;
};

export type PluginSettings = {
  guardedPaths: string[];
  autoExpandActiveFolders: boolean;
  notificationsEnabled: boolean;
  soundEnabled: boolean;
  longRunThresholdSec: number;
  contextWarnMode: ContextWarnMode;
  contextWarnTokens: number;
  customContextMaxTokens: number | null;
  enabledProviders: EnabledProviders;
  customCodexPath?: string;
  dataDir?: string;
  dailyBudgetUsd?: number | null;
  monthlyBudgetUsd?: number | null;
  customModelRates?: Record<string, CustomModelRate>;
  subscriptionProviders?: string[];
  checkForUpdates?: boolean;
};

export const DEFAULT_PLUGIN_SETTINGS: PluginSettings = {
  guardedPaths: ['.env*', 'migrations/**', 'package.json', '*.pem', '*.key'],
  autoExpandActiveFolders: true,
  notificationsEnabled: true,
  soundEnabled: false,
  longRunThresholdSec: 20,
  contextWarnMode: 'auto',
  contextWarnTokens: 450_000,
  customContextMaxTokens: null,
  enabledProviders: {
    antigravity: true,
    claudeCode: true,
    codex: true,
  },
  dailyBudgetUsd: null,
  monthlyBudgetUsd: null,
  customModelRates: {},
  subscriptionProviders: ['antigravity', 'codex'],
  checkForUpdates: true,
};

export type UpdateInfo = {
  currentVersion: string;
  latestVersion: string;
  command: string;
};

export type AccessKeyStatus = {
  hasKey: boolean;
  maskedKey: string | null;
};

export type InstallUpdateResult = {
  ok: boolean;
  installing?: boolean;
  needKey?: boolean;
  version?: string;
  maskedKey?: string | null;
  error?: string;
};

export type WorkspaceSummary = {
  id: string;
  name: string;
  rootPath: string;
  branch?: string | null;
  active?: boolean;
};

export type CodexDiagnostics = {
  dirsScanned: number;
  activeFiles: number;
  matchedFiles: number;
};

export type ProviderBillingInfo = {
  mode: 'subscription' | 'api-gateway' | 'api';
  reason: string;
};

export type WorkspaceSnapshot = {
  workspaceRoot: string | null;
  workspaceName: string | null;
  branch: string | null;
  tree: TreeNode[];
  treeMeta?: TreeScanMeta;
  statuses: Record<string, FileStatusEntry>;
  fileStatuses?: FileStatusEntry[];
  gitChanges: Record<string, GitFileChange>;
  pinnedFiles: FileStatusEntry[];
  lastModifiedFile: string | null;
  agents: AgentInfo[];
  commands: CommandWindowEntry[];
  tokenMetrics: TokenMetrics;
  timeline: TimelineEvent[];
  settings: PluginSettings;
  codexDiagnostics?: CodexDiagnostics;
  providerBilling?: Record<string, ProviderBillingInfo>;
  updateInfo?: UpdateInfo | null;
  syncing?: boolean;
  coreUnavailable?: { binPath: string; error: string };
};

export type DeltaPanelEvent = {
  statuses: Record<string, FileStatusEntry>;
  fileStatuses?: FileStatusEntry[];
  gitChanges?: Record<string, GitFileChange>;
  pinnedFiles: FileStatusEntry[];
  lastModifiedFile: string | null;
  agents: AgentInfo[];
  commands: CommandWindowEntry[];
  tokenMetrics: TokenMetrics;
  timeline: TimelineEvent[];
  codexDiagnostics?: CodexDiagnostics;
  treeChanged?: boolean;
  tree?: TreeNode[];
  treeMeta?: TreeScanMeta;
  updateInfo?: UpdateInfo | null;
  needsSnapshot?: boolean;
};

declare module 'orca' {
  interface PluginRequests {
    ping: {
      input: undefined;
      output: { ok: boolean; workspaceRoot: string | null };
    };
    getSnapshot: {
      input: undefined;
      output: WorkspaceSnapshot;
    };
    refreshTree: {
      input: undefined;
      output: { tree: TreeNode[]; treeMeta: TreeScanMeta };
    };
    expandDir: {
      input: { relPath: string };
      output: { relPath: string; children: TreeNode[]; error?: string };
    };
    expandDirs: {
      input: { dirs: string[] };
      output: { dirs: Record<string, TreeNode[]>; error?: string };
    };
    getFileDiff: {
      input: { relPath: string; mode: 'focused' | 'full' };
      output: DiffPayload;
    };
    revealMaskedFile: {
      input: { relPath: string };
      output: { ok: boolean };
    };
    updateSettings: {
      input: Partial<PluginSettings>;
      output: PluginSettings;
    };
    clearCompletedCommands: {
      input: undefined;
      output: { ok: boolean };
    };
    openInEditor: {
      input: { path: string };
      output: { opened: boolean; error?: string };
    };
    revertFile: {
      input: { path: string };
      output: { reverted: boolean; error?: string };
    };
    revealInFolder: {
      input: { path: string };
      output: { ok: boolean; error?: string };
    };
    getUsageSummary: {
      input: undefined;
      output: UsageSummaryPayload | null;
    };
    queryActivityLogs: {
      input: {
        project?: string;
        sessionId?: string;
        query?: string;
        cursorTs?: number;
        cursorId?: number;
        limit?: number;
      };
      output: ActivityLogsPage;
    };
    switchDataDir: {
      input: { dataDir: string; migrate: boolean };
      output: { ok: boolean; dataDir: string; warning?: string | null; error?: string };
    };
    listWorkspaces: {
      input: undefined;
      output: WorkspaceSummary[];
    };
    selectWorkspace: {
      input: { workspaceId: string };
      output: WorkspaceSnapshot;
    };
    resyncWorkspace: {
      input: undefined;
      output: WorkspaceSnapshot;
    };
    restartCore: {
      input: undefined;
      output: { ok: boolean; snapshot?: WorkspaceSnapshot };
    };
    clearLocalData: {
      input: { scope: 'project' | 'all' };
      output: { ok: boolean; snapshot?: WorkspaceSnapshot; error?: string };
    };
    getAccessKeyStatus: {
      input: undefined;
      output: AccessKeyStatus;
    };
    setAccessKey: {
      input: { key: string | null };
      output: AccessKeyStatus;
    };
    installUpdate: {
      input: { version?: string; key?: string };
      output: InstallUpdateResult;
    };
  }

  interface PluginPanelEvents {
    'state:delta': DeltaPanelEvent;
    'workspace:switched': WorkspaceSnapshot;
  }
}

import type {
  ActivityLogsPage,
  DeltaPanelEvent,
  DiffPayload,
  FileRefsPayload,
  PluginSettings,
  RefFileSearchResult,
  TreeNode,
  TreeScanMeta,
  UsageSummaryPayload,
  WorkspaceSnapshot,
} from '../shared/types.ts';

export type TransportClient = {
  getSnapshot(): Promise<WorkspaceSnapshot>;
  refreshTree(): Promise<{ tree: TreeNode[]; treeMeta: TreeScanMeta }>;
  expandDir(relPath: string): Promise<{ relPath: string; children: TreeNode[]; error?: string }>;
  expandDirs(dirs: string[]): Promise<{ dirs: Record<string, TreeNode[]>; error?: string }>;
  getFileDiff(relPath: string, mode: 'focused' | 'full'): Promise<DiffPayload>;
  getFileRefs(relPath: string): Promise<FileRefsPayload>;
  searchRefFiles(query: string, limit?: number): Promise<RefFileSearchResult>;
  revealMaskedFile(relPath: string): Promise<void>;
  clearCompletedCommands(): Promise<void>;
  updateSettings(partial: Partial<PluginSettings>): Promise<PluginSettings>;
  openInEditor(relPath: string): Promise<{ opened: boolean; error?: string }>;
  revertFile(relPath: string): Promise<{ reverted: boolean; error?: string }>;
  revealInFolder(relPath: string): Promise<{ ok: boolean; error?: string }>;
  getUsageSummary(): Promise<UsageSummaryPayload | null>;
  queryActivityLogs(input?: {
    project?: string;
    sessionId?: string;
    query?: string;
    cursorTs?: number;
    cursorId?: number;
    limit?: number;
  }): Promise<ActivityLogsPage>;
  switchDataDir(dataDir: string, migrate: boolean): Promise<{
    ok: boolean;
    dataDir: string;
    warning?: string | null;
    error?: string;
  }>;
  onDelta(handler: (delta: DeltaPanelEvent) => void): () => void;
  onWorkspaceSwitched(handler: (snap: WorkspaceSnapshot) => void): () => void;
  onTheme(handler: (colorScheme: 'dark' | 'light') => void): () => void;
};

class OrcaTransport implements TransportClient {
  getSnapshot(): Promise<WorkspaceSnapshot> {
    return window.orca.plugin.request('getSnapshot');
  }

  refreshTree(): Promise<{ tree: TreeNode[]; treeMeta: TreeScanMeta }> {
    return window.orca.plugin.request('refreshTree');
  }

  expandDir(relPath: string): Promise<{ relPath: string; children: TreeNode[]; error?: string }> {
    return window.orca.plugin.request('expandDir', { relPath });
  }

  expandDirs(dirs: string[]): Promise<{ dirs: Record<string, TreeNode[]>; error?: string }> {
    return window.orca.plugin.request('expandDirs', { dirs });
  }

  getFileDiff(relPath: string, mode: 'focused' | 'full'): Promise<DiffPayload> {
    return window.orca.plugin.request('getFileDiff', { relPath, mode });
  }

  getFileRefs(relPath: string): Promise<FileRefsPayload> {
    return window.orca.plugin.request('getFileRefs', { relPath });
  }

  searchRefFiles(query: string, limit?: number): Promise<RefFileSearchResult> {
    return window.orca.plugin.request('searchRefFiles', { query, limit });
  }

  async revealMaskedFile(relPath: string): Promise<void> {
    await window.orca.plugin.request('revealMaskedFile', { relPath });
  }

  async clearCompletedCommands(): Promise<void> {
    await window.orca.plugin.request('clearCompletedCommands');
  }

  updateSettings(partial: Partial<PluginSettings>): Promise<PluginSettings> {
    return window.orca.plugin.request('updateSettings', partial);
  }

  openInEditor(relPath: string): Promise<{ opened: boolean; error?: string }> {
    return window.orca.plugin.request('openInEditor', { path: relPath });
  }

  revertFile(relPath: string): Promise<{ reverted: boolean; error?: string }> {
    return window.orca.plugin.request('revertFile', { path: relPath });
  }

  revealInFolder(relPath: string): Promise<{ ok: boolean; error?: string }> {
    return window.orca.plugin.request('revealInFolder', { path: relPath });
  }

  getUsageSummary(): Promise<UsageSummaryPayload | null> {
    return window.orca.plugin.request('getUsageSummary');
  }

  queryActivityLogs(input: {
    project?: string;
    sessionId?: string;
    query?: string;
    cursorTs?: number;
    cursorId?: number;
    limit?: number;
  } = {}): Promise<ActivityLogsPage> {
    return window.orca.plugin.request('queryActivityLogs', input);
  }

  switchDataDir(dataDir: string, migrate: boolean): Promise<{
    ok: boolean;
    dataDir: string;
    warning?: string | null;
    error?: string;
  }> {
    return window.orca.plugin.request('switchDataDir', { dataDir, migrate });
  }

  onDelta(handler: (delta: DeltaPanelEvent) => void): () => void {
    const sub = window.orca.plugin.on('state:delta', handler);
    return () => sub.dispose();
  }

  onWorkspaceSwitched(handler: (snap: WorkspaceSnapshot) => void): () => void {
    const sub = window.orca.plugin.on('workspace:switched', handler);
    return () => sub.dispose();
  }

  onTheme(handler: (colorScheme: 'dark' | 'light') => void): () => void {
    const sub = window.orca.on('theme', (t) => handler(t.colorScheme));
    return () => sub.dispose();
  }
}

export function createTransport(): TransportClient {
  return new OrcaTransport();
}

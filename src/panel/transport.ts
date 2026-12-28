import type {
  DeltaPanelEvent,
  PluginSettings,
  TreeNode,
  TreeScanMeta,
  WorkspaceSnapshot,
  WorkspaceSummary,
} from '../shared/types.ts';

export type TransportClient = {
  getSnapshot(): Promise<WorkspaceSnapshot>;
  refreshTree(): Promise<{ tree: TreeNode[]; treeMeta: TreeScanMeta }>;
  expandDir(relPath: string): Promise<{ relPath: string; children: TreeNode[]; error?: string }>;
  expandDirs(dirs: string[]): Promise<{ dirs: Record<string, TreeNode[]>; error?: string }>;
  updateSettings(partial: Partial<PluginSettings>): Promise<PluginSettings>;
  openInEditor(relPath: string): Promise<{ opened: boolean; error?: string }>;
  revertFile(relPath: string): Promise<{ reverted: boolean; error?: string }>;
  revealInFolder(relPath: string): Promise<{ ok: boolean; error?: string }>;
  listWorkspaces(): Promise<WorkspaceSummary[]>;
  selectWorkspace(workspaceId: string): Promise<WorkspaceSnapshot>;
  restartCore(): Promise<{ ok: boolean; snapshot?: WorkspaceSnapshot }>;
  onDelta(handler: (delta: DeltaPanelEvent) => void): () => void;
  onWorkspaceSwitched(handler: (snap: WorkspaceSnapshot) => void): () => void;
  onTheme(handler: (colorScheme: 'dark' | 'light') => void): () => void;
};

const MAX_CONCURRENT_REQUESTS = 4;
const BASE_RATE_LIMIT_COOLDOWN_MS = 1_500;
const MAX_RATE_LIMIT_COOLDOWN_MS = 6_000;
const DEFAULT_RATE_LIMIT_RETRIES = 2;

export function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /too many requests|rate.?limit|\b429\b/i.test(msg);
}

type Requester = <K extends keyof import('orca').PluginRequests>(
  method: K,
  ...args: unknown[]
) => Promise<unknown>;

type QueueTask = {
  run: () => void;
};

type RequestOptions = {
  dedupKey?: string;
  maxRetries?: number;
};

export class OrcaTransport implements TransportClient {
  private readonly inFlightByKey = new Map<string, Promise<unknown>>();
  private readonly queue: QueueTask[] = [];
  private activeCount = 0;
  private rateLimitedUntil = 0;
  private consecutiveRateLimits = 0;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly requester: Requester = (method, ...args) =>
      (window.orca.plugin.request as (...a: unknown[]) => Promise<unknown>)(method, ...args)
  ) {}

  private scheduleDrain(delayMs = 0): void {
    if (this.drainTimer) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.drainQueue();
    }, Math.max(0, delayMs));
  }

  private drainQueue(): void {
    while (this.activeCount < MAX_CONCURRENT_REQUESTS && this.queue.length > 0) {
      const waitMs = this.rateLimitedUntil - Date.now();
      if (waitMs > 0) {
        this.scheduleDrain(waitMs);
        return;
      }
      const next = this.queue.shift();
      if (!next) return;
      this.activeCount += 1;
      next.run();
    }
  }

  private enqueueAttempt<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        run: () => {
          void fn()
            .then(resolve, reject)
            .finally(() => {
              this.activeCount = Math.max(0, this.activeCount - 1);
              this.drainQueue();
            });
        },
      });
      this.drainQueue();
    });
  }

  private async requestWithBackoff<T>(
    method: keyof import('orca').PluginRequests,
    payload: unknown,
    maxRetries: number
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res =
          payload === undefined
            ? await this.enqueueAttempt(() => this.requester(method))
            : await this.enqueueAttempt(() => this.requester(method, payload));
        this.consecutiveRateLimits = 0;
        return res as T;
      } catch (err) {
        if (!isRateLimitError(err) || attempt >= maxRetries) {
          throw err;
        }
        this.consecutiveRateLimits = Math.min(4, this.consecutiveRateLimits + 1);
        const cooldown = Math.min(
          MAX_RATE_LIMIT_COOLDOWN_MS,
          BASE_RATE_LIMIT_COOLDOWN_MS * Math.pow(2, this.consecutiveRateLimits - 1)
        );
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + cooldown);
      }
    }
  }

  private request<T>(
    method: keyof import('orca').PluginRequests,
    payload?: unknown,
    opts: RequestOptions = {}
  ): Promise<T> {
    const maxRetries = opts.maxRetries ?? DEFAULT_RATE_LIMIT_RETRIES;
    if (opts.dedupKey) {
      const existing = this.inFlightByKey.get(opts.dedupKey);
      if (existing) return existing as Promise<T>;
      const promise = this.requestWithBackoff<T>(method, payload, maxRetries).finally(() => {
        this.inFlightByKey.delete(opts.dedupKey!);
      });
      this.inFlightByKey.set(opts.dedupKey, promise);
      return promise;
    }
    return this.requestWithBackoff<T>(method, payload, maxRetries);
  }

  getSnapshot(): Promise<WorkspaceSnapshot> {
    return this.request('getSnapshot', undefined, { dedupKey: 'getSnapshot' });
  }

  refreshTree(): Promise<{ tree: TreeNode[]; treeMeta: TreeScanMeta }> {
    return this.request('refreshTree', undefined, { dedupKey: 'refreshTree' });
  }

  expandDir(relPath: string): Promise<{ relPath: string; children: TreeNode[]; error?: string }> {
    return this.request('expandDir', { relPath });
  }

  expandDirs(dirs: string[]): Promise<{ dirs: Record<string, TreeNode[]>; error?: string }> {
    return this.request('expandDirs', { dirs });
  }

  updateSettings(partial: Partial<PluginSettings>): Promise<PluginSettings> {
    return this.request('updateSettings', partial);
  }

  openInEditor(relPath: string): Promise<{ opened: boolean; error?: string }> {
    return this.request('openInEditor', { path: relPath });
  }

  revertFile(relPath: string): Promise<{ reverted: boolean; error?: string }> {
    return this.request('revertFile', { path: relPath });
  }

  revealInFolder(relPath: string): Promise<{ ok: boolean; error?: string }> {
    return this.request('revealInFolder', { path: relPath });
  }

  listWorkspaces(): Promise<WorkspaceSummary[]> {
    return this.request('listWorkspaces', undefined, { dedupKey: 'listWorkspaces' });
  }

  selectWorkspace(workspaceId: string): Promise<WorkspaceSnapshot> {
    return this.request('selectWorkspace', { workspaceId });
  }

  restartCore(): Promise<{ ok: boolean; snapshot?: WorkspaceSnapshot }> {
    return this.request('restartCore');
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

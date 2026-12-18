import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export type CoreEventHandler = (event: string, data: unknown) => void;

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function resolveCoreBinaryPath(pluginRoot: string): string {
  const override = process.env.ALE_CORE_PATH;
  if (override && override.trim().length > 0) return override;
  const binName = process.platform === 'win32' ? 'ale-core.exe' : 'ale-core';
  const distBin = path.join(pluginRoot, 'dist', 'bin', binName);
  if (fs.existsSync(distBin)) return distBin;
  return path.join(pluginRoot, 'bin', binName);
}

export class CoreClient {
  private child: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private ready = false;
  private stopping = false;
  private crashCount = 0;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly eventHandlers = new Set<CoreEventHandler>();
  private startPromise: Promise<boolean> | null = null;
  private readySince = 0;
  private onRestart?: () => void | Promise<void>;

  constructor(private readonly pluginRoot: string) {}

  setOnRestart(cb: () => void | Promise<void>): void {
    this.onRestart = cb;
  }

  isReady(): boolean {
    return this.ready && this.child !== null;
  }

  onEvent(handler: CoreEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  async start(): Promise<boolean> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<boolean> {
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

  private async spawnAndHandshake(binPath: string): Promise<boolean> {
    this.cleanupChild();
    try {
      const child = spawn(binPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;

      if (!child.stdout || !child.stdin) {
        this.cleanupChild();
        return false;
      }

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl = rl;
      rl.on('line', (line) => this.handleLine(line));

      child.stderr?.on('data', () => {
        // Diagnostics go to stderr; keep pipe drained
      });
      const swallow = () => {
        this.ready = false;
      };
      child.stdin.on('error', swallow);
      child.stdout.on('error', swallow);
      child.stderr?.on('error', swallow);

      child.on('exit', () => {
        const wasReady = this.ready;
        this.ready = false;
        this.rejectAllPending(new Error('ale-core exited'));
        this.cleanupChild();

        if (wasReady && this.readySince > 0 && Date.now() - this.readySince > 60_000) {
          this.crashCount = 0;
        }
        if (!this.stopping && wasReady && this.crashCount < 3 && !this.startPromise) {
          this.crashCount += 1;
          this.startPromise = this.spawnAndHandshake(binPath)
            .then((restarted) => {
              this.ready = restarted;
              if (restarted) {
                this.readySince = Date.now();
                void this.onRestart?.();
              }
              return restarted;
            })
            .finally(() => {
              this.startPromise = null;
            });
        }
      });

      child.on('error', () => {
        this.ready = false;
        this.rejectAllPending(new Error('ale-core spawn error'));
      });

      const res = await this.request<{ version?: string }>('ping', {}, 2000);
      return Boolean(res && typeof res.version === 'string');
    } catch {
      this.cleanupChild();
      return false;
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: {
      id?: number;
      ok?: boolean;
      data?: unknown;
      error?: string;
      event?: string;
    };
    try {
      parsed = JSON.parse(trimmed) as typeof parsed;
    } catch {
      // Malformed sidecar output; the pending request (if any) times out.
      return;
    }

    if (typeof parsed.id === 'number') {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.ok) {
        entry.resolve(parsed.data);
      } else {
        entry.reject(new Error(parsed.error ?? 'ale-core request failed'));
      }
      return;
    }

    if (typeof parsed.event === 'string') {
      for (const handler of this.eventHandlers) {
        try {
          handler(parsed.event, parsed.data);
        } catch {
          // Keep other listeners healthy
        }
      }
    }
  }

  request<T = unknown>(
    cmd: string,
    args: Record<string, unknown> = {},
    timeoutMs = 5000
  ): Promise<T> {
    const child = this.child;
    if (!child || !child.stdin || child.killed) {
      return Promise.reject(new Error('ale-core not running'));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ale-core timeout for ${cmd}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        child.stdin!.write(`${JSON.stringify({ id, cmd, args })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private cleanupChild(): void {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.child) {
      const old = this.child;
      old.removeAllListeners();
      old.on('error', () => {});
      old.stdin?.on('error', () => {});
      try {
        if (!old.killed && old.exitCode === null) old.kill();
      } catch {
        // already exited
      }
      this.child = null;
    }
  }

  stop(): void {
    this.stopping = true;
    this.ready = false;
    this.rejectAllPending(new Error('ale-core stopped'));
    const child = this.child;
    if (!child) return;

    try {
      child.stdin?.end();
    } catch {
      // Ignore closed pipe
    }

    const killTimer = setTimeout(() => {
      try {
        if (!child.killed) child.kill();
      } catch {
        // Ignore already-exited child
      }
    }, 1000);
    child.once('exit', () => clearTimeout(killTimer));
  }
}

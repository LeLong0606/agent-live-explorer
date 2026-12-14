import type {
  FileActivityState,
  FileStatusEntry,
  NormalizedToolEvent,
  PluginSettings,
} from '../shared/types.ts';
import { DEFAULT_PLUGIN_SETTINGS } from '../shared/types.ts';
import { isGuardedPath, isSecretPath } from './path-utils.ts';

export type StateMachineOptions = {
  minDisplayMs?: number;
  readDisplayMs?: number;
  decayMs?: number;
  safetyTimeoutMs?: number;
  maxPinned?: number;
  settings?: PluginSettings;
  onChange?: (changedRelPaths: string[]) => void;
};

type Timers = {
  decayTimer?: ReturnType<typeof setTimeout>;
  safetyTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
};

const PRIORITY: Record<FileActivityState, number> = {
  deleting: 5,
  creating: 4,
  writing: 3,
  reading: 2,
  recently_modified: 1,
  idle: 0,
};

export class FileStateMachine {
  private readonly minDisplayMs: number;
  private readonly readDisplayMs: number;
  private readonly decayMs: number;
  private readonly safetyTimeoutMs: number;
  private readonly maxPinned: number;
  private settings: PluginSettings;
  private readonly entries = new Map<string, FileStatusEntry>();
  private readonly timers = new Map<string, Timers>();
  private lastModifiedFile: string | null = null;
  private readonly onChange?: (changedRelPaths: string[]) => void;

  constructor(options: StateMachineOptions = {}) {
    this.minDisplayMs = options.minDisplayMs ?? 1200;
    this.readDisplayMs = options.readDisplayMs ?? 6000;
    this.decayMs = options.decayMs ?? 3000;
    this.safetyTimeoutMs = options.safetyTimeoutMs ?? 15000;
    this.maxPinned = options.maxPinned ?? 8;
    this.settings = options.settings ?? { ...DEFAULT_PLUGIN_SETTINGS };
    this.onChange = options.onChange;
  }

  static keyOf(rootConvId: string | undefined, relPath: string): string {
    return `${rootConvId ?? '__fs__'}::${relPath}`;
  }

  updateSettings(next: PluginSettings): void {
    this.settings = next;
    const changed: string[] = [];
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

  applyEvent(ev: NormalizedToolEvent): void {
    const relPath = ev.relPath;
    const now = ev.timestamp || Date.now();
    const key = FileStateMachine.keyOf(ev.rootConvId, relPath);
    const existing = this.entries.get(key);

    const entry: FileStatusEntry = existing ?? {
      relPath,
      state: 'idle',
      isGuarded: isGuardedPath(relPath, this.settings.guardedPaths),
      isSecret: isSecretPath(relPath),
      lastToolName: ev.toolName,
      lastSource: ev.source,
      updatedAt: now,
      startedAt: now,
    };

    entry.lastToolName = ev.toolName;
    entry.lastSource = ev.source;
    entry.updatedAt = now;
    entry.isGuarded = isGuardedPath(relPath, this.settings.guardedPaths);
    entry.isSecret = isSecretPath(relPath);
    if (ev.agentId !== undefined) entry.agentId = ev.agentId;
    if (ev.agentRole !== undefined) entry.agentRole = ev.agentRole;
    if (ev.agentModel !== undefined) entry.agentModel = ev.agentModel;
    if (ev.agentColor !== undefined) entry.agentColor = ev.agentColor;
    if (ev.provider !== undefined) entry.provider = ev.provider;
    if (ev.rootConvId !== undefined) entry.rootConvId = ev.rootConvId;

    if (ev.kind === 'tool_start') {
      this.clearTimers(key);
      entry.state = ev.action;
      entry.startedAt = now;
      this.entries.set(key, entry);

      // Update lastModifiedFile ONLY for write/create, NEVER for read
      if (ev.action === 'writing' || ev.action === 'creating') {
        this.lastModifiedFile = relPath;
      }

      this.scheduleSafetyTimeout(key);
      this.onChange?.([relPath]);
      return;
    }

    if (ev.kind === 'tool_end') {
      const elapsed = now - entry.startedAt;
      const isMutating = ev.action === 'writing' || ev.action === 'creating';
      if (isMutating) {
        this.lastModifiedFile = relPath;
      }

      if (entry.state === 'idle') {
        // Synthetic start if we missed tool_start (e.g. transcript DONE-only flush)
        entry.state = ev.action;
        entry.startedAt = now;
        this.entries.set(key, entry);
        this.onChange?.([relPath]);
      }

      const targetDisplayMs =
        ev.action === 'deleting'
          ? this.decayMs
          : isMutating
            ? this.minDisplayMs
            : this.readDisplayMs;
      const remainingMin = Math.max(0, targetDisplayMs - elapsed);
      this.clearTimers(key);
      const t = this.getOrCreateTimers(key);
      t.decayTimer = setTimeout(() => {
        if (isMutating) {
          this.transitionTo(key, 'recently_modified');
          this.scheduleIdleAfterDecay(key);
        } else {
          this.transitionTo(key, 'idle');
        }
      }, remainingMin);
      this.scheduleSafetyTimeout(key);
      return;
    }

    // fs_change fallback
    if (ev.kind === 'fs_change') {
      if (ev.action === 'deleting') {
        this.clearTimers(key);
        entry.state = 'deleting';
        entry.startedAt = now;
        this.entries.set(key, entry);
        this.scheduleIdleAfterDecay(key);
        this.scheduleSafetyTimeout(key);
        this.onChange?.([relPath]);
        return;
      }
      this.lastModifiedFile = relPath;
      // Do not clobber an active writing/creating spinner that started recently
      if (
        (entry.state === 'writing' || entry.state === 'creating') &&
        now - entry.startedAt < this.minDisplayMs
      ) {
        return;
      }
      this.clearTimers(key);
      entry.state = ev.action === 'creating' ? 'creating' : 'recently_modified';
      if (entry.state === 'creating') {
        entry.startedAt = now;
        this.entries.set(key, entry);
        const t = this.getOrCreateTimers(key);
        t.decayTimer = setTimeout(() => {
          this.transitionTo(key, 'recently_modified');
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

  private transitionTo(key: string, nextState: FileActivityState): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.state = nextState;
    entry.updatedAt = Date.now();
    if (nextState === 'idle') {
      this.clearTimers(key);
    }
    this.onChange?.([entry.relPath]);
  }

  private scheduleIdleAfterDecay(key: string): void {
    const t = this.getOrCreateTimers(key);
    if (t.idleTimer) clearTimeout(t.idleTimer);
    t.idleTimer = setTimeout(() => {
      this.transitionTo(key, 'idle');
    }, this.decayMs);
  }

  private scheduleSafetyTimeout(key: string): void {
    const t = this.getOrCreateTimers(key);
    if (t.safetyTimer) clearTimeout(t.safetyTimer);
    t.safetyTimer = setTimeout(() => {
      this.transitionTo(key, 'idle');
    }, this.safetyTimeoutMs);
  }

  private getOrCreateTimers(key: string): Timers {
    let t = this.timers.get(key);
    if (!t) {
      t = {};
      this.timers.set(key, t);
    }
    return t;
  }

  private clearTimers(key: string): void {
    const t = this.timers.get(key);
    if (!t) return;
    if (t.decayTimer) clearTimeout(t.decayTimer);
    if (t.safetyTimer) clearTimeout(t.safetyTimer);
    if (t.idleTimer) clearTimeout(t.idleTimer);
    this.timers.delete(key);
  }

  /** One entry per relPath (most recently updated owner wins) for legacy/global consumers. */
  getStatuses(): Record<string, FileStatusEntry> {
    const out: Record<string, FileStatusEntry> = {};
    for (const v of this.entries.values()) {
      if (v.state === 'idle') continue;
      const prev = out[v.relPath];
      if (!prev || v.updatedAt >= prev.updatedAt) out[v.relPath] = { ...v };
    }
    return out;
  }

  /** All non-idle entries including per-conversation owners (for panel-side filtering). */
  getStatusEntries(): FileStatusEntry[] {
    return Array.from(this.entries.values())
      .filter((e) => e.state !== 'idle')
      .map((e) => ({ ...e }));
  }

  getPinnedFiles(): FileStatusEntry[] {
    return Array.from(this.entries.values())
      .filter((e) => e.state !== 'idle')
      .sort((a, b) => {
        const pDiff = PRIORITY[b.state] - PRIORITY[a.state];
        if (pDiff !== 0) return pDiff;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, this.maxPinned)
      .map((e) => ({ ...e }));
  }

  getLastModifiedFile(): string | null {
    return this.lastModifiedFile;
  }

  reset(): void {
    for (const k of Array.from(this.timers.keys())) {
      this.clearTimers(k);
    }
    this.entries.clear();
    this.lastModifiedFile = null;
  }

  dispose(): void {
    this.reset();
  }
}

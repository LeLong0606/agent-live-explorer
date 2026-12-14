import type { AgentInfo, CommandWindowEntry } from '../shared/types.ts';

const MAX_COMMANDS = 25;
const MAX_OUTPUT_LINES = 60;
const MAX_OUTPUT_BYTES = 4096;

export function redactSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(
      /(\b(?:API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
      '$1[REDACTED]'
    );
}

export function truncateOutput(
  text: string,
  maxLines = MAX_OUTPUT_LINES,
  maxBytes = MAX_OUTPUT_BYTES
): string {
  const lines = text.split(/\r?\n/);
  const slicedLines = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  let joined = slicedLines.join('\n');
  if (Buffer.byteLength(joined, 'utf8') > maxBytes) {
    joined = Buffer.from(joined, 'utf8').subarray(-maxBytes).toString('utf8');
  }
  return joined;
}

export class CommandStore {
  private readonly commands = new Map<string, CommandWindowEntry>();
  private readonly safetyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private seq = 0;

  constructor(
    private readonly safetyTimeoutMs = 30000,
    private readonly onChange?: () => void,
    private readonly onPersist?: (entry: CommandWindowEntry) => void
  ) {}

  startCommand(params: {
    agent: AgentInfo;
    commandLine: string;
    toolSummary: string;
  }): CommandWindowEntry {
    const id = `cmd-${++this.seq}-${Date.now()}`;
    const entry: CommandWindowEntry = {
      id,
      ...(params.agent.rootConvId ? { rootConvId: params.agent.rootConvId } : {}),
      agentId: params.agent.id,
      agentRole: params.agent.role,
      ...(params.agent.model ? { agentModel: params.agent.model } : {}),
      agentColor: params.agent.color,
      commandLine: redactSecrets(params.commandLine),
      toolSummary: params.toolSummary || 'PowerShell command',
      status: 'running',
      exitCode: null,
      outputPreview: '',
      startedAt: Date.now(),
      finishedAt: null,
    };

    this.commands.set(id, entry);
    this.trimToMax();

    const timer = setTimeout(() => {
      this.safetyTimers.delete(id);
      const cur = this.commands.get(id);
      if (cur && cur.status === 'running') {
        cur.status = 'done';
        cur.finishedAt = Date.now();
        this.onChange?.();
      }
    }, this.safetyTimeoutMs);
    this.safetyTimers.set(id, timer);

    this.onChange?.();
    this.onPersist?.({ ...entry });
    return { ...entry };
  }

  completeCommand(id: string, rawOutput: string, explicitExitCode?: number): void {
    const entry = this.commands.get(id);
    if (!entry) return;

    const timer = this.safetyTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.safetyTimers.delete(id);
    }

    const exitMatch = rawOutput.match(/Command exited with code\s+(-?\d+)/i);
    const exitCode =
      typeof explicitExitCode === 'number'
        ? explicitExitCode
        : exitMatch
          ? Number(exitMatch[1])
          : 0;

    entry.exitCode = exitCode;
    entry.status = exitCode === 0 ? 'done' : 'error';
    entry.outputPreview = truncateOutput(redactSecrets(rawOutput));
    entry.finishedAt = Date.now();
    this.onChange?.();
    this.onPersist?.({ ...entry });
  }

  clearCompleted(): void {
    let changed = false;
    for (const [id, entry] of this.commands.entries()) {
      if (entry.status !== 'running') {
        this.commands.delete(id);
        changed = true;
      }
    }
    if (changed) this.onChange?.();
  }

  hydrateCommands(entries: CommandWindowEntry[]): void {
    let changed = false;
    for (const raw of entries) {
      if (this.commands.has(raw.id)) continue;
      this.commands.set(raw.id, {
        ...raw,
        status: raw.status === 'running' ? 'done' : raw.status,
        finishedAt: raw.finishedAt ?? raw.startedAt,
      });
      changed = true;
    }
    this.trimToMax();
    if (changed) this.onChange?.();
  }

  getCommands(): CommandWindowEntry[] {
    return Array.from(this.commands.values())
      .map((c) => ({ ...c }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  private trimToMax(): void {
    // Per-conversation cap so a noisy chat cannot evict another chat's history
    const counts = new Map<string, number>();
    const toDelete: string[] = [];
    const newestFirst = Array.from(this.commands.entries()).reverse();
    for (const [key, entry] of newestFirst) {
      const rootKey = entry.rootConvId ?? '__none__';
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

  reset(): void {
    for (const t of this.safetyTimers.values()) clearTimeout(t);
    this.safetyTimers.clear();
    this.commands.clear();
  }

  dispose(): void {
    this.reset();
  }
}

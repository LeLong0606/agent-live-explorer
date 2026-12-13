import { describe, expect, it } from 'vitest';
import { CommandStore, redactSecrets, truncateOutput } from '../../src/worker/command-store.ts';
import type { AgentInfo } from '../../src/shared/types.ts';

const MAIN_AGENT: AgentInfo = {
  id: 'main-1',
  role: 'Main Agent',
  typeName: 'main',
  color: '#f59e0b',
  isMain: true,
  status: 'working',
  lastActivityAt: Date.now(),
  startedAt: Date.now(),
  inputTokens: 0,
  contextTokens: 0,
  latestCacheReadTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  turns: 0,
  filesTouched: 0,
};

describe('CommandStore', () => {
  it('redacts tokens/secrets in command lines and output', () => {
    expect(redactSecrets('curl -H "Authorization: Bearer abc.def.123"')).toBe(
      'curl -H "Authorization: Bearer [REDACTED]"'
    );
    expect(redactSecrets('API_KEY="my-secret-value" npm test')).toBe(
      'API_KEY=[REDACTED] npm test'
    );
  });

  it('truncates output to last 60 lines', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    const truncated = truncateOutput(lines, 60, 10000);
    const split = truncated.split('\n');
    expect(split).toHaveLength(60);
    expect(split[0]).toBe('line 41');
    expect(split[59]).toBe('line 100');
  });

  it('tracks startCommand and completeCommand with exit code parsing', () => {
    const store = new CommandStore();
    const entry = store.startCommand({
      agent: MAIN_AGENT,
      commandLine: 'npm run test',
      toolSummary: 'Run unit tests',
    });
    expect(entry.status).toBe('running');

    store.completeCommand(entry.id, 'Command exited with code 0.\n\nAll 16 tests passed.');
    const list = store.getCommands();
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe('done');
    expect(list[0].exitCode).toBe(0);
    expect(list[0].outputPreview).toContain('All 16 tests passed.');
  });
});

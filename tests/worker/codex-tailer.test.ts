import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedToolEvent } from '../../src/shared/types.ts';
import { CodexTailer, parseApplyPatchActions } from '../../src/worker/adapters/codex-tailer.ts';
import { CommandStore } from '../../src/worker/command-store.ts';
import { SubagentRegistry } from '../../src/worker/subagent-registry.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-tailer-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('CodexTailer', () => {
  it('parses Codex apply_patch Add, Update, Delete, and Move directives cleanly', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new-feature.ts',
      '+export const x = 1;',
      '*** Update File: src/panel/App.tsx',
      '*** Move to: src/panel/RootApp.tsx',
      '@@ -1 +1 @@',
      '*** Delete File: src/deprecated.ts',
      '*** End Patch',
    ].join('\n');

    expect(parseApplyPatchActions(patch)).toEqual([
      { filePath: 'src/new-feature.ts', action: 'creating' },
      { filePath: 'src/panel/App.tsx', action: 'writing' },
      { filePath: 'src/panel/RootApp.tsx', action: 'creating' },
      { filePath: 'src/deprecated.ts', action: 'deleting' },
    ]);
  });

  it('uses OpenAI token formula (Ctx = input_tokens, NOT double-counting cached_input_tokens) and emits CRUD events', async () => {
    const sessionsDir = await makeTempDir();
    const now = new Date();
    const dayDir = path.join(
      sessionsDir,
      String(now.getUTCFullYear()),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0')
    );
    await fs.mkdir(dayDir, { recursive: true });

    const rollout = path.join(dayDir, 'rollout-2026-12-13T09-00-00-abc123.jsonl');
    await fs.writeFile(
      rollout,
      [
        JSON.stringify({
          timestamp: '2026-12-13T09:00:01Z',
          type: 'session_meta',
          payload: { id: 'abc123', cwd: 'D:\\Workspaces\\Agent Live Explorer' },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T09:00:02Z',
          type: 'turn_context',
          payload: { cwd: 'D:\\Workspaces\\Agent Live Explorer', model: 'gpt-5-codex' },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T09:00:03Z',
          type: 'event_msg',
          payload: { type: 'agent_reasoning', text: 'Applying refactor patch across src/' },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T09:00:04Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 120_000,
                cached_input_tokens: 96_000,
                output_tokens: 1_250,
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T09:00:05Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            call_id: 'call_patch_1',
            name: 'apply_patch',
            input: '*** Begin Patch\n*** Update File: src/shared/types.ts\n*** Delete File: src/old.ts\n*** End Patch',
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const events: NormalizedToolEvent[] = [];
    const reg = new SubagentRegistry();
    const tailer = new CodexTailer({
      sessionsDir,
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      subagentRegistry: reg,
      onEvent: (ev) => events.push(ev),
    });

    await tailer.discoverActiveTranscripts(false);
    await tailer.poll();

    expect(events).toHaveLength(2);
    expect(events[0].relPath).toBe('src/shared/types.ts');
    expect(events[0].action).toBe('writing');
    expect(events[0].provider).toBe('codex');
    expect(events[1].relPath).toBe('src/old.ts');
    expect(events[1].action).toBe('deleting');

    // CRITICAL: OpenAI input_tokens (120k) already includes cached_input_tokens (96k)
    const metrics = reg.getTokenMetrics();
    expect(metrics.contextTokens).toBe(120_000);
    expect(metrics.cacheHitPct).toBe(80);
    expect(metrics.outputTokens).toBe(1_250);
    expect(metrics.activeModel).toBe('gpt-5-codex');
    expect(metrics.activeProvider).toBe('codex');
    expect(reg.getAgents()[0].lastThinking).toContain('Applying refactor patch');
  });

  it('tracks shell_command + function_call_output and ignores sessions from other workspaces', async () => {
    const dir = await makeTempDir();
    const matchFile = path.join(dir, 'rollout-match.jsonl');
    const otherFile = path.join(dir, 'rollout-other.jsonl');

    await fs.writeFile(
      matchFile,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { cwd: 'D:\\Workspaces\\Agent Live Explorer' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call_sh_1',
            name: 'shell_command',
            arguments: JSON.stringify({ command: 'npm run build' }),
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call_sh_1',
            output: 'Exit code: 0\nBuilt successfully',
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    await fs.writeFile(
      otherFile,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { cwd: 'D:\\UnrelatedProject' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 300_000, cached_input_tokens: 200_000 } },
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const reg = new SubagentRegistry();
    const cmdStore = new CommandStore();
    const tailer = new CodexTailer({
      sessionsDir: dir,
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      subagentRegistry: reg,
      commandStore: cmdStore,
      onEvent: () => {},
    });

    tailer.setActiveFileForTest(matchFile, 0);
    await tailer.poll();

    const cmds = cmdStore.getCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0].status).toBe('done');
    expect(cmds[0].exitCode).toBe(0);

    // Other workspace rollout must be ignored
    tailer.setActiveFileForTest(otherFile, 0);
    await tailer.poll();
    expect(reg.getTokenMetrics().contextTokens).toBe(0);
  });

  it('handles missing ~/.codex/sessions directory silently with zero errors', async () => {
    const errors: unknown[] = [];
    const tailer = new CodexTailer({
      sessionsDir: path.join(os.tmpdir(), 'definitely-missing-codex-dir-999999'),
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      onEvent: () => {},
      onError: (err) => errors.push(err),
    });

    await tailer.discoverActiveTranscripts(true);
    await tailer.hydrateForWorkspace('D:\\Workspaces\\Agent Live Explorer');
    await tailer.poll();
    expect(errors).toHaveLength(0);
  });
});

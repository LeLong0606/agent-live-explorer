import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedToolEvent } from '../../src/shared/types.ts';
import { ClaudeCodeTailer } from '../../src/worker/adapters/claude-code-tailer.ts';
import { CommandStore } from '../../src/worker/command-store.ts';
import { SubagentRegistry } from '../../src/worker/subagent-registry.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-tailer-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('ClaudeCodeTailer', () => {
  it('matches workspace via cwd with spaces on Windows and filters out other workspaces', async () => {
    const projectsDir = await makeTempDir();
    const projSlug = path.join(projectsDir, 'D--Workspaces-Agent-Live-Explorer');
    const otherSlug = path.join(projectsDir, 'E--Other-Repo');
    await fs.mkdir(projSlug, { recursive: true });
    await fs.mkdir(otherSlug, { recursive: true });

    const matchFile = path.join(projSlug, 'session-match.jsonl');
    const otherFile = path.join(otherSlug, 'session-other.jsonl');

    await fs.writeFile(
      matchFile,
      JSON.stringify({
        type: 'assistant',
        cwd: 'D:\\Workspaces\\Agent Live Explorer',
        message: {
          id: 'msg_01',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 4000,
            cache_read_input_tokens: 40000,
            cache_creation_input_tokens: 6000,
            output_tokens: 350,
          },
          content: [
            { type: 'thinking', thinking: 'Checking panel layout' },
            {
              type: 'tool_use',
              id: 'toolu_01',
              name: 'Edit',
              input: {
                file_path: 'D:\\Workspaces\\Agent Live Explorer\\src\\panel\\App.tsx',
                old_string: 'old',
                new_string: 'new',
              },
            },
          ],
        },
      }) + '\n',
      'utf8'
    );

    await fs.writeFile(
      otherFile,
      JSON.stringify({
        type: 'assistant',
        cwd: 'E:\\Other Repo',
        message: {
          id: 'msg_99',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 150000, output_tokens: 900 },
          content: [
            {
              type: 'tool_use',
              id: 'toolu_99',
              name: 'Read',
              input: { file_path: 'E:\\Other Repo\\secret.ts' },
            },
          ],
        },
      }) + '\n',
      'utf8'
    );

    const events: NormalizedToolEvent[] = [];
    const reg = new SubagentRegistry();
    const tailer = new ClaudeCodeTailer({
      projectsDir,
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      subagentRegistry: reg,
      onEvent: (ev) => events.push(ev),
    });

    await tailer.discoverActiveTranscripts(false);
    await tailer.poll();

    expect(events).toHaveLength(1);
    expect(events[0].relPath).toBe('src/panel/App.tsx');
    expect(events[0].action).toBe('writing');
    expect(events[0].provider).toBe('claude-code');
    expect(events[0].previewTarget).toBe('old');
    expect(events[0].previewReplacement).toBe('new');

    // Ctx = input(4000) + cache_read(40000) + cache_creation(6000) = 50000
    const metrics = reg.getTokenMetrics();
    expect(metrics.contextTokens).toBe(50_000);
    expect(metrics.cacheHitPct).toBe(80);
    expect(metrics.activeModel).toBe('claude-sonnet-4-6');
    expect(metrics.activeProvider).toBe('claude-code');
    expect(reg.getAgents()).toHaveLength(1);
  });

  it('deduplicates repeated streaming chunks by message.id and tool_use.id', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'sess.jsonl');
    const line = JSON.stringify({
      type: 'assistant',
      cwd: 'D:\\Workspaces\\Agent Live Explorer',
      message: {
        id: 'msg_dup',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 200 },
        content: [
          {
            type: 'tool_use',
            id: 'toolu_same',
            name: 'Write',
            input: { file_path: 'D:\\Workspaces\\Agent Live Explorer\\src\\new.ts', content: 'export {};' },
          },
        ],
      },
    });
    await fs.writeFile(file, line + '\n' + line + '\n', 'utf8');

    const events: NormalizedToolEvent[] = [];
    const reg = new SubagentRegistry();
    const tailer = new ClaudeCodeTailer({
      projectsDir: dir,
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      subagentRegistry: reg,
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(file, 0);
    await tailer.poll();

    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('creating');
    expect(reg.getTokenMetrics().totalTurns).toBe(1);
  });

  it('tracks Bash commands and completes them on matching user tool_result', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'sess-bash.jsonl');
    await fs.writeFile(
      file,
      [
        JSON.stringify({
          type: 'assistant',
          cwd: 'D:\\Workspaces\\Agent Live Explorer',
          message: {
            id: 'msg_b1',
            model: 'claude-sonnet-4-6',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_bash_1',
                name: 'Bash',
                input: { command: 'npm run test', description: 'Run Vitest' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          cwd: 'D:\\Workspaces\\Agent Live Explorer',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_bash_1',
                is_error: false,
                content: 'All 55 tests passed',
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const reg = new SubagentRegistry();
    const cmdStore = new CommandStore();
    const tailer = new ClaudeCodeTailer({
      projectsDir: dir,
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      subagentRegistry: reg,
      commandStore: cmdStore,
      onEvent: () => {},
    });
    tailer.setActiveFileForTest(file, 0);
    await tailer.poll();

    const cmds = cmdStore.getCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0].status).toBe('done');
    expect(cmds[0].exitCode).toBe(0);
    expect(cmds[0].outputPreview).toContain('All 55 tests passed');
  });

  it('handles missing ~/.claude/projects directory silently with zero errors', async () => {
    const errors: unknown[] = [];
    const tailer = new ClaudeCodeTailer({
      projectsDir: path.join(os.tmpdir(), 'definitely-missing-claude-dir-999999'),
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      onEvent: () => {},
      onError: (err) => errors.push(err),
    });

    await tailer.discoverActiveTranscripts(true);
    await tailer.hydrateForWorkspace('D:\\Workspaces\\Agent Live Explorer');
    await tailer.poll();
    expect(errors).toHaveLength(0);
  });

  it('never promotes a Claude Code subagents/*.jsonl file to Main Agent even if discovered first', async () => {
    const projectsDir = await makeTempDir();
    const subDir = path.join(projectsDir, 'D--Workspaces-Agent-Live-Explorer', 'sess-main', 'subagents');
    await fs.mkdir(subDir, { recursive: true });

    const subFile = path.join(subDir, 'agent-sub-1.jsonl');
    await fs.writeFile(
      subFile,
      JSON.stringify({
        type: 'assistant',
        cwd: 'D:\\Workspaces\\Agent Live Explorer',
        message: {
          id: 'msg_sub_1',
          model: 'claude-haiku-4-5',
          usage: { input_tokens: 1500, output_tokens: 100 },
          content: [{ type: 'thinking', thinking: 'Subagent scanning files' }],
        },
      }) + '\n',
      'utf8'
    );

    const reg = new SubagentRegistry();
    const tailer = new ClaudeCodeTailer({
      projectsDir,
      getWorkspaceRoot: () => 'D:\\Workspaces\\Agent Live Explorer',
      subagentRegistry: reg,
      onEvent: () => {},
    });

    await tailer.discoverActiveTranscripts(false);
    await tailer.poll();

    const agents = reg.getAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0].isMain).toBe(false);
    expect(agents[0].provider).toBe('claude-code');
    expect(agents[0].rootConvId).toBe('claude:sess-main');
    expect(agents[0].parentConvId).toBe('claude:sess-main');
  });
});

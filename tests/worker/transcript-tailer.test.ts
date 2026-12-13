import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandStore } from '../../src/worker/command-store.ts';
import { SubagentRegistry } from '../../src/worker/subagent-registry.ts';
import { extractWorkspacePathsFromCommand } from '../../src/worker/adapters/orca-hook-adapter.ts';
import { TranscriptTailer } from '../../src/worker/adapters/transcript-tailer.ts';
import type { NormalizedToolEvent } from '../../src/shared/types.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-tailer-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('TranscriptTailer', () => {
  it('handles partial JSONL lines and filters out cross-workspace paths', async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, 'transcript.jsonl');
    await fs.writeFile(transcript, '', 'utf8');

    const events: NormalizedToolEvent[] = [];
    const tailer = new TranscriptTailer({
      brainDir: dir,
      getWorkspaceRoot: () => 'D:/Workspaces/sample-app',
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(transcript, 0);

    // Write half a line first (no newline)
    const line1 = JSON.stringify({
      step_index: 1,
      status: 'DONE',
      tool_calls: [{ name: 'read_file', args: { Path: 'D:\\Workspaces\\sample-app\\src\\a.ts' } }],
    });
    await fs.appendFile(transcript, line1.slice(0, 25), 'utf8');
    await tailer.poll();
    expect(events).toHaveLength(0);

    // Complete line1 + add cross-workspace line2
    const line2 = JSON.stringify({
      step_index: 2,
      status: 'DONE',
      tool_calls: [{ name: 'edit_file', args: { Path: 'C:\\SecretRepo\\leak.ts' } }],
    });
    await fs.appendFile(transcript, line1.slice(25) + '\n' + line2 + '\n', 'utf8');
    await tailer.poll();

    expect(events).toHaveLength(1);
    expect(events[0].relPath).toBe('src/a.ts');
    expect(events[0].action).toBe('reading');
  });

  it('resolves truncated tool_calls from transcript_full.jsonl', async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, 'transcript.jsonl');
    const transcriptFull = path.join(dir, 'transcript_full.jsonl');

    await fs.writeFile(
      transcript,
      JSON.stringify({
        step_index: 7,
        status: 'DONE',
        truncated_fields: ['tool_calls'],
      }) + '\n',
      'utf8'
    );
    await fs.writeFile(
      transcriptFull,
      JSON.stringify({
        step_index: 7,
        status: 'DONE',
        tool_calls: [
          {
            name: 'edit_file',
            args: {
              Path: 'D:\\Workspaces\\sample-app\\src\\worker\\index.ts',
              Target: 'old',
              Replacement: 'new',
            },
          },
        ],
      }) + '\n',
      'utf8'
    );

    const events: NormalizedToolEvent[] = [];
    const tailer = new TranscriptTailer({
      brainDir: dir,
      getWorkspaceRoot: () => 'D:/Workspaces/sample-app',
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(transcript, 0);
    await tailer.poll();

    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('writing');
    expect(events[0].previewTarget).toBe('old');
    expect(events[0].previewReplacement).toBe('new');
  });

  it('unwraps JSON-encoded Path strings with brackets from real Antigravity transcripts', async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, 'transcript.jsonl');
    const wrappedPath = JSON.stringify(
      'C:\\Users\\dev\\projects\\[demo]sample-app\\game\\script_version.txt'
    );

    await fs.writeFile(
      transcript,
      JSON.stringify({
        step_index: 1,
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: wrappedPath } }],
      }) + '\n',
      'utf8'
    );

    const events: NormalizedToolEvent[] = [];
    const tailer = new TranscriptTailer({
      brainDir: dir,
      getWorkspaceRoot: () => 'C:\\Users\\dev\\projects\\[demo]sample-app',
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(transcript, 0);
    await tailer.poll();

    expect(events).toHaveLength(1);
    expect(events[0].relPath).toBe('game/script_version.txt');
    expect(events[0].action).toBe('reading');
  });

  it('extracts existing workspace file paths from run_command PowerShell Select-String', async () => {
    const ws = await makeTempDir();
    await fs.mkdir(path.join(ws, 'web/src/components'), { recursive: true });
    await fs.mkdir(path.join(ws, 'web/src/lib'), { recursive: true });
    await fs.writeFile(path.join(ws, 'web/src/components/SpeakingPracticeView.tsx'), '', 'utf8');
    await fs.writeFile(path.join(ws, 'web/src/lib/hanzi.ts'), '', 'utf8');

    const cmd =
      'Select-String -Path "web\\\\src\\\\components\\\\SpeakingPracticeView.tsx" -Pattern "setRemainingMs"; Select-String -Path "web/src/lib/hanzi.ts", "web/src/lib/missing.ts" -Pattern "fetch"';

    const extracted = extractWorkspacePathsFromCommand(cmd, ws);
    expect(extracted).toEqual([
      'web/src/components/SpeakingPracticeView.tsx',
      'web/src/lib/hanzi.ts',
    ]);
  });

  it('prevents cross-workspace telemetry bleed and hydrates matching workspace metrics', async () => {
    const brain = await makeTempDir();
    const matchDir = path.join(brain, '11111111-1111-2222-3333-444444444444', '.system_generated', 'logs');
    const otherDir = path.join(brain, '22222222-1111-2222-3333-444444444444', '.system_generated', 'logs');
    await fs.mkdir(matchDir, { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });

    const matchTranscript = path.join(matchDir, 'transcript.jsonl');
    const otherTranscript = path.join(otherDir, 'transcript.jsonl');

    await fs.writeFile(
      matchTranscript,
      JSON.stringify({
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        input_tokens: 2500,
        cache_read_tokens: 80000,
        output_tokens: 400,
        tool_calls: [{ name: 'read_file', args: { Path: 'D:\\Workspaces\\sample-app\\src\\index.ts' } }],
      }) + '\n',
      'utf8'
    );

    await fs.writeFile(
      otherTranscript,
      JSON.stringify({
        step_index: 20,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        input_tokens: 9000,
        cache_read_tokens: 150000,
        output_tokens: 1200,
        tool_calls: [{ name: 'read_file', args: { Path: 'E:\\OtherProject\\secret.ts' } }],
      }) + '\n',
      'utf8'
    );

    const reg = new SubagentRegistry();
    const tailer = new TranscriptTailer({
      brainDir: brain,
      getWorkspaceRoot: () => 'D:/Workspaces/sample-app',
      subagentRegistry: reg,
      onEvent: () => {},
    });

    await tailer.hydrateForWorkspace('D:/Workspaces/sample-app');

    const metrics = reg.getTokenMetrics();
    expect(metrics.contextTokens).toBe(82500);
    expect(metrics.cacheHitPct).toBe(97);
    expect(reg.getAgents()).toHaveLength(1);

    // Subsequent turns in the other workspace must NOT pollute metrics
    await fs.appendFile(
      otherTranscript,
      JSON.stringify({
        step_index: 21,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 5000,
        cache_read_tokens: 160000,
        output_tokens: 500,
      }) + '\n',
      'utf8'
    );
    await tailer.poll();

    expect(reg.getTokenMetrics().contextTokens).toBe(82500);
    expect(reg.getAgents()).toHaveLength(1);
  });

  it('matches GENERIC command output accurately when read_file and run_command run in parallel', async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, 'transcript.jsonl');

    await fs.writeFile(
      transcript,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          tool_calls: [
            { name: 'read_file', args: { Path: 'D:\\Workspaces\\sample-app\\src\\a.ts' } },
            {
              name: 'run_command',
              args: { CommandLine: 'npm test', toolSummary: 'Run unit tests' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Showing lines 1-5 of 5\nexport const x = 1;',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          exit_code: 1,
          content: 'Command exited with code 1.\nFAIL tests/foo.test.ts',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const reg = new SubagentRegistry();
    const cmdStore = new CommandStore();
    const tailer = new TranscriptTailer({
      brainDir: dir,
      getWorkspaceRoot: () => 'D:/Workspaces/sample-app',
      subagentRegistry: reg,
      commandStore: cmdStore,
      onEvent: () => {},
    });
    tailer.setActiveFileForTest(transcript, 0);
    await tailer.poll();

    const cmds = cmdStore.getCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0].status).toBe('error');
    expect(cmds[0].exitCode).toBe(1);
    expect(cmds[0].outputPreview).toContain('FAIL tests/foo.test.ts');
  });
});

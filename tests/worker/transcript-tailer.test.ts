import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
      getWorkspaceRoot: () => 'F:/Mod_antigravity',
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(transcript, 0);

    // Write half a line first (no newline)
    const line1 = JSON.stringify({
      step_index: 1,
      status: 'DONE',
      tool_calls: [{ name: 'read_file', args: { Path: 'F:\\Mod_antigravity\\src\\a.ts' } }],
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
              Path: 'F:\\Mod_antigravity\\src\\worker\\index.ts',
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
      getWorkspaceRoot: () => 'F:/Mod_antigravity',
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
      'C:\\Users\\LONG\\Downloads\\[EroVNS]Agent17\\game\\script_version.txt'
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
      getWorkspaceRoot: () => 'C:\\Users\\LONG\\Downloads\\[EroVNS]Agent17',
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
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedToolEvent } from '../../src/shared/types.ts';
import {
  CodexTailer,
  parseApplyPatchActions,
  resolveCodexSessionDirs,
} from '../../src/worker/adapters/codex-tailer.ts';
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

describe('CodexTailer shell-first (PowerShell) sessions', () => {
  async function writeRollout(lines: unknown[]): Promise<string> {
    const dir = await makeTempDir();
    const file = path.join(dir, 'rollout-2026-12-14T11-00-00-shell1.jsonl');
    await fs.writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    return file;
  }

  function execCall(callId: string, cmd: string, workdir: string) {
    return {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: callId,
        arguments: JSON.stringify({ cmd, workdir }),
      },
    };
  }

  it('rescues a session started elsewhere via per-call workdir and reports real read/write/delete actions', async () => {
    const ws = await makeTempDir();
    await fs.mkdir(path.join(ws, 'src'), { recursive: true });
    await fs.writeFile(path.join(ws, 'src', 'Order.cs'), '', 'utf8');
    await fs.writeFile(path.join(ws, 'src', 'lib.rs'), '', 'utf8');
    const elsewhere = await makeTempDir();

    const file = await writeRollout([
      { type: 'session_meta', payload: { id: 'shell1', cwd: elsewhere } },
      execCall('c1', 'pwsh -NoProfile -Command "Get-Content src\\Order.cs"', ws),
      execCall('c2', 'Set-Content src/lib.rs "x"; Remove-Item src/old.go', ws),
    ]);

    const events: NormalizedToolEvent[] = [];
    const reg = new SubagentRegistry();
    const tailer = new CodexTailer({
      getWorkspaceRoot: () => ws,
      subagentRegistry: reg,
      commandStore: new CommandStore(),
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(file, 0);
    await tailer.poll();

    const byPath = Object.fromEntries(events.map((e) => [e.relPath, e.action]));
    expect(byPath['src/Order.cs']).toBe('reading');
    expect(byPath['src/lib.rs']).toBe('writing');
    expect(byPath['src/old.go']).toBe('deleting');
    expect(events.every((e) => e.provider === 'codex')).toBe(true);
  });

  it('ignores commands whose workdir is a sibling worktree', async () => {
    const ws = await makeTempDir();
    const sibling = await makeTempDir();
    await fs.writeFile(path.join(ws, 'a.ts'), '', 'utf8');
    await fs.writeFile(path.join(sibling, 'a.ts'), '', 'utf8');

    const file = await writeRollout([
      { type: 'session_meta', payload: { id: 'shell1', cwd: ws } },
      execCall('c1', 'Get-Content a.ts', sibling),
      execCall('c2', 'Get-Content a.ts', ws),
    ]);

    const events: NormalizedToolEvent[] = [];
    const tailer = new CodexTailer({
      getWorkspaceRoot: () => ws,
      subagentRegistry: new SubagentRegistry(),
      commandStore: new CommandStore(),
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(file, 0);
    await tailer.poll();

    expect(events).toHaveLength(1);
    expect(events[0].filePath.replace(/\\/g, '/').toLowerCase()).toContain(
      ws.replace(/\\/g, '/').toLowerCase()
    );
  });

  it('does not leak unrelated sessions (no workdir inside the workspace)', async () => {
    const ws = await makeTempDir();
    const other = await makeTempDir();
    await fs.writeFile(path.join(other, 'x.ts'), '', 'utf8');
    const file = await writeRollout([
      { type: 'session_meta', payload: { id: 'shell1', cwd: other } },
      execCall('c1', 'Get-Content x.ts', other),
    ]);
    const events: NormalizedToolEvent[] = [];
    const tailer = new CodexTailer({
      getWorkspaceRoot: () => ws,
      subagentRegistry: new SubagentRegistry(),
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(file, 0);
    await tailer.poll();
    expect(events).toHaveLength(0);
  });

  it('consumes large files in bounded chunks without losing lines', async () => {
    const ws = await makeTempDir();
    await fs.writeFile(path.join(ws, 'a.ts'), '', 'utf8');
    const lines: unknown[] = [{ type: 'session_meta', payload: { id: 'shell1', cwd: ws } }];
    for (let i = 0; i < 3000; i += 1) {
      lines.push({ type: 'event_msg', payload: { type: 'agent_reasoning', text: 'x'.repeat(200) } });
    }
    lines.push(execCall('c-last', 'Get-Content a.ts', ws));
    const file = await writeRollout(lines);

    const events: NormalizedToolEvent[] = [];
    const tailer = new CodexTailer({
      getWorkspaceRoot: () => ws,
      subagentRegistry: new SubagentRegistry(),
      commandStore: new CommandStore(),
      onEvent: (ev) => events.push(ev),
    });
    tailer.setActiveFileForTest(file, 0);
    for (let i = 0; i < 8; i += 1) await tailer.poll();
    expect(events.some((e) => e.relPath === 'a.ts' && e.action === 'reading')).toBe(true);
  });

  it('resolves multi-root Codex session dirs across customPath, CODEX_HOME, default, and Orca codex-accounts with canonical dedupe', async () => {
    const root = await makeTempDir();
    const customSessions = path.join(root, 'custom-home', 'sessions');
    const codexHome = path.join(root, 'env-codex');
    const homeDir = path.join(root, 'user-home');
    const appDataDir = path.join(root, 'appdata');
    const acct1Sessions = path.join(appDataDir, 'orca', 'codex-accounts', 'acct-1', 'home', 'sessions');
    const acct2Sessions = path.join(appDataDir, 'orca', 'codex-accounts', 'acct-2', 'home', 'sessions');

    await fs.mkdir(customSessions, { recursive: true });
    await fs.mkdir(path.join(codexHome, 'sessions'), { recursive: true });
    await fs.mkdir(path.join(homeDir, '.codex', 'sessions'), { recursive: true });
    await fs.mkdir(acct1Sessions, { recursive: true });
    await fs.mkdir(acct2Sessions, { recursive: true });

    const dirs = await resolveCodexSessionDirs({
      customPath: path.join(root, 'custom-home'),
      codexHomeEnv: codexHome,
      homeDir,
      appDataDir,
      platform: 'win32',
    });

    expect(dirs).toHaveLength(5);
    expect(dirs[0].toLowerCase()).toBe(customSessions.toLowerCase());
    expect(dirs[1].toLowerCase()).toBe(path.join(codexHome, 'sessions').toLowerCase());
    expect(dirs[2].toLowerCase()).toBe(path.join(homeDir, '.codex', 'sessions').toLowerCase());
    expect(dirs.some((d) => d.toLowerCase() === acct1Sessions.toLowerCase())).toBe(true);
    expect(dirs.some((d) => d.toLowerCase() === acct2Sessions.toLowerCase())).toBe(true);

    // Overlapping customPath + codexHomeEnv with trailing slash/different casing dedupes to 1 entry
    const deduped = await resolveCodexSessionDirs({
      customPath: `${path.join(codexHome, 'sessions')}${path.sep}`.toUpperCase(),
      codexHomeEnv: codexHome,
      homeDir,
      appDataDir: path.join(root, 'missing-appdata'),
      platform: 'win32',
    });
    const normCodexSessions = path.join(codexHome, 'sessions').toLowerCase();
    expect(deduped.filter((d) => d.toLowerCase() === normCodexSessions)).toHaveLength(1);
  });

  const hasNativeZstd =
    typeof (zlib as unknown as { zstdCompressSync?: unknown }).zstdCompressSync === 'function';

  it.runIf(hasNativeZstd)(
    'discovers, hydrates, and incrementally polls Zstandard (.jsonl.zst) Codex rollouts',
    async () => {
    const sessionsDir = await makeTempDir();
    const ws = await makeTempDir();
    await fs.writeFile(path.join(ws, 'app.ts'), 'console.log(1);\n', 'utf8');

    const now = new Date();
    const dayDir = path.join(
      sessionsDir,
      String(now.getUTCFullYear()),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0')
    );
    await fs.mkdir(dayDir, { recursive: true });

    const zstPath = path.join(dayDir, 'rollout-2026-12-14T12-00-00-zst123.jsonl.zst');
    const line1 = JSON.stringify({
      timestamp: '2026-12-14T12:00:01Z',
      type: 'session_meta',
      payload: { id: 'zst123', cwd: ws },
    });
    const line2 = JSON.stringify({
      timestamp: '2026-12-14T12:00:02Z',
      type: 'turn_context',
      payload: { cwd: ws, model: 'gpt-5-codex' },
    });
    const initialText = `${line1}\n${line2}\n`;
    await fs.writeFile(zstPath, zlib.zstdCompressSync(Buffer.from(initialText, 'utf8')));

    const events: NormalizedToolEvent[] = [];
    const errors: unknown[] = [];
    const registry = new SubagentRegistry();
    const tailer = new CodexTailer({
      sessionsDir,
      getWorkspaceRoot: () => ws,
      subagentRegistry: registry,
      commandStore: new CommandStore(),
      onEvent: (ev) => events.push(ev),
      onError: (err) => errors.push(err),
    });

    await tailer.hydrateForWorkspace(ws);
    expect(errors).toHaveLength(0);
    expect(tailer.getDiagnostics()).toEqual({
      dirsScanned: 1,
      activeFiles: 1,
      matchedFiles: 1,
    });

    // Polling while unchanged emits nothing
    await tailer.poll();
    expect(events).toHaveLength(0);

    // Append new compressed rollout lines and poll again
    const line3 = JSON.stringify(execCall('zst-c1', 'Get-Content app.ts', ws));
    const line4 = JSON.stringify({
      timestamp: '2026-12-14T12:00:04Z',
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        name: 'apply_patch',
        call_id: 'zst-p1',
        input: '*** Begin Patch\n*** Update File: app.ts\n*** End Patch',
      },
    });
    await fs.writeFile(
      zstPath,
      zlib.zstdCompressSync(Buffer.from(`${initialText}${line3}\n${line4}\n`, 'utf8'))
    );

    await tailer.poll();
    expect(events.some((e) => e.relPath === 'app.ts' && e.action === 'reading')).toBe(true);
    expect(events.some((e) => e.relPath === 'app.ts' && e.action === 'writing')).toBe(true);
    expect(registry.getAgents().some((a) => a.id === 'codex:rollout-2026-12-14T12-00-00-zst123')).toBe(true);
  });

  it('hydrates session_meta.cwd when line 1 exceeds 16 KB (large base_instructions)', async () => {
    const sessionsDir = await makeTempDir();
    const ws = await makeTempDir();
    await fs.writeFile(path.join(ws, 'big.ts'), '', 'utf8');

    const now = new Date();
    const dayDir = path.join(
      sessionsDir,
      String(now.getUTCFullYear()),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0')
    );
    await fs.mkdir(dayDir, { recursive: true });

    const rollout = path.join(dayDir, 'rollout-2026-12-14T12-00-00-bigmeta.jsonl');
    const bigMeta = JSON.stringify({
      timestamp: '2026-12-14T12:00:01Z',
      type: 'session_meta',
      payload: {
        id: 'bigmeta',
        base_instructions: { text: 'B'.repeat(18_000) },
        cwd: ws,
      },
    });
    await fs.writeFile(rollout, `${bigMeta}\n`, 'utf8');

    const tailer = new CodexTailer({
      sessionsDir,
      getWorkspaceRoot: () => ws,
      subagentRegistry: new SubagentRegistry(),
      onEvent: () => {},
    });

    await tailer.hydrateForWorkspace(ws);
    expect(tailer.getDiagnostics().matchedFiles).toBe(1);
  });
});

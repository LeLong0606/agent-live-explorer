import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrcaWorkerApi } from 'orca/worker';
import { DiffEngine } from '../../src/worker/diff-engine.ts';
import { IpcBridge } from '../../src/worker/ipc-bridge.ts';
import { FileStateMachine } from '../../src/worker/state-machine.ts';
import { DEFAULT_PLUGIN_SETTINGS } from '../../src/shared/types.ts';

describe('IpcBridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces 20 rapid read_file events into a single delta post within 80ms', () => {
    const postSpy = vi.fn();
    const fakeOrca = {
      panels: {
        handle: vi.fn(() => ({ dispose: () => {} })),
        post: postSpy,
      },
    } as unknown as OrcaWorkerApi;

    const sm = new FileStateMachine();
    const bridge = new IpcBridge({
      orca: fakeOrca,
      stateMachine: sm,
      diffEngine: new DiffEngine(),
      getWorkspaceInfo: () => ({
        workspaceRoot: 'D:/Workspaces/sample-app',
        workspaceName: 'sample-app',
        branch: 'main',
        tree: [],
      }),
      getSettings: () => DEFAULT_PLUGIN_SETTINGS,
      saveSettings: async () => DEFAULT_PLUGIN_SETTINGS,
      getAgents: () => [],
      getCommands: () => [],
      clearCompletedCommands: () => {},
      coalesceMs: 80,
    });

    for (let i = 0; i < 20; i += 1) {
      sm.applyEvent({
        kind: 'tool_start',
        toolName: 'read_file',
        filePath: `D:/Workspaces/sample-app/src/file${i}.ts`,
        relPath: `src/file${i}.ts`,
        action: 'reading',
        timestamp: Date.now(),
        source: 'transcript',
      });
      bridge.scheduleDelta(false);
    }

    expect(postSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(80);
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy.mock.calls[0][0]).toBe('state:delta');
  });

  it('exposes treeMeta in getSnapshot and delegates refreshTree RPC', async () => {
    const handlers = new Map<string, (input?: unknown) => unknown>();
    const fakeOrca = {
      panels: {
        handle: vi.fn((name: string, fn: (input?: unknown) => unknown) => {
          handlers.set(name, fn);
          return { dispose: () => {} };
        }),
        post: vi.fn(),
      },
    } as unknown as OrcaWorkerApi;

    const refreshSpy = vi.fn(async () => ({
      tree: [{ name: 'README.md', relPath: 'README.md', kind: 'file' as const, depth: 0 }],
      treeMeta: { truncated: false, scannedCount: 1 },
    }));

    const bridge = new IpcBridge({
      orca: fakeOrca,
      stateMachine: new FileStateMachine(),
      diffEngine: new DiffEngine(),
      getWorkspaceInfo: () => ({
        workspaceRoot: 'D:/Workspaces/sample-app',
        workspaceName: 'sample-app',
        branch: 'main',
        tree: [],
        treeMeta: { truncated: true, scannedCount: 4000 },
      }),
      refreshTree: refreshSpy,
      getSettings: () => DEFAULT_PLUGIN_SETTINGS,
      saveSettings: async () => DEFAULT_PLUGIN_SETTINGS,
      getAgents: () => [],
      getCommands: () => [],
      clearCompletedCommands: () => {},
    });

    bridge.registerHandlers();

    const snap = (await handlers.get('getSnapshot')?.()) as {
      treeMeta?: { truncated: boolean; scannedCount: number };
    };
    expect(snap.treeMeta).toEqual({ truncated: true, scannedCount: 4000 });

    const refreshed = (await handlers.get('refreshTree')?.()) as {
      tree: Array<{ name: string }>;
      treeMeta: { truncated: boolean; scannedCount: number };
    };
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshed.tree).toHaveLength(1);
    expect(refreshed.treeMeta).toEqual({ truncated: false, scannedCount: 1 });
  });
});

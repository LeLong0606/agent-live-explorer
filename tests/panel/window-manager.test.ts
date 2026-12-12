import { describe, expect, it } from 'vitest';
import {
  INITIAL_WINDOW_STATE,
  MAX_VISIBLE_WINDOWS,
  windowManagerReducer,
} from '../../src/panel/hooks/useWindowManager.ts';

describe('windowManagerReducer', () => {
  it('enforces max 6 visible windows by auto-minimizing oldest', () => {
    let state = INITIAL_WINDOW_STATE;
    for (let i = 1; i <= 8; i += 1) {
      state = windowManagerReducer(state, {
        type: 'OPEN_CODE_WINDOW',
        relPath: `src/file${i}.ts`,
        now: i * 1000,
      });
    }

    const visible = state.windows.filter((w) => !w.minimized);
    const minimized = state.windows.filter((w) => w.minimized);
    expect(visible).toHaveLength(MAX_VISIBLE_WINDOWS);
    expect(minimized).toHaveLength(2);
    expect(minimized.map((w) => w.relPath)).toEqual(['src/file1.ts', 'src/file2.ts']);
  });

  it('deduplicates code windows by relPath and brings existing window to front', () => {
    let state = windowManagerReducer(INITIAL_WINDOW_STATE, {
      type: 'OPEN_CODE_WINDOW',
      relPath: 'src/app.ts',
      agentRole: 'Main Agent',
      now: 1000,
    });
    const firstZ = state.windows[0].zIndex;

    state = windowManagerReducer(state, {
      type: 'OPEN_CODE_WINDOW',
      relPath: 'src/other.ts',
      now: 2000,
    });
    state = windowManagerReducer(state, {
      type: 'OPEN_CODE_WINDOW',
      relPath: 'src/app.ts',
      agentRole: 'Codebase Researcher',
      now: 3000,
    });

    expect(state.windows).toHaveLength(2);
    const appWin = state.windows.find((w) => w.relPath === 'src/app.ts')!;
    expect(appWin.zIndex).toBeGreaterThan(firstZ);
    expect(appWin.agentRole).toBe('Codebase Researcher');
  });

  it('clears completed terminal windows on CLEAR_DONE', () => {
    let state = windowManagerReducer(INITIAL_WINDOW_STATE, {
      type: 'UPSERT_TERMINAL_WINDOW',
      command: {
        id: 'cmd-1',
        agentId: 'a1',
        agentRole: 'Main Agent',
        agentColor: '#f59e0b',
        commandLine: 'npm test',
        toolSummary: 'Run tests',
        status: 'done',
        exitCode: 0,
        outputPreview: 'ok',
        startedAt: 1000,
        finishedAt: 2000,
      },
    });
    state = windowManagerReducer(state, {
      type: 'UPSERT_TERMINAL_WINDOW',
      command: {
        id: 'cmd-2',
        agentId: 'a1',
        agentRole: 'Main Agent',
        agentColor: '#f59e0b',
        commandLine: 'npm run build',
        toolSummary: 'Build',
        status: 'running',
        exitCode: null,
        outputPreview: '',
        startedAt: 3000,
        finishedAt: null,
      },
    });

    state = windowManagerReducer(state, { type: 'CLEAR_DONE' });
    expect(state.windows).toHaveLength(1);
    expect(state.windows[0].commandId).toBe('cmd-2');
  });

  it('defaults to lab layout and supports switching between lab, grid, and cascade', () => {
    expect(INITIAL_WINDOW_STATE.layout).toBe('lab');
    const grid = windowManagerReducer(INITIAL_WINDOW_STATE, {
      type: 'SET_LAYOUT',
      layout: 'grid',
    });
    expect(grid.layout).toBe('grid');
    const cascade = windowManagerReducer(grid, {
      type: 'SET_LAYOUT',
      layout: 'cascade',
    });
    expect(cascade.layout).toBe('cascade');
  });
});

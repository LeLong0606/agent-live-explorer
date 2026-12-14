import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileStateMachine } from '../../src/worker/state-machine.ts';

describe('FileStateMachine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('never updates lastModifiedFile on read_file, only on write/create', () => {
    const sm = new FileStateMachine();
    sm.applyEvent({
      kind: 'tool_start',
      toolName: 'read_file',
      filePath: 'D:/Workspaces/sample-app/src/a.ts',
      relPath: 'src/a.ts',
      action: 'reading',
      timestamp: Date.now(),
      source: 'transcript',
    });

    expect(sm.getLastModifiedFile()).toBeNull();
    expect(sm.getStatuses()['src/a.ts'].state).toBe('reading');

    sm.applyEvent({
      kind: 'tool_start',
      toolName: 'edit_file',
      filePath: 'D:/Workspaces/sample-app/src/b.ts',
      relPath: 'src/b.ts',
      action: 'writing',
      timestamp: Date.now(),
      source: 'transcript',
    });

    expect(sm.getLastModifiedFile()).toBe('src/b.ts');
    expect(sm.getPinnedFiles()[0].relPath).toBe('src/b.ts');
  });

  it('enforces minDisplayMs (1200ms) and decayMs (3000ms)', () => {
    const sm = new FileStateMachine({ minDisplayMs: 1200, decayMs: 3000 });
    const t0 = Date.now();
    sm.applyEvent({
      kind: 'tool_start',
      toolName: 'edit_file',
      filePath: 'D:/Workspaces/sample-app/src/b.ts',
      relPath: 'src/b.ts',
      action: 'writing',
      timestamp: t0,
      source: 'transcript',
    });
    sm.applyEvent({
      kind: 'tool_end',
      toolName: 'edit_file',
      filePath: 'D:/Workspaces/sample-app/src/b.ts',
      relPath: 'src/b.ts',
      action: 'writing',
      timestamp: t0 + 50,
      source: 'transcript',
    });

    vi.advanceTimersByTime(500);
    expect(sm.getStatuses()['src/b.ts'].state).toBe('writing');

    vi.advanceTimersByTime(700);
    expect(sm.getStatuses()['src/b.ts'].state).toBe('recently_modified');

    vi.advanceTimersByTime(3000);
    expect(sm.getStatuses()['src/b.ts']).toBeUndefined();
  });

  it('resets stuck spinners after safetyTimeoutMs (15000ms)', () => {
    const sm = new FileStateMachine({ safetyTimeoutMs: 15000 });
    sm.applyEvent({
      kind: 'tool_start',
      toolName: 'write_file',
      filePath: 'D:/Workspaces/sample-app/src/c.ts',
      relPath: 'src/c.ts',
      action: 'creating',
      timestamp: Date.now(),
      source: 'orca-hook',
    });

    expect(sm.getStatuses()['src/c.ts'].state).toBe('creating');
    vi.advanceTimersByTime(15000);
    expect(sm.getStatuses()['src/c.ts']).toBeUndefined();
  });

  it('tracks deleting state on fs unlink without overriding lastModifiedFile and clears after decayMs', () => {
    const sm = new FileStateMachine({ decayMs: 3000 });
    sm.applyEvent({
      kind: 'fs_change',
      toolName: 'fs_watch',
      filePath: 'D:/Workspaces/sample-app/src/old.ts',
      relPath: 'src/old.ts',
      action: 'deleting',
      timestamp: Date.now(),
      source: 'fs-watch',
    });

    expect(sm.getLastModifiedFile()).toBeNull();
    expect(sm.getStatuses()['src/old.ts'].state).toBe('deleting');
    expect(sm.getPinnedFiles()[0].relPath).toBe('src/old.ts');

    vi.advanceTimersByTime(3000);
    expect(sm.getStatuses()['src/old.ts']).toBeUndefined();
  });
});

describe('FileStateMachine per-conversation isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps separate entries when two rootConvIds touch the same relPath', () => {
    const sm = new FileStateMachine();
    const base = {
      kind: 'tool_start' as const,
      toolName: 'edit_file',
      filePath: 'D:/w/src/a.ts',
      relPath: 'src/a.ts',
      action: 'writing' as const,
      source: 'transcript' as const,
    };
    sm.applyEvent({ ...base, timestamp: 1000, rootConvId: 'claude:one' });
    sm.applyEvent({ ...base, timestamp: 2000, rootConvId: 'claude:two' });
    sm.applyEvent({ ...base, kind: 'fs_change', timestamp: 3000 });

    const entries = sm.getStatusEntries().filter((e) => e.relPath === 'src/a.ts');
    expect(entries.map((e) => e.rootConvId ?? '__fs__').sort()).toEqual([
      '__fs__',
      'claude:one',
      'claude:two',
    ]);
    expect(Object.keys(sm.getStatuses())).toEqual(['src/a.ts']);
  });
});

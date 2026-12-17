import { describe, expect, it } from 'vitest';
import type { FileStatusEntry, GitFileChange } from '../../src/shared/types.ts';
import { formatRefSearchResults, resolveEffectiveRefFocus } from '../../src/panel/utils/ref-search.ts';

function makeStatus(relPath: string, state: FileStatusEntry['state'], updatedAt: number): FileStatusEntry {
  return {
    relPath,
    state,
    isGuarded: false,
    isSecret: false,
    lastToolName: 'read_file',
    lastSource: 'transcript',
    updatedAt,
    startedAt: updatedAt,
  };
}

describe('formatRefSearchResults', () => {
  it('shows dir only when multiple results share the same basename', () => {
    const items = formatRefSearchResults([
      'src/panel/App.tsx',
      'web/src/App.tsx',
      'src/panel/components/RefGraphView.tsx',
      'README.md',
    ]);

    expect(items).toEqual([
      { relPath: 'src/panel/App.tsx', basename: 'App.tsx', dir: 'src/panel', showPath: true },
      { relPath: 'web/src/App.tsx', basename: 'App.tsx', dir: 'web/src', showPath: true },
      {
        relPath: 'src/panel/components/RefGraphView.tsx',
        basename: 'RefGraphView.tsx',
        dir: 'src/panel/components',
        showPath: false,
      },
      { relPath: 'README.md', basename: 'README.md', dir: '', showPath: false },
    ]);
  });
});

describe('resolveEffectiveRefFocus', () => {
  const gitChanges: Record<string, GitFileChange> = {
    'src/fallback.ts': { relPath: 'src/fallback.ts', status: 'M', added: 1, removed: 0 },
  };

  it('keeps manual search focus while Auto is on until a newer live event arrives', () => {
    const statuses = {
      'src/agent-old.ts': makeStatus('src/agent-old.ts', 'reading', 1000),
    };

    expect(
      resolveEffectiveRefFocus({
        refAutoFollow: true,
        refPinnedPath: null,
        refManualFocus: { path: 'src/picked.ts', at: 1500 },
        statuses,
        lastModifiedFile: 'src/last-mod.ts',
        selectedPath: 'src/selected.ts',
        pinnedFiles: [],
        gitChanges,
      })
    ).toBe('src/picked.ts');

    // Subsequent agent activity newer than refManualFocus.at takes over seamlessly
    const newerStatuses = {
      ...statuses,
      'src/agent-new.ts': makeStatus('src/agent-new.ts', 'writing', 2000),
    };
    expect(
      resolveEffectiveRefFocus({
        refAutoFollow: true,
        refPinnedPath: null,
        refManualFocus: { path: 'src/picked.ts', at: 1500 },
        statuses: newerStatuses,
        lastModifiedFile: 'src/last-mod.ts',
        selectedPath: 'src/selected.ts',
        pinnedFiles: [],
        gitChanges,
      })
    ).toBe('src/agent-new.ts');
    // Once App clears refManualFocus on that newer write, even after it expires to recently_modified, focus does NOT snap backwards
    const expiredStatuses = {
      'src/agent-new.ts': makeStatus('src/agent-new.ts', 'recently_modified', 2000),
    };
    expect(
      resolveEffectiveRefFocus({
        refAutoFollow: true,
        refPinnedPath: null,
        refManualFocus: null,
        statuses: expiredStatuses,
        lastModifiedFile: 'src/agent-new.ts',
        selectedPath: 'src/selected.ts',
        pinnedFiles: [],
        gitChanges,
      })
    ).toBe('src/agent-new.ts');

    // Passive TTL expiry to recently_modified (which bumps updatedAt in Rust tick_expire) must NOT hijack manual search focus
    const passiveExpiryStatuses = {
      'src/agent-old.ts': makeStatus('src/agent-old.ts', 'recently_modified', 13001),
    };
    expect(
      resolveEffectiveRefFocus({
        refAutoFollow: true,
        refPinnedPath: null,
        refManualFocus: { path: 'src/picked.ts', at: 2000 },
        statuses: passiveExpiryStatuses,
        lastModifiedFile: 'src/agent-old.ts',
        selectedPath: 'src/selected.ts',
        pinnedFiles: [],
        gitChanges,
      })
    ).toBe('src/picked.ts');
  });

  it('pins strictly to refPinnedPath when Auto-follow is off', () => {
    expect(
      resolveEffectiveRefFocus({
        refAutoFollow: false,
        refPinnedPath: 'src/pinned.ts',
        refManualFocus: null,
        statuses: { 'src/agent-new.ts': makeStatus('src/agent-new.ts', 'writing', 9999) },
        lastModifiedFile: 'src/last-mod.ts',
        selectedPath: 'src/selected.ts',
        pinnedFiles: [],
        gitChanges,
      })
    ).toBe('src/pinned.ts');
  });
});

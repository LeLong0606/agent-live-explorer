import type { FileStatusEntry, GitFileChange } from '../../shared/types.ts';

export type FormattedRefSearchItem = {
  relPath: string;
  basename: string;
  dir: string;
  showPath: boolean;
};

export type ManualRefFocus = {
  path: string;
  at: number;
};

export type ResolveRefFocusInput = {
  refAutoFollow: boolean;
  refPinnedPath: string | null;
  refManualFocus: ManualRefFocus | null;
  statuses: Record<string, FileStatusEntry>;
  lastModifiedFile: string | null;
  selectedPath: string | null;
  pinnedFiles: FileStatusEntry[];
  gitChanges: Record<string, GitFileChange>;
};

export function formatRefSearchResults(matches: string[]): FormattedRefSearchItem[] {
  const counts = new Map<string, number>();
  const parsed = matches.map((relPath) => {
    const slash = relPath.lastIndexOf('/');
    const basename = slash < 0 ? relPath : relPath.slice(slash + 1);
    const dir = slash < 0 ? '' : relPath.slice(0, slash);
    counts.set(basename, (counts.get(basename) ?? 0) + 1);
    return { relPath, basename, dir };
  });

  return parsed.map((item) => ({
    ...item,
    showPath: (counts.get(item.basename) ?? 0) > 1 && item.dir.length > 0,
  }));
}

export function resolveEffectiveRefFocus(input: ResolveRefFocusInput): string | null {
  const {
    refAutoFollow,
    refPinnedPath,
    refManualFocus,
    statuses,
    lastModifiedFile,
    selectedPath,
    pinnedFiles,
    gitChanges,
  } = input;

  if (!refAutoFollow) {
    if (refPinnedPath) return refPinnedPath;
    if (refManualFocus) return refManualFocus.path;
  }

  let bestPath: string | null = null;
  let bestAt = -1;
  let latestTouchedAt = -1;
  for (const [relPath, entry] of Object.entries(statuses)) {
    if (entry.state === 'idle' || entry.state === 'recently_modified') continue;
    if (entry.updatedAt > latestTouchedAt) {
      latestTouchedAt = entry.updatedAt;
    }
    if (entry.updatedAt > bestAt) {
      bestAt = entry.updatedAt;
      bestPath = relPath;
    }
  }

  if (refAutoFollow && refManualFocus && latestTouchedAt <= refManualFocus.at) {
    return refManualFocus.path;
  }

  if (bestPath) return bestPath;
  if (lastModifiedFile) return lastModifiedFile;
  if (refManualFocus) return refManualFocus.path;
  if (selectedPath) return selectedPath;
  if (pinnedFiles.length > 0) return pinnedFiles[0].relPath;
  const gitKeys = Object.keys(gitChanges);
  return gitKeys.length > 0 ? gitKeys[0] : null;
}

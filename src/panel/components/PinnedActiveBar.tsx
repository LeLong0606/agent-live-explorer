import type { FileStatusEntry } from '../../shared/types.ts';

type Props = {
  pinnedFiles: FileStatusEntry[];
  selectedPath: string | null;
  onSelect: (relPath: string) => void;
};

export function PinnedActiveBar({ pinnedFiles, selectedPath, onSelect }: Props) {
  return (
    <div className="ag-pinned-bar" aria-label="Active files">
      {pinnedFiles.length === 0 ? (
        <span className="ag-pinned-empty">Idle · No active files</span>
      ) : (
        pinnedFiles.map((entry) => {
          const baseName = entry.relPath.split('/').pop() ?? entry.relPath;
          const isWriting = entry.state === 'writing' || entry.state === 'creating';
          const chipTone = entry.isGuarded
            ? 'guarded'
            : isWriting
              ? 'writing'
              : entry.state === 'reading'
                ? 'reading'
                : 'saved';
          return (
            <button
              key={entry.relPath}
              type="button"
              className={`ag-pinned-chip tone-${chipTone} ${
                selectedPath === entry.relPath ? 'selected' : ''
              }`}
              onClick={() => onSelect(entry.relPath)}
              title={`${entry.relPath} (${entry.state})`}
            >
              {isWriting ? (
                <span className="ag-claude-glyph" aria-hidden="true">
                  ✽
                </span>
              ) : (
                <span className={`ag-dot ${entry.isGuarded ? 'guarded' : entry.state}`} />
              )}
              <span>{baseName}</span>
              {entry.agentRole && (
                <span
                  className="ag-agent-pip"
                  style={{ backgroundColor: entry.agentColor ?? '#d97757' }}
                  title={entry.agentRole}
                />
              )}
            </button>
          );
        })
      )}
    </div>
  );
}

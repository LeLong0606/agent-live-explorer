import type { FileStatusEntry } from '../../shared/types.ts';

type Props = {
  pinnedFiles: FileStatusEntry[];
  selectedPath: string | null;
  onSelect: (relPath: string) => void;
};

export function PinnedActiveBar({ pinnedFiles, selectedPath, onSelect }: Props) {
  if (pinnedFiles.length === 0) return null;

  return (
    <div className="ag-pinned-bar" aria-label="Active files">
      {pinnedFiles.map((entry) => {
        const baseName = entry.relPath.split('/').pop() ?? entry.relPath;
        const isWriting = entry.state === 'writing' || entry.state === 'creating';
        const stateClass = entry.isGuarded
          ? 'ag-state-guarded'
          : `ag-state-${entry.state}`;
        return (
          <button
            key={entry.relPath}
            type="button"
            className={`ag-pinned-chip ${stateClass} ${
              selectedPath === entry.relPath ? 'selected' : ''
            }`}
            onClick={() => onSelect(entry.relPath)}
            title={`${entry.relPath} (${entry.state})`}
          >
            {isWriting ? (
              <span className="ag-spinner" />
            ) : (
              <span className={`ag-dot ${entry.isGuarded ? 'guarded' : entry.state}`} />
            )}
            <span>{baseName}</span>
            {entry.agentRole && (
              <span
                className="ag-agent-dot"
                style={{ background: entry.agentColor ?? '#a855f7' }}
                title={entry.agentRole}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

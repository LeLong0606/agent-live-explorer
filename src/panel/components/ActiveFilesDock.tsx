import { useEffect, useRef, useState } from 'react';
import type { FileActivityState, FileStatusEntry } from '../../shared/types.ts';

type Props = {
  pinnedFiles: FileStatusEntry[];
  selectedPath: string | null;
  onSelect: (relPath: string) => void;
};

const CRUD_META: Record<
  Exclude<FileActivityState, 'idle'>,
  { code: 'C' | 'R' | 'U' | 'D' | 'M'; label: string; tone: string }
> = {
  creating: { code: 'C', label: 'Create', tone: 'creating' },
  reading: { code: 'R', label: 'Read', tone: 'reading' },
  writing: { code: 'U', label: 'Edit', tone: 'writing' },
  deleting: { code: 'D', label: 'Del', tone: 'deleting' },
  recently_modified: { code: 'M', label: 'Saved', tone: 'saved' },
};

function splitRelPath(relPath: string): { baseName: string; dirPath: string } {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return { baseName: relPath, dirPath: '' };
  return { baseName: relPath.slice(idx + 1), dirPath: relPath.slice(0, idx) };
}

export function ActiveFilesDock({ pinnedFiles, selectedPath, onSelect }: Props) {
  const [height, setHeight] = useState(124);
  const draggingRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
      cleanupDragRef.current = null;
    };
  }, []);

  const handleResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    cleanupDragRef.current?.();
    draggingRef.current = true;
    const startY = e.clientY;
    const startHeight = height;

    const onMove = (ev: PointerEvent) => {
      if (!draggingRef.current) return;
      const maxH = Math.max(120, Math.floor(window.innerHeight * 0.5));
      const next = Math.min(maxH, Math.max(64, startHeight + (startY - ev.clientY)));
      setHeight(next);
    };

    const cleanup = () => {
      draggingRef.current = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (cleanupDragRef.current === cleanup) {
        cleanupDragRef.current = null;
      }
    };

    cleanupDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const liveCount = pinnedFiles.filter(
    (f) => f.state !== 'idle' && f.state !== 'recently_modified'
  ).length;

  return (
    <section
      className="ag-active-dock"
      style={{ height: `${height}px` }}
      aria-label="Active files monitor"
    >
      <div
        className="ag-dock-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize active files dock"
        onPointerDown={handleResizeStart}
      />
      <header className="ag-dock-header">
        <span className="ag-dock-title">
          <span className={`ag-dot ${liveCount > 0 ? 'writing' : 'idle'}`} aria-hidden="true" />
          <span>Active Files</span>
        </span>
        <span className="ag-dock-count">
          {liveCount > 0 ? `${liveCount} live` : 'Idle · C / R / U / D'}
        </span>
      </header>
      <div className="ag-dock-list">
        {pinnedFiles.length === 0 ? (
          <div className="ag-dock-empty">
            Waiting for agent file activity (Create · Read · Update · Delete)...
          </div>
        ) : (
          pinnedFiles.map((entry) => {
            if (entry.state === 'idle') return null;
            const meta = CRUD_META[entry.state] ?? CRUD_META.recently_modified;
            const tone = entry.isGuarded ? 'guarded' : meta.tone;
            const { baseName, dirPath } = splitRelPath(entry.relPath);
            const isSpinner = entry.state === 'creating' || entry.state === 'writing';
            const isReading = entry.state === 'reading';
            const isDeleting = entry.state === 'deleting';

            return (
              <button
                key={entry.relPath}
                type="button"
                className={`ag-dock-row tone-${tone} ${
                  selectedPath === entry.relPath ? 'selected' : ''
                }`}
                onClick={() => {
                  if (!isDeleting) onSelect(entry.relPath);
                }}
                disabled={isDeleting}
                title={`${meta.label}: ${entry.relPath}${entry.agentRole ? ` (${entry.agentRole})` : ''}`}
              >
                <span className={`ag-crud-badge tone-${tone}`}>{meta.code}</span>
                <span className={`ag-dock-name ${isDeleting ? 'deleted' : ''}`}>{baseName}</span>
                {dirPath && <span className="ag-dock-dir">{dirPath}</span>}
                {entry.agentRole && (
                  <span className="ag-dock-agent" title={entry.agentModel ?? entry.agentRole}>
                    {entry.agentRole}
                  </span>
                )}
                <span className={`ag-dock-status tone-${tone}`}>
                  {isSpinner && (
                    <span className="ag-claude-glyph" aria-hidden="true">
                      ✽
                    </span>
                  )}
                  {isReading && <span className="ag-read-pulse" aria-hidden="true" />}
                  <span>{entry.isGuarded ? 'Guarded' : meta.label}</span>
                </span>
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}

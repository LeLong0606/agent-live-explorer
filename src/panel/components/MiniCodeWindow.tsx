import { useCallback, useEffect, useRef, useState } from 'react';
import type { DiffPayload } from '../../shared/types.ts';
import type { DesktopWindow } from '../hooks/useWindowManager.ts';
import { LiveCodeFrame } from './LiveCodeFrame.tsx';

type Props = {
  win: DesktopWindow;
  colorScheme: 'dark' | 'light';
  isCascade: boolean;
  loadDiff: (relPath: string, mode: 'focused' | 'full') => Promise<DiffPayload>;
  onRevealMasked: (relPath: string) => Promise<void>;
  onFocus: () => void;
  onMinimize: () => void;
  onClose: () => void;
  onMove: (x: number, y: number) => void;
};

export function MiniCodeWindow({
  win,
  colorScheme,
  isCascade,
  loadDiff,
  onRevealMasked,
  onFocus,
  onMinimize,
  onClose,
  onMove,
}: Props) {
  const [diff, setDiff] = useState<DiffPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<'focused' | 'full'>('focused');
  const [streamId, setStreamId] = useState(1);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );

  const fetchDiff = useCallback(
    async (targetMode: 'focused' | 'full') => {
      if (!win.relPath) return;
      setLoading(true);
      try {
        const res = await loadDiff(win.relPath, targetMode);
        setDiff(res);
      } finally {
        setLoading(false);
      }
    },
    [win.relPath, loadDiff]
  );

  useEffect(() => {
    setStreamId((id) => id + 1);
    void fetchDiff(mode);
  }, [win.updatedAt, fetchDiff, mode]);

  const handleMouseDownTitle = (e: React.MouseEvent) => {
    onFocus();
    if (!isCascade) return;
    if ((e.target as HTMLElement).closest('button')) return;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: win.x,
      origY: win.y,
    };

    const onMouseMove = (me: MouseEvent) => {
      if (!dragRef.current) return;
      onMove(
        dragRef.current.origX + (me.clientX - dragRef.current.startX),
        dragRef.current.origY + (me.clientY - dragRef.current.startY)
      );
    };

    const onMouseUp = () => {
      dragRef.current = null;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const isFlashing = win.flashUntil !== undefined && win.flashUntil > Date.now();

  return (
    <div
      className={`ag-mini-win ag-mini-win-code ${isCascade ? 'cascade' : 'grid'} ${
        isFlashing ? 'flashing' : ''
      }`}
      style={
        isCascade
          ? { left: win.x, top: win.y, zIndex: win.zIndex }
          : { zIndex: win.zIndex }
      }
      onMouseDown={onFocus}
    >
      <div className="ag-mini-titlebar" onMouseDown={handleMouseDownTitle}>
        <div className="ag-mini-dots">
          <span className="ag-win-dot red" />
          <span className="ag-win-dot amber" />
          <span className="ag-win-dot green" />
        </div>
        <span className="ag-mini-title" title={win.relPath}>
          {win.title}
        </span>
        {win.agentRole && (
          <span
            className="ag-agent-badge"
            style={{
              borderColor: win.agentColor ?? '#f59e0b',
              color: win.agentColor ?? '#f59e0b',
            }}
          >
            {win.agentRole}
            {win.agentModel ? ` · ${win.agentModel}` : ''}
          </span>
        )}
        <button type="button" className="ag-win-btn" onClick={onMinimize} title="Minimize">
          _
        </button>
        <button type="button" className="ag-win-btn" onClick={onClose} title="Close">
          ×
        </button>
      </div>

      <div className="ag-mini-body">
        <LiveCodeFrame
          diff={diff}
          loading={loading}
          autoFollow={true}
          mode={mode}
          colorScheme={colorScheme}
          animateStream={true}
          streamTriggerId={streamId}
          onToggleAutoFollow={() => {}}
          onToggleMode={() => setMode((m) => (m === 'focused' ? 'full' : 'focused'))}
          onRevealMasked={(p) => {
            void onRevealMasked(p).then(() => fetchDiff(mode));
          }}
        />
      </div>
    </div>
  );
}

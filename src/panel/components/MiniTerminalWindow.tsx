import { useRef } from 'react';
import type { CommandWindowEntry } from '../../shared/types.ts';
import type { DesktopWindow } from '../hooks/useWindowManager.ts';

type Props = {
  win: DesktopWindow;
  command: CommandWindowEntry;
  isCascade: boolean;
  onFocus: () => void;
  onMinimize: () => void;
  onClose: () => void;
  onMove: (x: number, y: number) => void;
};

export function MiniTerminalWindow({
  win,
  command,
  isCascade,
  onFocus,
  onMinimize,
  onClose,
  onMove,
}: Props) {
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );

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

  return (
    <div
      className={`ag-mini-win ag-mini-win-term ${isCascade ? 'cascade' : 'grid'} ${
        command.status === 'running' ? 'running' : ''
      }`}
      style={
        isCascade
          ? { left: win.x, top: win.y, zIndex: win.zIndex }
          : { zIndex: win.zIndex }
      }
      onMouseDown={onFocus}
    >
      <div className="ag-mini-titlebar term" onMouseDown={handleMouseDownTitle}>
        <span className="ag-ps-prompt">PS &gt;</span>
        <span className="ag-mini-title" title={command.toolSummary}>
          {command.toolSummary}
        </span>
        <span
          className="ag-agent-badge"
          style={{
            borderColor: command.agentColor,
            color: command.agentColor,
          }}
        >
          {command.agentRole}
          {command.agentModel ? ` · ${command.agentModel}` : ''}
        </span>
        {command.status === 'running' ? (
          <span className="ag-spinner" />
        ) : (
          <span
            className={`ag-exit-badge ${command.status === 'done' ? 'ok' : 'err'}`}
          >
            exit {command.exitCode ?? 0}
          </span>
        )}
        <button type="button" className="ag-win-btn" onClick={onMinimize} title="Minimize">
          _
        </button>
        <button type="button" className="ag-win-btn" onClick={onClose} title="Close">
          ×
        </button>
      </div>

      <div className="ag-term-body">
        <div className="ag-term-cmd">
          <span className="ag-ps-prompt">&gt;</span> {command.commandLine}
        </div>
        {command.outputPreview ? (
          <pre className="ag-term-output">{command.outputPreview}</pre>
        ) : (
          <div className="ag-term-waiting">
            {command.status === 'running' ? 'Running PowerShell command...' : '(No output)'}
          </div>
        )}
      </div>
    </div>
  );
}

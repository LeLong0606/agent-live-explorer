import { useEffect, useRef, useState } from 'react';
import type {
  AgentInfo,
  CommandWindowEntry,
  DiffPayload,
  FileStatusEntry,
} from '../../shared/types.ts';
import { useWindowManager } from '../hooks/useWindowManager.ts';
import { DesktopTaskbar } from './DesktopTaskbar.tsx';
import { MiniCodeWindow } from './MiniCodeWindow.tsx';
import { MiniTerminalWindow } from './MiniTerminalWindow.tsx';

type Props = {
  agents: AgentInfo[];
  commands: CommandWindowEntry[];
  statuses: Record<string, FileStatusEntry>;
  lastModifiedFile: string | null;
  colorScheme: 'dark' | 'light';
  loadDiff: (relPath: string, mode: 'focused' | 'full') => Promise<DiffPayload>;
  onRevealMasked: (relPath: string) => Promise<void>;
  onClearCommands: () => Promise<void>;
};

export function MiniDesktop({
  agents,
  commands,
  statuses,
  lastModifiedFile,
  colorScheme,
  loadDiff,
  onRevealMasked,
  onClearCommands,
}: Props) {
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [canCascade, setCanCascade] = useState(false);
  const { state, dispatch, cancelAutoMinimize } = useWindowManager(commands);
  const lastOpenedRef = useRef<string | null>(null);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setCanCascade(entry.contentRect.width >= 650);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Open/flash Mini Code Window when lastModifiedFile updates
  useEffect(() => {
    if (!lastModifiedFile) return;
    const entry = statuses[lastModifiedFile];
    const stamp = `${lastModifiedFile}:${entry?.updatedAt ?? 0}`;
    if (stamp === lastOpenedRef.current) return;
    lastOpenedRef.current = stamp;
    dispatch({
      type: 'OPEN_CODE_WINDOW',
      relPath: lastModifiedFile,
      agentId: entry?.agentId,
      agentRole: entry?.agentRole,
      agentModel: entry?.agentModel,
      agentColor: entry?.agentColor,
    });
  }, [lastModifiedFile, statuses, dispatch]);

  const commandMap = new Map(commands.map((c) => [c.id, c]));
  const isCascade = state.layout === 'cascade' && canCascade;

  const visibleWindows = state.windows.filter(
    (w) =>
      !w.minimized &&
      (!state.activeAgentFilter || w.agentId === state.activeAgentFilter)
  );
  const minimizedWindows = state.windows.filter((w) => w.minimized);
  const isLab = state.layout === 'lab';

  const renderWindowCard = (win: (typeof visibleWindows)[number]) => {
    if (win.kind === 'code') {
      return (
        <MiniCodeWindow
          key={win.id}
          win={win}
          colorScheme={colorScheme}
          isCascade={isCascade}
          loadDiff={loadDiff}
          onRevealMasked={onRevealMasked}
          onFocus={() => dispatch({ type: 'BRING_TO_FRONT', id: win.id })}
          onMinimize={() => dispatch({ type: 'MINIMIZE', id: win.id })}
          onClose={() => dispatch({ type: 'CLOSE', id: win.id })}
          onMove={(x, y) => dispatch({ type: 'MOVE', id: win.id, x, y })}
        />
      );
    }

    const cmd = win.commandId ? commandMap.get(win.commandId) : undefined;
    if (!cmd) return null;

    return (
      <MiniTerminalWindow
        key={win.id}
        win={win}
        command={cmd}
        isCascade={isCascade}
        onFocus={() => {
          cancelAutoMinimize(win.id);
          dispatch({ type: 'BRING_TO_FRONT', id: win.id });
        }}
        onMinimize={() => dispatch({ type: 'MINIMIZE', id: win.id })}
        onClose={() => {
          cancelAutoMinimize(win.id);
          dispatch({ type: 'CLOSE', id: win.id });
        }}
        onMove={(x, y) => dispatch({ type: 'MOVE', id: win.id, x, y })}
      />
    );
  };

  return (
    <div className="ag-desktop">
      <div
        ref={canvasRef}
        className={`ag-desktop-canvas ${isLab ? 'ag-lab-grid' : isCascade ? 'cascade' : 'grid'}`}
      >
        {isLab ? (
          [0, 1, 2, 3].map((bayIdx) => {
            const win = visibleWindows[bayIdx];
            const bayCode = `BAY 0${bayIdx + 1}`;
            const ledColor = win?.agentColor ?? '#22c55e';
            return (
              <div key={bayCode} className={`ag-lab-bay ${win ? 'live' : 'standby'}`}>
                <div className="ag-lab-bay-header">
                  <span
                    className={`ag-lab-led ${win ? 'live' : 'standby'}`}
                    style={win ? { backgroundColor: ledColor, boxShadow: `0 0 8px ${ledColor}` } : undefined}
                  />
                  <span className="ag-lab-bay-id">{bayCode}</span>
                  <span className="ag-lab-bay-status">
                    {win ? `${win.agentRole ?? 'Main Agent'} · LIVE` : 'STANDBY'}
                  </span>
                </div>
                <div className="ag-lab-bay-body">
                  {win ? (
                    renderWindowCard(win)
                  ) : (
                    <div className="ag-lab-standby">
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <rect
                          x="3"
                          y="4"
                          width="18"
                          height="13"
                          rx="2"
                          stroke="currentColor"
                          strokeWidth="1.4"
                        />
                        <path d="M8 20h8M12 17v3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                      </svg>
                      <span>Awaiting agent stream...</span>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        ) : visibleWindows.length === 0 ? (
          <div className="ag-empty-card">
            <strong>Mini Agent Desktop sẵn sàng</strong>
            <span>
              Mỗi file đang sửa sẽ bật 1 cửa sổ Code gõ live, mỗi lệnh PowerShell sẽ bật 1 cửa sổ Terminal và tự thu gọn sau 10s.
            </span>
          </div>
        ) : (
          visibleWindows.map((win) => renderWindowCard(win))
        )}
      </div>

      <DesktopTaskbar
        agents={agents}
        minimizedWindows={minimizedWindows}
        activeAgentFilter={state.activeAgentFilter}
        layout={state.layout}
        canCascade={canCascade}
        onSelectAgentFilter={(agentId) =>
          dispatch({ type: 'SET_AGENT_FILTER', agentId })
        }
        onRestoreWindow={(id) => {
          cancelAutoMinimize(id);
          dispatch({ type: 'RESTORE', id });
        }}
        onSelectLayout={(layout) => dispatch({ type: 'SET_LAYOUT', layout })}
        onClearDone={() => {
          dispatch({ type: 'CLEAR_DONE' });
          void onClearCommands();
        }}
      />
    </div>
  );
}

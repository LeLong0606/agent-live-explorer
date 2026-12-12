import type { AgentInfo } from '../../shared/types.ts';
import type { DesktopLayout, DesktopWindow } from '../hooks/useWindowManager.ts';

type Props = {
  agents: AgentInfo[];
  minimizedWindows: DesktopWindow[];
  activeAgentFilter: string | null;
  layout: DesktopLayout;
  canCascade: boolean;
  onSelectAgentFilter: (agentId: string | null) => void;
  onRestoreWindow: (id: string) => void;
  onSelectLayout: (layout: DesktopLayout) => void;
  onClearDone: () => void;
};

export function DesktopTaskbar({
  agents,
  minimizedWindows,
  activeAgentFilter,
  layout,
  canCascade,
  onSelectAgentFilter,
  onRestoreWindow,
  onSelectLayout,
  onClearDone,
}: Props) {
  return (
    <div className="ag-taskbar">
      <div className="ag-taskbar-group">
        <button
          type="button"
          className={`ag-taskbar-pill ${activeAgentFilter === null ? 'active' : ''}`}
          onClick={() => onSelectAgentFilter(null)}
        >
          All ({agents.length})
        </button>
        {agents.map((agent) => (
          <button
            key={agent.id}
            type="button"
            className={`ag-taskbar-pill ${activeAgentFilter === agent.id ? 'active' : ''}`}
            onClick={() =>
              onSelectAgentFilter(activeAgentFilter === agent.id ? null : agent.id)
            }
            title={`${agent.role} (${agent.status})`}
          >
            <span
              className="ag-dot"
              style={{
                background: agent.color,
                boxShadow: agent.status === 'working' ? `0 0 8px ${agent.color}` : 'none',
              }}
            />
            <span>
              {agent.role}
              {agent.model ? ` · ${agent.model}` : ''}
            </span>
          </button>
        ))}
      </div>

      <div className="ag-taskbar-group ag-taskbar-minimized">
        {minimizedWindows.map((win) => (
          <button
            key={win.id}
            type="button"
            className="ag-taskbar-win"
            onClick={() => onRestoreWindow(win.id)}
            title={`Restore ${win.title}`}
          >
            <span>{win.kind === 'terminal' ? 'PS>' : '{}'}</span>
            <span>{win.title}</span>
          </button>
        ))}
      </div>

      <div className="ag-taskbar-group">
        <div className="ag-tabs" role="group" aria-label="Desktop layout">
          <button
            type="button"
            className={`ag-tab-btn ${layout === 'lab' ? 'active' : ''}`}
            onClick={() => onSelectLayout('lab')}
          >
            Lab 2×2
          </button>
          <button
            type="button"
            className={`ag-tab-btn ${layout === 'grid' ? 'active' : ''}`}
            onClick={() => onSelectLayout('grid')}
          >
            Grid
          </button>
          {canCascade && (
            <button
              type="button"
              className={`ag-tab-btn ${layout === 'cascade' ? 'active' : ''}`}
              onClick={() => onSelectLayout('cascade')}
            >
              Cascade
            </button>
          )}
        </div>
        <button type="button" className="ag-btn" onClick={onClearDone}>
          Clear Done
        </button>
      </div>
    </div>
  );
}

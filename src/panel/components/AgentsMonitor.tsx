import { useMemo, useState } from 'react';
import type {
  AgentInfo,
  CommandWindowEntry,
  DiffPayload,
  FileStatusEntry,
  PluginSettings,
} from '../../shared/types.ts';
import { AgentLiveCard } from './AgentLiveCard.tsx';

type Props = {
  agents: AgentInfo[];
  commands: CommandWindowEntry[];
  statuses: Record<string, FileStatusEntry>;
  settings: PluginSettings;
  lastModifiedFile: string | null;
  inspectedFile: string | null;
  workspaceRoot: string | null;
  colorScheme: 'dark' | 'light';
  loadDiff: (relPath: string, mode: 'focused' | 'full') => Promise<DiffPayload>;
  onRevealMasked: (relPath: string) => Promise<void>;
  onOpenInEditor: (relPath: string) => Promise<{ opened: boolean; error?: string }>;
  onRevertFile: (relPath: string) => Promise<{ reverted: boolean; error?: string }>;
  onClearInspectedFile: () => void;
  onClearCommands: () => Promise<void>;
};

const STANDBY_MAIN_AGENT: AgentInfo = {
  id: 'standby-main',
  role: 'Main Agent',
  typeName: 'main',
  color: '#d97757',
  isMain: true,
  status: 'idle',
  lastActivityAt: 0,
  startedAt: 0,
  inputTokens: 0,
  contextTokens: 0,
  latestCacheReadTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  turns: 0,
  filesTouched: 0,
};

export function AgentsMonitor({
  agents,
  commands,
  statuses,
  settings,
  lastModifiedFile,
  inspectedFile,
  workspaceRoot,
  colorScheme,
  loadDiff,
  onRevealMasked,
  onOpenInEditor,
  onRevertFile,
  onClearInspectedFile,
  onClearCommands,
}: Props) {
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  const latestCommandByAgent = useMemo(() => {
    const map = new Map<string, CommandWindowEntry>();
    for (const cmd of commands) {
      map.set(cmd.agentId, cmd);
    }
    return map;
  }, [commands]);

  const effectiveAgents = useMemo(() => {
    if (agents.length > 0) return agents;
    if (inspectedFile || lastModifiedFile) return [STANDBY_MAIN_AGENT];
    return [];
  }, [agents, inspectedFile, lastModifiedFile]);

  const visibleAgents = useMemo(() => {
    if (!selectedAgentId) return effectiveAgents;
    const filtered = effectiveAgents.filter((a) => a.id === selectedAgentId);
    return filtered.length > 0 ? filtered : effectiveAgents;
  }, [effectiveAgents, selectedAgentId]);

  const gridClass =
    visibleAgents.length <= 1
      ? 'count-1'
      : visibleAgents.length === 2
        ? 'count-2'
        : 'count-many';

  const hasDoneCommands = commands.some((c) => c.status !== 'running');

  return (
    <div className="ag-agents-monitor">
      {(effectiveAgents.length > 1 || hasDoneCommands) && (
        <div className="ag-agents-toolbar">
          <div className="ag-agents-filters">
            <button
              type="button"
              className={`ag-taskbar-pill ${selectedAgentId === null ? 'active' : ''}`}
              onClick={() => setSelectedAgentId(null)}
            >
              All ({effectiveAgents.length})
            </button>
            {effectiveAgents.map((ag) => (
              <button
                key={ag.id}
                type="button"
                className={`ag-taskbar-pill ${selectedAgentId === ag.id ? 'active' : ''}`}
                onClick={() =>
                  setSelectedAgentId((prev) => (prev === ag.id ? null : ag.id))
                }
                title={ag.model ? `${ag.role} (${ag.model})` : ag.role}
              >
                <span
                  className="ag-dot"
                  style={{
                    backgroundColor: ag.color,
                    boxShadow: ag.status === 'working' ? `0 0 6px ${ag.color}` : 'none',
                  }}
                />
                <span>
                  {ag.role}
                  {ag.model ? ` · ${ag.model}` : ''}
                </span>
              </button>
            ))}
          </div>
          {hasDoneCommands && (
            <button
              type="button"
              className="ag-btn"
              onClick={() => void onClearCommands()}
            >
              Clear Logs
            </button>
          )}
        </div>
      )}

      {visibleAgents.length === 0 ? (
        <div className="ag-empty-card" style={{ margin: 'auto' }}>
          <strong>Chưa có Agent nào hoạt động trong workspace này</strong>
          <span style={{ fontSize: 11 }}>
            Khi Antigravity, Claude Code, Codex hoặc Subagent 1..N đọc/sửa file, mỗi agent sẽ hiển thị thành 1 khung Follow Code riêng tại đây (kèm tên Model).
          </span>
        </div>
      ) : (
        <div className={`ag-agents-grid ${gridClass}`}>
          {visibleAgents.map((ag) => (
            <AgentLiveCard
              key={ag.id}
              agent={ag}
              statuses={statuses}
              settings={settings}
              fallbackFile={lastModifiedFile}
              overrideFile={ag.isMain ? inspectedFile : null}
              latestCommand={latestCommandByAgent.get(ag.id)}
              workspaceRoot={workspaceRoot}
              colorScheme={colorScheme}
              loadDiff={loadDiff}
              onRevealMasked={onRevealMasked}
              onOpenInEditor={onOpenInEditor}
              onRevertFile={onRevertFile}
              onClearOverride={ag.isMain && inspectedFile ? onClearInspectedFile : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
}

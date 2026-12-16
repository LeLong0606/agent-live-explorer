import { useMemo, useState } from 'react';
import type {
  AgentInfo,
  CommandWindowEntry,
  DiffPayload,
  FileStatusEntry,
  PluginSettings,
} from '../../shared/types.ts';
import { AgentLiveCard } from './AgentLiveCard.tsx';
import { SearchBox } from './SearchBox.tsx';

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
  const [query, setQuery] = useState('');
  const [showIdle, setShowIdle] = useState(false);

  const latestCommandByAgent = useMemo(() => {
    const map = new Map<string, CommandWindowEntry>();
    for (const cmd of commands) {
      map.set(cmd.agentId, cmd);
    }
    return map;
  }, [commands]);

  const allAgents = agents;
  const primaryMainId = (allAgents.find((a) => a.isMain) ?? allAgents[0])?.id;
  const isHiddenIdle = (a: (typeof agents)[number]) =>
    a.status !== 'working' && (!a.isMain || a.restored === true || a.id !== primaryMainId);
  const idleHiddenCount = allAgents.filter(isHiddenIdle).length;
  const collapseIdle = idleHiddenCount > 0 && !showIdle;
  const effectiveAgents = collapseIdle
    ? allAgents.filter((a) => !isHiddenIdle(a) || a.id === selectedAgentId)
    : allAgents;

  const trimmedQuery = query.trim().toLowerCase();
  const queriedAgents = useMemo(() => {
    if (!trimmedQuery) return effectiveAgents;
    return effectiveAgents.filter((a) => {
      const cmd = latestCommandByAgent.get(a.id);
      const haystack = [
        a.role,
        a.model ?? '',
        a.provider ?? '',
        a.typeName,
        cmd?.commandLine ?? '',
        cmd?.toolSummary ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(trimmedQuery);
    });
  }, [effectiveAgents, latestCommandByAgent, trimmedQuery]);

  const visibleAgents = useMemo(() => {
    if (!selectedAgentId) return queriedAgents;
    const filtered = queriedAgents.filter((a) => a.id === selectedAgentId);
    return filtered.length > 0 ? filtered : queriedAgents;
  }, [queriedAgents, selectedAgentId]);

  const gridClass =
    visibleAgents.length <= 1
      ? 'count-1'
      : visibleAgents.length === 2
        ? 'count-2'
        : 'count-many';

  const hasDoneCommands = commands.some((c) => c.status !== 'running');

  return (
    <div className="ag-agents-monitor">
      {(allAgents.length > 0 || hasDoneCommands) && (
        <div className="ag-agents-toolbar">
          <div className="ag-agents-top-row">
            {allAgents.length > 0 && (
              <SearchBox
                className="ag-agents-search"
                value={query}
                onChange={setQuery}
                placeholder="Filter agents, models, commands..."
                ariaLabel="Filter agents"
              />
            )}
            {idleHiddenCount > 0 && (
              <button
                type="button"
                className={`ag-btn ${showIdle ? 'active' : ''}`}
                onClick={() => setShowIdle((v) => !v)}
                title="Toggle idle / historical agents"
              >
                {showIdle ? `Hide idle (${idleHiddenCount})` : `Idle (${idleHiddenCount})`}
              </button>
            )}
            {hasDoneCommands && (
              <button
                type="button"
                className="ag-btn"
                onClick={() => {
                  void Promise.resolve(onClearCommands()).catch(() => undefined);
                }}
              >
                Clear Logs
              </button>
            )}
          </div>
          {effectiveAgents.length > 0 && (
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
                  <span className="ag-pill-text">
                    {ag.role}
                    {ag.model ? ` · ${ag.model}` : ''}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {visibleAgents.length === 0 && effectiveAgents.length > 0 ? (
        <div className="ag-empty-card" style={{ margin: 'auto' }}>
          <strong>No matching agents</strong>
          <button type="button" className="ag-btn ag-empty-action" onClick={() => setQuery('')}>
            Clear
          </button>
        </div>
      ) : visibleAgents.length === 0 ? (
        <div className="ag-empty-card" style={{ margin: 'auto' }}>
          <strong>No active agents in this workspace</strong>
          <span style={{ fontSize: 11 }}>
            When Antigravity, Claude Code, Codex, or subagents read or edit files, each agent appears here with its own Follow Code frame and model badge.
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

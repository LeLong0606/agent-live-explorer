import { useCallback, useEffect, useRef, useState } from 'react';
import {
  evaluateContextUsage,
  formatContextLimit,
  formatContextTokens,
} from '../../shared/model-context.ts';
import {
  formatProviderLabel,
  type AgentInfo,
  type CommandWindowEntry,
  type DiffPayload,
  type FileStatusEntry,
  type PluginSettings,
} from '../../shared/types.ts';
import { LiveCodeFrame } from './LiveCodeFrame.tsx';

type Props = {
  agent: AgentInfo;
  statuses: Record<string, FileStatusEntry>;
  settings: PluginSettings;
  fallbackFile?: string | null;
  overrideFile?: string | null;
  latestCommand?: CommandWindowEntry;
  workspaceRoot: string | null;
  colorScheme: 'dark' | 'light';
  loadDiff: (relPath: string, mode: 'focused' | 'full') => Promise<DiffPayload>;
  onRevealMasked: (relPath: string) => Promise<void>;
  onOpenInEditor: (relPath: string) => Promise<{ opened: boolean; error?: string }>;
  onRevertFile: (relPath: string) => Promise<{ reverted: boolean; error?: string }>;
  onClearOverride?: () => void;
};

export function AgentLiveCard({
  agent,
  statuses,
  settings,
  fallbackFile = null,
  overrideFile = null,
  latestCommand,
  workspaceRoot,
  colorScheme,
  loadDiff,
  onRevealMasked,
  onOpenInEditor,
  onRevertFile,
  onClearOverride,
}: Props) {
  const [autoFollow, setAutoFollow] = useState(true);
  const [lockedPath, setLockedPath] = useState<string | null>(null);
  const [mode, setMode] = useState<'focused' | 'full'>('focused');
  const [diff, setDiff] = useState<DiffPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [animateStream, setAnimateStream] = useState(false);
  const [streamTriggerId, setStreamTriggerId] = useState(0);
  const lastFetchedStampRef = useRef<string | null>(null);
  const lastAnimatedStampRef = useRef<string | null>(null);
  const requestSeqRef = useRef<number>(0);

  const livePath =
    overrideFile ?? agent.activeFile ?? (agent.isMain ? fallbackFile : null) ?? null;
  const targetPath = autoFollow ? livePath : (lockedPath ?? livePath);
  const entry = targetPath ? statuses[targetPath] : undefined;
  const updatedAt = entry?.updatedAt ?? 0;

  const fetchDiff = useCallback(
    async (relPath: string, diffMode: 'focused' | 'full') => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      try {
        const res = await loadDiff(relPath, diffMode);
        if (seq === requestSeqRef.current) {
          setDiff(res);
        }
      } catch (err) {
        console.error('[agent-live-explorer] AgentLiveCard getFileDiff failed:', err);
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [loadDiff]
  );

  useEffect(() => {
    if (!targetPath) {
      setDiff(null);
      lastFetchedStampRef.current = null;
      return;
    }

    const fetchStamp = `${targetPath}:${updatedAt}:${mode}`;
    if (fetchStamp === lastFetchedStampRef.current) return;
    lastFetchedStampRef.current = fetchStamp;

    const animStamp = `${targetPath}:${updatedAt}`;
    if (
      animStamp !== lastAnimatedStampRef.current &&
      (entry?.state === 'writing' ||
        entry?.state === 'creating' ||
        entry?.state === 'recently_modified')
    ) {
      lastAnimatedStampRef.current = animStamp;
      setAnimateStream(true);
      setStreamTriggerId((n) => n + 1);
    } else if (overrideFile) {
      setAnimateStream(false);
    }

    void fetchDiff(targetPath, mode);
  }, [targetPath, updatedAt, mode, entry?.state, overrideFile, fetchDiff]);

  const handleToggleAutoFollow = () => {
    const next = !autoFollow;
    setAutoFollow(next);
    if (!next) {
      setLockedPath(targetPath);
    } else {
      setLockedPath(null);
      if (onClearOverride) onClearOverride();
      if (livePath) void fetchDiff(livePath, mode);
    }
  };

  const handleToggleMode = () => {
    setMode((prev) => (prev === 'focused' ? 'full' : 'focused'));
  };

  const handleRevealMasked = async (relPath: string) => {
    await onRevealMasked(relPath);
    void fetchDiff(relPath, mode);
  };

  const handleRevert = async (relPath: string) => {
    const res = await onRevertFile(relPath);
    if (res.reverted) {
      void fetchDiff(relPath, mode);
    }
    return res;
  };

  const isWorking = agent.status === 'working';
  const ctxEval = evaluateContextUsage(agent.contextTokens, agent.model, settings);
  const cmdPreviewLines = latestCommand?.outputPreview
    ? latestCommand.outputPreview.split(/\r?\n/).slice(-4)
    : [];

  return (
    <section
      className={`ag-agent-live-card ${isWorking ? 'working' : ''}`}
      style={{ borderTopColor: agent.color }}
    >
      <header className="ag-agent-live-header">
        <div className="ag-agent-live-identity">
          <span
            className={`ag-lab-led ${isWorking ? 'live' : 'standby'}`}
            style={
              isWorking
                ? { backgroundColor: agent.color, boxShadow: `0 0 8px ${agent.color}` }
                : { backgroundColor: agent.color, opacity: 0.55 }
            }
          />
          <strong className="ag-agent-live-role">{agent.role}</strong>
          {agent.provider && (
            <span className="ag-provider-pill">{formatProviderLabel(agent.provider)}</span>
          )}
          {agent.model && <span className="ag-model-pill">{agent.model}</span>}
          <span className={`ag-status-pill ${agent.status}`}>
            {isWorking ? 'Working' : 'Idle'}
          </span>
          {agent.restored && (
            <span className="ag-restored-pill" title="Restored from the local history; live activity will replace it">
              Restored
            </span>
          )}
        </div>
        <div className="ag-agent-live-meta">
          {agent.contextTokens > 0 && (
            <span
              className={`ag-agent-ctx level-${ctxEval.level}`}
              title={`${agent.model ?? ctxEval.spec.family}: ${agent.contextTokens.toLocaleString()} / ${ctxEval.maxTokens.toLocaleString()} (${ctxEval.usedPct}%)`}
            >
              {formatContextTokens(agent.contextTokens)}/{formatContextLimit(ctxEval.maxTokens)}
            </span>
          )}
          <span>{agent.turns}t</span>
          <span>{agent.filesTouched}f</span>
          {overrideFile && onClearOverride && (
            <button
              type="button"
              className="ag-btn"
              onClick={onClearOverride}
              title="Return to following agent's active file"
            >
              Follow Agent
            </button>
          )}
        </div>
      </header>

      {agent.lastThinking && (
        <div className="ag-agent-live-thinking" title={agent.lastThinking}>
          {agent.lastThinking}
        </div>
      )}

      <div className="ag-agent-live-body">
        {targetPath ? (
          <LiveCodeFrame
            diff={diff}
            loading={loading}
            autoFollow={autoFollow}
            mode={mode}
            colorScheme={colorScheme}
            animateStream={animateStream}
            streamTriggerId={streamTriggerId}
            workspaceRoot={workspaceRoot}
            onToggleAutoFollow={handleToggleAutoFollow}
            onToggleMode={handleToggleMode}
            onRevealMasked={(p) => void handleRevealMasked(p)}
            onOpenInEditor={onOpenInEditor}
            onRevertFile={handleRevert}
          />
        ) : (
          <div className="ag-empty-card">
            <strong>{agent.role} is ready</strong>
            <span style={{ fontSize: 11 }}>
              {agent.model ? `Model: ${agent.model} · ` : ''}
              No file activity in this turn yet.
            </span>
          </div>
        )}
      </div>

      {latestCommand && (
        <div className="ag-agent-cmd-strip">
          <div className="ag-agent-cmd-head">
            <span className={`ag-cmd-status ${latestCommand.status}`}>
              PS&gt; {latestCommand.toolSummary}
            </span>
            <span className="ag-cmd-badge">
              {latestCommand.status === 'running'
                ? 'Running...'
                : `Exit ${latestCommand.exitCode ?? 0}`}
            </span>
          </div>
          {cmdPreviewLines.length > 0 && (
            <pre className="ag-agent-cmd-out">{cmdPreviewLines.join('\n')}</pre>
          )}
        </div>
      )}
    </section>
  );
}

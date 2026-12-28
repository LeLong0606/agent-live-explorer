import { useEffect, useRef, useState } from 'react';
import type {
  CodexDiagnostics,
  PluginSettings,
} from '../../shared/types.ts';

type Props = {
  settings: PluginSettings;
  codexDiagnostics?: CodexDiagnostics;
  onUpdateSettings: (partial: Partial<PluginSettings>) => Promise<void>;
  onRestartCore?: () => Promise<boolean>;
};

export function SettingsPopover({
  settings,
  codexDiagnostics,
  onUpdateSettings,
  onRestartCore,
}: Props) {
  const [open, setOpen] = useState(false);
  const [newPattern, setNewPattern] = useState('');
  const [newIgnoredPattern, setNewIgnoredPattern] = useState('');
  const [codexPathInput, setCodexPathInput] = useState(settings.customCodexPath ?? '');
  const [maintBusy, setMaintBusy] = useState<string | null>(null);
  const [maintStatus, setMaintStatus] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCodexPathInput(settings.customCodexPath ?? '');
  }, [settings.customCodexPath]);

  const handleMaintRestart = async () => {
    if (!onRestartCore || maintBusy) return;
    setMaintBusy('restart');
    setMaintStatus('Restarting ale-core engine...');
    const ok = await onRestartCore();
    setMaintBusy(null);
    setMaintStatus(ok ? 'Engine restarted cleanly.' : 'Engine restart failed.');
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const guardedPaths = Array.from(
    new Set(Array.isArray(settings.guardedPaths) ? settings.guardedPaths : [])
  );

  const handleAddGuarded = () => {
    const trimmed = newPattern.trim();
    if (!trimmed) return;
    if (guardedPaths.includes(trimmed)) {
      setNewPattern('');
      return;
    }
    void onUpdateSettings({ guardedPaths: [...guardedPaths, trimmed] });
    setNewPattern('');
  };

  const handleRemoveGuarded = (pattern: string) => {
    void onUpdateSettings({
      guardedPaths: guardedPaths.filter((p) => p !== pattern),
    });
  };

  const ignoredPaths = Array.from(
    new Set(Array.isArray(settings.ignoredPaths) ? settings.ignoredPaths : [])
  );

  const handleAddIgnored = () => {
    const trimmed = newIgnoredPattern.trim();
    if (!trimmed) return;
    if (ignoredPaths.includes(trimmed)) {
      setNewIgnoredPattern('');
      return;
    }
    void onUpdateSettings({ ignoredPaths: [...ignoredPaths, trimmed] });
    setNewIgnoredPattern('');
  };

  const handleRemoveIgnored = (pattern: string) => {
    void onUpdateSettings({
      ignoredPaths: ignoredPaths.filter((p) => p !== pattern),
    });
  };

  return (
    <div className="ag-settings-menu" ref={rootRef}>
      <button
        type="button"
        className={`ag-icon-btn ${open ? 'active' : ''}`}
        aria-label="Plugin settings"
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Settings (Guarded Paths, Alerts & Sound)"
        onClick={() => setOpen((prev) => !prev)}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.3" />
          <path
            d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      </button>

      {open && (
        <div className="ag-settings-popover" role="dialog" aria-label="Agent Live Settings">
          <div className="ag-settings-section">
            <label className="ag-settings-row">
              <span>Auto-Expand Active Folders</span>
              <input
                type="checkbox"
                checked={settings.autoExpandActiveFolders}
                onChange={(e) =>
                  void onUpdateSettings({ autoExpandActiveFolders: e.target.checked })
                }
              />
            </label>
          </div>

          <div className="ag-settings-section">
            <div className="ag-settings-label">CLI Sources</div>
            <div className="ag-settings-pills">
              {(
                [
                  { key: 'antigravity', label: 'Antigravity' },
                  { key: 'claudeCode', label: 'Claude Code' },
                  { key: 'codex', label: 'Codex' },
                ] as const
              ).map((item) => {
                const enabled = settings.enabledProviders[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`ag-btn ${enabled ? 'active' : ''}`}
                    onClick={() =>
                      void onUpdateSettings({
                        enabledProviders: {
                          ...settings.enabledProviders,
                          [item.key]: !enabled,
                        },
                      })
                    }
                    title={`${enabled ? 'Disable' : 'Enable'} ${item.label} telemetry`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            {settings.enabledProviders.codex && (
              <>
                <div className="ag-guarded-add" style={{ marginTop: 6 }}>
                  <input
                    type="text"
                    className="ag-tree-filter"
                    placeholder="Custom Codex home / sessions path"
                    aria-label="Custom Codex home or sessions path"
                    value={codexPathInput}
                    onChange={(e) => setCodexPathInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="ag-btn"
                    onClick={() => void onUpdateSettings({ customCodexPath: codexPathInput.trim() })}
                  >
                    Apply
                  </button>
                  {settings.customCodexPath && (
                    <button
                      type="button"
                      className="ag-btn"
                      onClick={() => {
                        setCodexPathInput('');
                        void onUpdateSettings({ customCodexPath: '' });
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
                {codexDiagnostics && (
                  <div className="ag-settings-hint">
                    Codex: {codexDiagnostics.dirsScanned} dirs • {codexDiagnostics.activeFiles} active • {codexDiagnostics.matchedFiles} matched
                  </div>
                )}
              </>
            )}
          </div>

          <div className="ag-settings-section">
            <div className="ag-settings-label">Context /compact Alert</div>
            <div className="ag-settings-pills">
              <button
                type="button"
                className={`ag-btn ${settings.contextWarnMode === 'auto' ? 'active' : ''}`}
                onClick={() => void onUpdateSettings({ contextWarnMode: 'auto' })}
                title="Auto threshold by model family (Gemini 250k/450k, Claude 120k/160k)"
              >
                Auto
              </button>
              {[200_000, 350_000, 450_000, 750_000].map((tok) => (
                <button
                  key={tok}
                  type="button"
                  className={`ag-btn ${
                    settings.contextWarnMode === 'manual' && settings.contextWarnTokens === tok
                      ? 'active'
                      : ''
                  }`}
                  onClick={() =>
                    void onUpdateSettings({
                      contextWarnMode: 'manual',
                      contextWarnTokens: tok,
                    })
                  }
                >
                  {Math.round(tok / 1000)}k
                </button>
              ))}
            </div>
            <div className="ag-settings-hint">
              Auto: Gemini 250k/450k (before ~500k auto-compact) · Claude 120k/160k
            </div>
          </div>

          <div className="ag-settings-section">
            <div className="ag-settings-label">Guarded Paths</div>
            <div className="ag-guarded-chips">
              {guardedPaths.map((pat) => (
                <span key={pat} className="ag-guarded-chip">
                  <span>{pat}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${pat}`}
                    onClick={() => handleRemoveGuarded(pat)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
            <div className="ag-guarded-add">
              <input
                type="text"
                className="ag-tree-filter"
                placeholder="e.g. prisma/**, deploy/*"
                value={newPattern}
                onChange={(e) => setNewPattern(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddGuarded();
                  }
                }}
              />
              <button type="button" className="ag-btn" onClick={handleAddGuarded}>
                Add
              </button>
            </div>
          </div>

          <div className="ag-settings-section">
            <div className="ag-settings-label">Ignored Watcher Paths</div>
            <div className="ag-guarded-chips">
              {ignoredPaths.map((pat) => (
                <span key={pat} className="ag-guarded-chip">
                  <span>{pat}</span>
                  <button
                    type="button"
                    aria-label={`Remove ignored ${pat}`}
                    onClick={() => handleRemoveIgnored(pat)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
            <div className="ag-guarded-add">
              <input
                type="text"
                className="ag-tree-filter"
                placeholder="e.g. .docker-data, **/*.log"
                aria-label="Ignored watcher pattern"
                value={newIgnoredPattern}
                onChange={(e) => setNewIgnoredPattern(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddIgnored();
                  }
                }}
              />
              <button type="button" className="ag-btn" onClick={handleAddIgnored}>
                Add
              </button>
            </div>
            <div className="ag-settings-hint">
              Docker/DB dirs (.docker-data, pgdata, *.db-wal) and .gitignore entries are ignored automatically.
            </div>
          </div>

          <div className="ag-settings-section">
            <div className="ag-settings-label">Maintenance</div>
            <div className="ag-maint-actions">
              {onRestartCore && (
                <button
                  type="button"
                  className="ag-btn"
                  disabled={maintBusy !== null}
                  onClick={() => void handleMaintRestart()}
                  title="Restart ale-core.exe sidecar process"
                >
                  {maintBusy === 'restart' ? 'Restarting...' : 'Restart Engine'}
                </button>
              )}
            </div>
            {maintStatus && <div className="ag-settings-hint">{maintStatus}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

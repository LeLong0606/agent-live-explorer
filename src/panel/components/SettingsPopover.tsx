import { useEffect, useRef, useState } from 'react';
import type { CodexDiagnostics, PluginSettings } from '../../shared/types.ts';
import { playChime } from '../utils/sound.ts';

type Props = {
  settings: PluginSettings;
  currentDataDir?: string;
  codexDiagnostics?: CodexDiagnostics;
  onUpdateSettings: (partial: Partial<PluginSettings>) => Promise<void>;
  onSwitchDataDir?: (
    dataDir: string,
    migrate: boolean
  ) => Promise<{ ok: boolean; dataDir: string; warning?: string | null; error?: string }>;
};

const SYNC_HINTS = ['onedrive', 'dropbox', 'icloud', 'mobile documents'];

export function SettingsPopover({
  settings,
  currentDataDir,
  codexDiagnostics,
  onUpdateSettings,
  onSwitchDataDir,
}: Props) {
  const [open, setOpen] = useState(false);
  const [newPattern, setNewPattern] = useState('');
  const [codexPathInput, setCodexPathInput] = useState(settings.customCodexPath ?? '');
  const [dataDirInput, setDataDirInput] = useState(settings.dataDir ?? currentDataDir ?? '');
  const [migrateDb, setMigrateDb] = useState(true);
  const [dirStatus, setDirStatus] = useState<string | null>(null);
  const [dailyBudget, setDailyBudget] = useState(
    settings.dailyBudgetUsd != null ? String(settings.dailyBudgetUsd) : ''
  );
  const [monthlyBudget, setMonthlyBudget] = useState(
    settings.monthlyBudgetUsd != null ? String(settings.monthlyBudgetUsd) : ''
  );
  const [ratesJson, setRatesJson] = useState(
    settings.customModelRates && Object.keys(settings.customModelRates).length > 0
      ? JSON.stringify(settings.customModelRates)
      : ''
  );
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDataDirInput(settings.dataDir ?? currentDataDir ?? '');
  }, [settings.dataDir, currentDataDir]);

  useEffect(() => {
    setCodexPathInput(settings.customCodexPath ?? '');
  }, [settings.customCodexPath]);

  const syncWarning = SYNC_HINTS.some((s) => dataDirInput.toLowerCase().includes(s))
    ? 'Cloud-synced folder detected (OneDrive/Dropbox/iCloud). Syncing SQLite WAL files may cause DB corruption.'
    : null;

  const handleApplyDataDir = async () => {
    if (!onSwitchDataDir || !dataDirInput.trim()) return;
    setDirStatus('Switching...');
    const res = await onSwitchDataDir(dataDirInput.trim(), migrateDb);
    if (res.ok) {
      setDirStatus(res.warning ? `Saved (${res.warning})` : 'Data folder updated.');
    } else {
      setDirStatus(res.error || 'Failed to switch data folder.');
    }
  };

  const handleSaveBudgets = () => {
    const d = dailyBudget.trim() ? Number.parseFloat(dailyBudget) : null;
    const m = monthlyBudget.trim() ? Number.parseFloat(monthlyBudget) : null;
    let parsedRates = settings.customModelRates ?? {};
    if (ratesJson.trim()) {
      try {
        parsedRates = JSON.parse(ratesJson) as NonNullable<PluginSettings['customModelRates']>;
      } catch {
        setDirStatus('Invalid JSON in custom model rates.');
        return;
      }
    } else {
      parsedRates = {};
    }
    void onUpdateSettings({
      dailyBudgetUsd: d !== null && Number.isFinite(d) ? d : null,
      monthlyBudgetUsd: m !== null && Number.isFinite(m) ? m : null,
      customModelRates: parsedRates,
    });
    setDirStatus('Billing settings saved.');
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

  const handleAddGuarded = () => {
    const trimmed = newPattern.trim();
    if (!trimmed) return;
    if (settings.guardedPaths.includes(trimmed)) {
      setNewPattern('');
      return;
    }
    void onUpdateSettings({ guardedPaths: [...settings.guardedPaths, trimmed] });
    setNewPattern('');
  };

  const handleRemoveGuarded = (pattern: string) => {
    void onUpdateSettings({
      guardedPaths: settings.guardedPaths.filter((p) => p !== pattern),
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

            <label className="ag-settings-row">
              <span>Desktop Notifications</span>
              <input
                type="checkbox"
                checked={settings.notificationsEnabled}
                onChange={(e) =>
                  void onUpdateSettings({ notificationsEnabled: e.target.checked })
                }
              />
            </label>

            <div className="ag-settings-row">
              <label className="ag-settings-check">
                <span>Sound Cues</span>
                <input
                  type="checkbox"
                  checked={settings.soundEnabled}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    void onUpdateSettings({ soundEnabled: checked });
                    if (checked) playChime('done');
                  }}
                />
              </label>
              <button
                type="button"
                className="ag-btn"
                onClick={() => playChime('done')}
                title="Preview chime sound"
              >
                Test
              </button>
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
            <div className="ag-settings-label">Long-Run Alert</div>
            <div className="ag-settings-pills">
              {[15, 20, 45].map((sec) => (
                <button
                  key={sec}
                  type="button"
                  className={`ag-btn ${settings.longRunThresholdSec === sec ? 'active' : ''}`}
                  onClick={() => void onUpdateSettings({ longRunThresholdSec: sec })}
                >
                  {sec}s
                </button>
              ))}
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
            <div className="ag-settings-label">Model Context Limit</div>
            <div className="ag-settings-pills">
              {(
                [
                  { label: 'Auto', value: null },
                  { label: '200k', value: 200_000 },
                  { label: '1M', value: 1_048_576 },
                  { label: '2M', value: 2_097_152 },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  className={`ag-btn ${
                    settings.customContextMaxTokens === opt.value ? 'active' : ''
                  }`}
                  onClick={() =>
                    void onUpdateSettings({ customContextMaxTokens: opt.value })
                  }
                >
                  {opt.label}
                </button>
              ))}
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
            <div className="ag-settings-label">Guarded Paths</div>
            <div className="ag-guarded-chips">
              {settings.guardedPaths.map((pat) => (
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
            <div className="ag-settings-label">Local Storage &amp; API Billing</div>
            <div className="ag-guarded-add">
              <input
                type="text"
                className="ag-tree-filter"
                placeholder="Data directory path"
                aria-label="Data directory path"
                value={dataDirInput}
                onChange={(e) => setDataDirInput(e.target.value)}
              />
              {onSwitchDataDir && (
                <button type="button" className="ag-btn" onClick={() => void handleApplyDataDir()}>
                  Apply
                </button>
              )}
            </div>
            <label className="ag-settings-toggle">
              <input
                type="checkbox"
                checked={migrateDb}
                onChange={(e) => setMigrateDb(e.target.checked)}
              />
              <span>Migrate existing DB</span>
            </label>
            {syncWarning && <div className="ag-settings-hint">{syncWarning}</div>}
            <div className="ag-guarded-add" style={{ marginTop: 6 }}>
              <input
                type="number"
                step="0.5"
                className="ag-tree-filter"
                placeholder="Daily USD limit"
                aria-label="Daily USD limit"
                value={dailyBudget}
                onChange={(e) => setDailyBudget(e.target.value)}
              />
              <input
                type="number"
                step="1"
                className="ag-tree-filter"
                placeholder="Monthly USD limit"
                aria-label="Monthly USD limit"
                value={monthlyBudget}
                onChange={(e) => setMonthlyBudget(e.target.value)}
              />
            </div>
            <div className="ag-guarded-add" style={{ marginTop: 6 }}>
              <input
                type="text"
                className="ag-tree-filter"
                placeholder='Rates JSON e.g. {"claude-sonnet":{"input":2,"output":10}}'
                aria-label="Custom model rates JSON"
                value={ratesJson}
                onChange={(e) => setRatesJson(e.target.value)}
              />
              <button type="button" className="ag-btn" onClick={handleSaveBudgets}>
                Save
              </button>
            </div>
            {dirStatus && <div className="ag-settings-hint">{dirStatus}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

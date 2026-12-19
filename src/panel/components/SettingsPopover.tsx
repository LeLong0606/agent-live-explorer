import { useEffect, useRef, useState } from 'react';
import type {
  AccessKeyStatus,
  CodexDiagnostics,
  PluginSettings,
  ProviderBillingInfo,
} from '../../shared/types.ts';
import { playChime } from '../utils/sound.ts';

type Props = {
  settings: PluginSettings;
  currentDataDir?: string;
  codexDiagnostics?: CodexDiagnostics;
  providerBilling?: Record<string, ProviderBillingInfo>;
  onUpdateSettings: (partial: Partial<PluginSettings>) => Promise<void>;
  onSwitchDataDir?: (
    dataDir: string,
    migrate: boolean
  ) => Promise<{ ok: boolean; dataDir: string; warning?: string | null; error?: string }>;
  onResyncWorkspace?: () => Promise<boolean>;
  onRestartCore?: () => Promise<boolean>;
  onClearLocalData?: (scope: 'project' | 'all') => Promise<{ ok: boolean; error?: string }>;
  accessKeyStatus?: AccessKeyStatus;
  onSetAccessKey?: (key: string | null) => Promise<AccessKeyStatus | null>;
};

const SYNC_HINTS = ['onedrive', 'dropbox', 'icloud', 'mobile documents'];

export function SettingsPopover({
  settings,
  currentDataDir,
  codexDiagnostics,
  providerBilling,
  onUpdateSettings,
  onSwitchDataDir,
  onResyncWorkspace,
  onRestartCore,
  onClearLocalData,
  accessKeyStatus,
  onSetAccessKey,
}: Props) {
  const [open, setOpen] = useState(false);
  const [newPattern, setNewPattern] = useState('');
  const [codexPathInput, setCodexPathInput] = useState(settings.customCodexPath ?? '');
  const [dataDirInput, setDataDirInput] = useState(settings.dataDir ?? currentDataDir ?? '');
  const [migrateDb, setMigrateDb] = useState(true);
  const [dirStatus, setDirStatus] = useState<string | null>(null);
  const [maintBusy, setMaintBusy] = useState<string | null>(null);
  const [maintStatus, setMaintStatus] = useState<string | null>(null);
  const [confirmClearScope, setConfirmClearScope] = useState<'project' | 'all' | null>(null);
  const [keyInput, setKeyInput] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyStatusMsg, setKeyStatusMsg] = useState<string | null>(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  useEffect(() => {
    setDailyBudget(settings.dailyBudgetUsd != null ? String(settings.dailyBudgetUsd) : '');
  }, [settings.dailyBudgetUsd]);

  useEffect(() => {
    setMonthlyBudget(settings.monthlyBudgetUsd != null ? String(settings.monthlyBudgetUsd) : '');
  }, [settings.monthlyBudgetUsd]);

  useEffect(() => {
    setRatesJson(
      settings.customModelRates && Object.keys(settings.customModelRates).length > 0
        ? JSON.stringify(settings.customModelRates)
        : ''
    );
  }, [settings.customModelRates]);

  const syncWarning = SYNC_HINTS.some((s) => dataDirInput.toLowerCase().includes(s))
    ? 'Cloud-synced folder detected (OneDrive/Dropbox/iCloud). Syncing local database files may cause DB corruption.'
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
    return () => {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    };
  }, []);

  const armConfirmClear = (scope: 'project' | 'all') => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    setConfirmClearScope(scope);
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmClearScope(null);
    }, 5000);
  };

  const handleMaintResync = async () => {
    if (!onResyncWorkspace || maintBusy) return;
    setMaintBusy('resync');
    setMaintStatus('Clearing RAM cache & resyncing...');
    const ok = await onResyncWorkspace();
    setMaintBusy(null);
    setMaintStatus(ok ? 'RAM cache cleared & workspace synced.' : 'Resync failed.');
  };

  const handleMaintRestart = async () => {
    if (!onRestartCore || maintBusy) return;
    setMaintBusy('restart');
    setMaintStatus('Restarting ale-core engine...');
    const ok = await onRestartCore();
    setMaintBusy(null);
    setMaintStatus(ok ? 'Engine restarted cleanly.' : 'Engine restart failed.');
  };

  const handleMaintClear = async (scope: 'project' | 'all') => {
    if (!onClearLocalData || maintBusy) return;
    if (confirmClearScope !== scope) {
      armConfirmClear(scope);
      return;
    }
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmClearScope(null);
    setMaintBusy(scope);
    setMaintStatus(scope === 'all' ? 'Resetting all local DB data...' : 'Clearing project data...');
    const res = await onClearLocalData(scope);
    setMaintBusy(null);
    setMaintStatus(
      res.ok
        ? scope === 'all'
          ? 'All local DB data cleared.'
          : 'Current project data cleared.'
        : res.error || 'Failed to clear local data.'
    );
  };

  const handleSaveKey = async () => {
    if (!onSetAccessKey || !keyInput.trim() || keyBusy) return;
    setKeyBusy(true);
    setKeyStatusMsg(null);
    const res = await onSetAccessKey(keyInput.trim());
    setKeyBusy(false);
    if (res?.hasKey) {
      setKeyInput('');
      setKeyStatusMsg(`Saved (${res.maskedKey ?? 'set'}) for 1-click updates.`);
    } else {
      setKeyStatusMsg('Failed to save access key.');
    }
  };

  const handleClearKey = async () => {
    if (!onSetAccessKey || keyBusy) return;
    setKeyBusy(true);
    setKeyStatusMsg(null);
    const res = await onSetAccessKey(null);
    setKeyBusy(false);
    if (res && !res.hasKey) {
      setKeyStatusMsg('Access key cleared.');
    } else {
      setKeyStatusMsg('Failed to clear access key.');
    }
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

            <label className="ag-settings-row">
              <span>Check for Updates</span>
              <input
                type="checkbox"
                checked={settings.checkForUpdates ?? true}
                onChange={(e) =>
                  void onUpdateSettings({ checkForUpdates: e.target.checked })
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
            <div className="ag-settings-label">Subscription ($0 Cost) Providers</div>
            <div className="ag-settings-pills">
              {(
                [
                  { key: 'antigravity', label: 'Antigravity' },
                  { key: 'codex', label: 'Codex' },
                  { key: 'claude-code', label: 'Claude Code' },
                ] as const
              ).map((item) => {
                const subList = settings.subscriptionProviders ?? ['antigravity', 'codex'];
                const isSub = subList.includes(item.key);
                const detected = providerBilling?.[item.key];
                const detectedTag =
                  detected?.mode === 'subscription'
                    ? 'Auto: Sub'
                    : detected?.mode === 'api-gateway'
                      ? 'Auto: Gateway'
                      : detected?.mode === 'api'
                        ? 'Auto: API'
                        : null;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`ag-btn ${isSub ? 'active' : ''}`}
                    onClick={() => {
                      const next = isSub
                        ? subList.filter((p) => p !== item.key)
                        : [...subList, item.key];
                      void onUpdateSettings({ subscriptionProviders: next });
                    }}
                    title={[
                      isSub
                        ? `${item.label}: Subscription plan ($0 API spend)`
                        : `${item.label}: Billed at API token rates (~est)`,
                      detected ? `Detected: ${detected.mode} (${detected.reason})` : '',
                    ]
                      .filter(Boolean)
                      .join('\n')}
                  >
                    {item.label}
                    {detectedTag ? ` · ${detectedTag}` : ''}
                  </button>
                );
              })}
            </div>
            <div className="ag-settings-hint">
              Active = flat-rate plan ($0 cost); Inactive = pay-per-token API billing.
            </div>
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

          <div className="ag-settings-section">
            <div className="ag-settings-label">Maintenance &amp; Data</div>
            <div className="ag-maint-actions">
              {onResyncWorkspace && (
                <button
                  type="button"
                  className="ag-btn"
                  disabled={maintBusy !== null}
                  onClick={() => void handleMaintResync()}
                  title="Clear 5-workspace RAM cache and reload file tree & git status"
                >
                  {maintBusy === 'resync' ? 'Syncing...' : 'Clear RAM Cache & Resync'}
                </button>
              )}
              {onRestartCore && (
                <button
                  type="button"
                  className="ag-btn"
                  disabled={maintBusy !== null}
                  onClick={() => void handleMaintRestart()}
                  title="Restart ale-core.exe sidecar process (keeps DB and settings)"
                >
                  {maintBusy === 'restart' ? 'Restarting...' : 'Restart Engine'}
                </button>
              )}
            </div>
            {onClearLocalData && (
              <div className="ag-maint-actions" style={{ marginTop: 6 }}>
                <button
                  type="button"
                  className={`ag-btn ${confirmClearScope === 'project' ? 'danger' : ''}`}
                  disabled={maintBusy !== null}
                  onClick={() => void handleMaintClear('project')}
                  title="Delete saved logs, agents, and cost rollups for the current project only"
                >
                  {maintBusy === 'project'
                    ? 'Clearing...'
                    : confirmClearScope === 'project'
                      ? 'Confirm Clear Project?'
                      : 'Clear Current Project'}
                </button>
                <button
                  type="button"
                  className={`ag-btn ${confirmClearScope === 'all' ? 'danger' : ''}`}
                  disabled={maintBusy !== null}
                  onClick={() => void handleMaintClear('all')}
                  title="Wipe entire local Redb + Tantivy database across all projects (keeps settings)"
                >
                  {maintBusy === 'all'
                    ? 'Resetting...'
                    : confirmClearScope === 'all'
                      ? 'Confirm Reset All?'
                      : 'Reset All Data'}
                </button>
              </div>
            )}
            <div className="ag-settings-hint">
              Never touches your code or original AI transcripts. Destructive actions require 2 clicks.
            </div>
            {maintStatus && <div className="ag-settings-hint">{maintStatus}</div>}
          </div>

          {onSetAccessKey && (
            <div className="ag-settings-section">
              <div className="ag-settings-label">Release Access Key (1-Click Update)</div>
              <div className="ag-key-status">
                Status:{' '}
                <strong>
                  {accessKeyStatus?.hasKey
                    ? `Saved (${accessKeyStatus.maskedKey ?? 'set'})`
                    : 'Not set'}
                </strong>
              </div>
              <div className="ag-guarded-add" style={{ marginTop: 6 }}>
                <input
                  type="password"
                  className="ag-tree-filter"
                  placeholder={accessKeyStatus?.hasKey ? 'Enter new key to replace' : 'ALE-XXXX-XXXX-XXXX'}
                  aria-label="Release access key"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleSaveKey();
                    }
                  }}
                />
                <button
                  type="button"
                  className="ag-btn"
                  disabled={keyBusy || !keyInput.trim()}
                  onClick={() => void handleSaveKey()}
                >
                  {accessKeyStatus?.hasKey ? 'Change' : 'Save Key'}
                </button>
                {accessKeyStatus?.hasKey && (
                  <button
                    type="button"
                    className="ag-btn danger"
                    disabled={keyBusy}
                    onClick={() => void handleClearKey()}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="ag-settings-hint">
                Stored locally in plugin-data and shared with npx installer.
              </div>
              {keyStatusMsg && <div className="ag-settings-hint">{keyStatusMsg}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

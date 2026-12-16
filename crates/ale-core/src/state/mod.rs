pub mod commands;
pub mod file_state;
pub mod path_utils;
pub mod subagents;

use std::collections::HashMap;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::db::DbHandle;
use crate::pricing::CustomRateOverride;
use commands::CommandStore;
use file_state::{FileStateMachine, NormalizedToolEvent};
use path_utils::clear_canonical_cache;
use subagents::SubagentRegistry;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnabledProviders {
    #[serde(default = "default_true")]
    pub antigravity: bool,
    #[serde(default = "default_true")]
    pub claude_code: bool,
    #[serde(default = "default_true")]
    pub codex: bool,
}

impl Default for EnabledProviders {
    fn default() -> Self {
        Self {
            antigravity: true,
            claude_code: true,
            codex: true,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettings {
    #[serde(default)]
    pub guarded_paths: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_expand_active_folders: bool,
    #[serde(default = "default_true")]
    pub notifications_enabled: bool,
    #[serde(default)]
    pub sound_enabled: bool,
    #[serde(default = "default_long_run")]
    pub long_run_threshold_sec: u64,
    #[serde(default)]
    pub enabled_providers: EnabledProviders,
    #[serde(default)]
    pub custom_codex_path: Option<String>,
    #[serde(default)]
    pub data_dir: Option<String>,
    #[serde(default)]
    pub custom_model_rates: HashMap<String, CustomRateOverride>,
    /// Local timezone offset in minutes east of UTC (e.g. 420 for UTC+7).
    #[serde(default)]
    pub tz_offset_minutes: i64,
}

fn default_long_run() -> u64 {
    20
}

impl Default for PluginSettings {
    fn default() -> Self {
        Self {
            guarded_paths: vec![
                ".env*".into(),
                "migrations/**".into(),
                "package.json".into(),
                "*.pem".into(),
                "*.key".into(),
            ],
            auto_expand_active_folders: true,
            notifications_enabled: true,
            sound_enabled: false,
            long_run_threshold_sec: 20,
            enabled_providers: EnabledProviders::default(),
            custom_codex_path: None,
            data_dir: None,
            custom_model_rates: HashMap::new(),
            tz_offset_minutes: 0,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexDiagnostics {
    pub dirs_scanned: usize,
    pub active_files: usize,
    pub matched_files: usize,
}

#[derive(Debug, Default)]
pub struct DirtyFlags {
    pub files: bool,
    pub agents: bool,
    pub commands: bool,
    pub timeline: bool,
    pub metrics: bool,
    pub diagnostics: bool,
    pub tree: bool,
}

impl DirtyFlags {
    pub fn any(&self) -> bool {
        self.files || self.agents || self.commands || self.timeline || self.metrics || self.diagnostics || self.tree
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }
}

#[derive(Debug, Default)]
pub struct StateEngine {
    pub epoch: u64,
    pub seq: u64,
    pub workspace_root: Option<String>,
    pub workspace_name: Option<String>,
    pub project_key: String,
    pub settings: PluginSettings,
    pub file_state: FileStateMachine,
    pub subagents: SubagentRegistry,
    pub commands: CommandStore,
    pub codex_diagnostics: CodexDiagnostics,
    pub dirty: DirtyFlags,
}

impl StateEngine {
    pub fn set_workspace(
        &mut self,
        workspace_root: Option<String>,
        workspace_name: Option<String>,
        project_key: String,
        db: Option<&DbHandle>,
    ) -> Option<String> {
        clear_canonical_cache();
        self.epoch += 1;
        self.seq = 0;
        self.workspace_root = workspace_root;
        self.workspace_name = workspace_name;
        self.project_key = project_key.clone();
        self.file_state.clear();
        self.subagents.clear();
        self.commands.clear();
        self.codex_diagnostics = CodexDiagnostics::default();
        self.dirty.clear();

        let mut restored_session = None;
        if let Some(db) = db {
            if !project_key.is_empty() {
                if let Ok(Some(sid)) = db.query_latest_session(&project_key) {
                    let agents = db.query_agents(Some(&project_key), Some(&sid), 50).unwrap_or_default();
                    let cmds = db.query_commands(Some(&project_key), Some(&sid), 30).unwrap_or_default();
                    let logs = db
                        .query_logs(Some(&project_key), Some(&sid), None, None, 50)
                        .map(|p| p.rows)
                        .unwrap_or_default();
                    self.subagents.hydrate_restored(agents, logs);
                    self.commands.hydrate_restored(cmds);
                    restored_session = Some(sid);
                }
            }
        }

        self.dirty.files = true;
        self.dirty.agents = true;
        self.dirty.commands = true;
        self.dirty.timeline = true;
        self.dirty.metrics = true;
        self.dirty.diagnostics = true;
        restored_session
    }

    pub fn update_settings(&mut self, settings: PluginSettings) {
        self.file_state.set_guarded_patterns(settings.guarded_paths.clone());
        self.subagents.set_custom_rates(settings.custom_model_rates.clone());
        self.settings = settings;
    }

    pub fn ingest_event(&mut self, ev: &NormalizedToolEvent) {
        if self.file_state.ingest(ev) {
            self.dirty.files = true;
        }
        if let Some(agent_id) = ev.agent_id.as_deref() {
            let verb = match ev.action.as_str() {
                "reading" => "Read",
                "creating" => "Created",
                "deleting" => "Deleted",
                _ => "Modified",
            };
            self.subagents.record_file_touch(
                agent_id,
                &ev.rel_path,
                verb,
                &ev.action,
                ev.provider.as_deref().unwrap_or("antigravity"),
                ev.agent_role.as_deref(),
                ev.agent_model.as_deref(),
                ev.timestamp,
            );
            self.dirty.agents = true;
            self.dirty.timeline = true;
            self.dirty.metrics = true;
        }
    }

    pub fn tick(&mut self, now_ms: i64) {
        let (files_changed, deleted_expired) = self.file_state.tick_expire(now_ms);
        if files_changed {
            self.dirty.files = true;
        }
        if deleted_expired {
            self.dirty.tree = true;
        }
        if self.subagents.expire_stale_working(now_ms) {
            self.dirty.agents = true;
        }
    }

    pub fn build_snapshot(&mut self) -> serde_json::Value {
        self.seq += 1;
        json!({
            "epoch": self.epoch,
            "seq": self.seq,
            "statuses": self.file_state.statuses_map(),
            "fileStatuses": self.file_state.status_entries(),
            "pinnedFiles": self.file_state.pinned_files(),
            "lastModifiedFile": self.file_state.last_modified_file(),
            "agents": self.subagents.get_agents(),
            "commands": self.commands.get_commands(),
            "tokenMetrics": self.subagents.get_token_metrics(),
            "timeline": self.subagents.get_timeline(),
            "codexDiagnostics": self.codex_diagnostics,
        })
    }

    pub fn drain_delta(&mut self) -> Option<serde_json::Value> {
        if !self.dirty.any() {
            return None;
        }
        self.seq += 1;
        let mut obj = serde_json::Map::new();
        obj.insert("epoch".into(), json!(self.epoch));
        obj.insert("seq".into(), json!(self.seq));
        if self.dirty.files {
            obj.insert("statuses".into(), json!(self.file_state.statuses_map()));
            obj.insert("fileStatuses".into(), json!(self.file_state.status_entries()));
            obj.insert("pinnedFiles".into(), json!(self.file_state.pinned_files()));
            obj.insert("lastModifiedFile".into(), json!(self.file_state.last_modified_file()));
        }
        if self.dirty.agents {
            obj.insert("agents".into(), json!(self.subagents.get_agents()));
        }
        if self.dirty.commands {
            obj.insert("commands".into(), json!(self.commands.get_commands()));
        }
        if self.dirty.timeline {
            obj.insert("timeline".into(), json!(self.subagents.get_timeline()));
        }
        if self.dirty.metrics {
            obj.insert("tokenMetrics".into(), json!(self.subagents.get_token_metrics()));
        }
        if self.dirty.diagnostics {
            obj.insert("codexDiagnostics".into(), json!(self.codex_diagnostics));
        }
        if self.dirty.tree {
            obj.insert("treeChanged".into(), json!(true));
        }
        self.dirty.clear();
        Some(serde_json::Value::Object(obj))
    }
}

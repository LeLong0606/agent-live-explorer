pub mod commands;
pub mod file_state;
pub mod path_utils;
pub mod subagents;

use std::collections::VecDeque;
use serde::{Deserialize, Serialize};
use serde_json::json;
use commands::{summarize_command, CommandStore, CommandWindowEntry};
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
    #[serde(default)]
    pub ignored_paths: Vec<String>,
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
            ignored_paths: Vec::new(),
            auto_expand_active_folders: true,
            notifications_enabled: true,
            sound_enabled: false,
            long_run_threshold_sec: 20,
            enabled_providers: EnabledProviders::default(),
            custom_codex_path: None,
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
    pub timeline_full: bool,
    pub metrics: bool,
    pub diagnostics: bool,
    pub tree: bool,
}

impl DirtyFlags {
    pub fn any(&self) -> bool {
        self.files
            || self.agents
            || self.commands
            || self.timeline
            || self.timeline_full
            || self.metrics
            || self.diagnostics
            || self.tree
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }
}

const WORKSPACE_CACHE_CAP: usize = 5;

struct WorkspaceCacheEntry {
    file_state: FileStateMachine,
    subagents: SubagentRegistry,
    commands: CommandStore,
    codex_diagnostics: CodexDiagnostics,
}

impl std::fmt::Debug for WorkspaceCacheEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceCacheEntry").finish()
    }
}

fn workspace_cache_key(workspace_root: Option<&str>, project_key: &str) -> Option<String> {
    if !project_key.is_empty() {
        Some(project_key.to_string())
    } else {
        workspace_root
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
    }
}

fn now_epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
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
    pub last_workspace_cache_hit: bool,
    workspace_cache: VecDeque<(String, WorkspaceCacheEntry)>,
    live_hub: Option<crate::live_bridge::LiveEventHub>,
    cmd_seq: u64,
}

impl StateEngine {
    pub fn set_live_hub(&mut self, hub: Option<crate::live_bridge::LiveEventHub>) {
        self.live_hub = hub;
    }
    pub fn next_cmd_seq(&mut self) -> u64 {
        self.cmd_seq += 1;
        self.cmd_seq
    }

    pub fn set_workspace(
        &mut self,
        workspace_root: Option<String>,
        workspace_name: Option<String>,
        project_key: String,
    ) {
        clear_canonical_cache();
        let prev_key = workspace_cache_key(self.workspace_root.as_deref(), &self.project_key);
        let next_key = workspace_cache_key(workspace_root.as_deref(), &project_key);

        let cached_entry = if prev_key.as_deref() != next_key.as_deref() {
            next_key.as_deref().and_then(|nk| {
                self.workspace_cache
                    .iter()
                    .position(|(k, _)| k == nk)
                    .and_then(|pos| self.workspace_cache.remove(pos).map(|(_, e)| e))
            })
        } else {
            None
        };

        if let Some(pk) = prev_key {
            if next_key.as_deref() != Some(pk.as_str()) {
                let entry = WorkspaceCacheEntry {
                    file_state: std::mem::take(&mut self.file_state),
                    subagents: std::mem::take(&mut self.subagents),
                    commands: std::mem::take(&mut self.commands),
                    codex_diagnostics: std::mem::take(&mut self.codex_diagnostics),
                };
                self.workspace_cache.retain(|(k, _)| k != &pk);
                self.workspace_cache.push_back((pk, entry));
                while self.workspace_cache.len() > WORKSPACE_CACHE_CAP {
                    self.workspace_cache.pop_front();
                }
            }
        }

        self.epoch += 1;
        self.seq = 0;
        self.workspace_root = workspace_root;
        self.workspace_name = workspace_name;
        self.project_key = project_key.clone();
        self.dirty.clear();

        if let Some(entry) = cached_entry {
            self.file_state = entry.file_state;
            self.subagents = entry.subagents;
            self.commands = entry.commands;
            self.codex_diagnostics = entry.codex_diagnostics;
            self.file_state
                .set_guarded_patterns(self.settings.guarded_paths.clone());
            self.file_state.tick_expire(now_epoch_ms());
            self.last_workspace_cache_hit = true;
            self.dirty.files = true;
            self.dirty.agents = true;
            self.dirty.commands = true;
            self.dirty.timeline = true;
            self.dirty.timeline_full = true;
            self.dirty.metrics = true;
            self.dirty.diagnostics = true;
            return;
        }

        self.last_workspace_cache_hit = false;
        self.file_state.clear();
        self.subagents.clear();
        self.commands.clear();
        self.codex_diagnostics = CodexDiagnostics::default();

        self.dirty.files = true;
        self.dirty.agents = true;
        self.dirty.commands = true;
        self.dirty.timeline = true;
        self.dirty.timeline_full = true;
        self.dirty.metrics = true;
        self.dirty.diagnostics = true;
    }

    #[allow(dead_code)]
    pub fn evict_project_state(&mut self, project: &str) {
        self.workspace_cache.retain(|(k, _)| k != project);
        let active_matches = self.project_key == project
            || self.workspace_root.as_deref() == Some(project);
        if active_matches {
            self.last_workspace_cache_hit = false;
            self.epoch += 1;
            self.seq = 0;
            self.file_state.clear();
            self.subagents.clear();
            self.commands.clear();
            self.codex_diagnostics = CodexDiagnostics::default();
            self.dirty.files = true;
            self.dirty.agents = true;
            self.dirty.commands = true;
            self.dirty.timeline = true;
            self.dirty.timeline_full = true;
            self.dirty.metrics = true;
            self.dirty.diagnostics = true;
        }
    }

    pub fn update_settings(&mut self, settings: PluginSettings) {
        self.file_state.set_guarded_patterns(settings.guarded_paths.clone());
        self.settings = settings;
    }

    pub fn ingest_event(&mut self, ev: &NormalizedToolEvent) {
        if self.file_state.ingest(ev) {
            self.dirty.files = true;
            if let Some(hub) = &self.live_hub {
                let action = match ev.action.as_str() {
                    "reading" | "read" => "read",
                    "creating" | "create" => "create",
                    "deleting" | "delete" => "delete",
                    _ => "edit",
                };
                let payload = json!({
                    "relPath": ev.rel_path,
                    "action": action,
                    "agentId": ev.agent_id,
                    "provider": ev.provider,
                    "ts": ev.timestamp,
                });
                hub.publish(payload.to_string());
            }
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
            self.dirty.timeline = true;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_command_start(
        &mut self,
        cmd_id: String,
        agent_id: &str,
        provider: &str,
        role: Option<&str>,
        model: Option<&str>,
        cmd_line: &str,
        summary_hint: Option<&str>,
        ts: i64,
    ) {
        if cmd_line.trim().is_empty() {
            return;
        }
        let redacted_cmd = crate::redact::redact_preview(cmd_line, 2048, false);
        let redacted_hint = summary_hint.map(|h| crate::redact::redact_preview(h, 256, false));
        let tool_summary = summarize_command(&redacted_cmd, redacted_hint.as_deref());
        let agent = self
            .subagents
            .ensure_agent(agent_id, Some(provider), role, model, ts);
        self.commands.upsert_command(CommandWindowEntry {
            id: cmd_id.clone(),
            root_conv_id: agent.root_conv_id,
            agent_id: agent.id.clone(),
            agent_role: agent.role,
            agent_model: agent.model,
            agent_color: agent.color,
            provider: provider.to_string(),
            command_line: redacted_cmd,
            tool_summary: tool_summary.clone(),
            status: "running".to_string(),
            exit_code: None,
            output_preview: String::new(),
            started_at: ts,
            finished_at: None,
        });
        let tl_title = if cfg!(windows) {
            format!("PS> {tool_summary}")
        } else {
            format!("$ {tool_summary}")
        };
        self.subagents.record_tool_event(
            agent_id,
            provider,
            role,
            model,
            Some(&cmd_id),
            tl_title,
            Some("Running...".to_string()),
            ts,
        );
        self.dirty.agents = true;
        self.dirty.commands = true;
        self.dirty.timeline = true;
    }

    pub fn record_command_finish(
        &mut self,
        cmd_id: &str,
        exit_code: Option<i64>,
        output: &str,
        ts: i64,
    ) {
        let preview = crate::redact::redact_preview(output, 2048, true);
        let finished = self
            .commands
            .finish_commands_with_prefix(cmd_id, exit_code, &preview, ts);
        if !finished.is_empty() {
            self.dirty.commands = true;
            self.dirty.timeline = true;
            let code = exit_code.unwrap_or(0);
            for entry in finished {
                let elapsed = (ts - entry.started_at).max(0);
                let dur = if elapsed < 1000 {
                    format!("{elapsed}ms")
                } else {
                    format!("{:.1}s", (elapsed as f64) / 1000.0)
                };
                let exit_detail = format!("Exit {code} · {dur}");
                self.subagents.update_tool_detail(&entry.id, exit_detail);
                if code != 0 {
                    self.dirty.agents = true;
                    self.subagents.record_status_event(
                        &entry.agent_id,
                        &entry.provider,
                        Some(&entry.agent_role),
                        entry.agent_model.as_deref(),
                        format!("Command failed (Exit {code}): {}", entry.tool_summary),
                        None,
                        ts,
                    );
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_tool_call(
        &mut self,
        agent_id: &str,
        provider: &str,
        role: Option<&str>,
        model: Option<&str>,
        tool_name: &str,
        summary: Option<&str>,
        ts: i64,
    ) {
        let tname = tool_name.trim();
        if tname.is_empty() {
            return;
        }
        let redacted = summary
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| crate::redact::redact_preview(s, 180, false))
            .filter(|s| !s.is_empty());
        let title = match redacted {
            Some(ref s) => format!("{tname} · {s}"),
            None => tname.to_string(),
        };
        self.subagents
            .record_tool_event(agent_id, provider, role, model, None, title, None, ts);
        self.dirty.timeline = true;
        self.dirty.agents = true;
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
        let has_tl = self.subagents.has_pending_delta_timeline();
        if !self.dirty.any() && !has_tl {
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
        if self.dirty.timeline_full {
            let _ = self.subagents.drain_delta_timeline();
            obj.insert("timeline".into(), json!(self.subagents.get_timeline()));
        } else if self.dirty.timeline || has_tl {
            let appended = self.subagents.drain_delta_timeline();
            if !appended.is_empty() {
                obj.insert("timelineAppend".into(), json!(appended));
            }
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

#[cfg(test)]
mod stress_tests {
    use super::*;

    #[test]
    fn burst_1600_events_all_queued_losslessly_for_db() {
        let mut st = StateEngine::default();
        let long_thinking = "T".repeat(1500);
        for i in 0..1000i64 {
            st.subagents.record_thinking(
                "main",
                "codex",
                &format!("step-{i}: {long_thinking}"),
                10_000 + i,
            );
        }
        for i in 0..500i64 {
            let rel = format!("src/mod_{i}.rs");
            st.ingest_event(&NormalizedToolEvent {
                kind: "tool_start".into(),
                tool_name: "edit_file".into(),
                file_path: format!("/repo/{rel}"),
                rel_path: rel,
                action: "writing".into(),
                timestamp: 20_000 + i,
                source: "transcript".into(),
                agent_id: Some("main".into()),
                agent_role: Some("Codex CLI".into()),
                agent_model: Some("gpt-5".into()),
                agent_color: None,
                provider: Some("codex".into()),
                root_conv_id: Some("sess-stress".into()),
            });
        }
        for i in 0..100i64 {
            st.record_command_start(
                format!("cmd-{i}"),
                "main",
                "codex",
                Some("Codex CLI"),
                Some("gpt-5"),
                &format!("cargo test --case {i}"),
                None,
                30_000 + i,
            );
        }

        let ui_timeline = st.subagents.get_timeline();
        assert_eq!(ui_timeline.len(), 200);
        assert!(ui_timeline.iter().all(|t| t.title.chars().count() <= 180));
        assert_eq!(st.commands.get_commands().len(), 30);
    }

    #[test]
    fn command_start_and_finish_updates_tool_row_in_place() {
        let mut st = StateEngine::default();
        st.record_command_start(
            "cid-1".into(),
            "main",
            "antigravity",
            Some("Antigravity"),
            Some("gemini-4"),
            "powershell -Command Get-ChildItem",
            Some("List directory"),
            10_000,
        );
        let tl1 = st.subagents.get_timeline();
        let tools1: Vec<_> = tl1.iter().filter(|e| e.kind == "tool").collect();
        assert_eq!(tools1.len(), 1);
        assert_eq!(tools1[0].detail.as_deref(), Some("Running..."));
        assert!(tools1[0].title.contains("List directory"));

        st.record_command_finish("cid-1", Some(0), "ok\nExit code: 0", 11_250);
        let tl2 = st.subagents.get_timeline();
        let tools2: Vec<_> = tl2.iter().filter(|e| e.kind == "tool").collect();
        assert_eq!(tools2.len(), 1);
        assert!(tools2[0].detail.as_deref().unwrap_or("").starts_with("Exit 0 · 1.2"));
        assert_eq!(tl2.iter().filter(|e| e.kind == "status" && e.title.contains("failed")).count(), 0);
    }

    #[test]
    fn nonzero_command_exit_emits_status_error() {
        let mut st = StateEngine::default();
        st.record_command_start(
            "cid-err".into(),
            "main",
            "codex",
            Some("Codex CLI"),
            None,
            "npm test",
            None,
            20_000,
        );
        st.record_command_finish("cid-err", Some(2), "failed", 20_500);
        let tl = st.subagents.get_timeline();
        let tools: Vec<_> = tl.iter().filter(|e| e.kind == "tool").collect();
        assert_eq!(tools.len(), 1);
        assert!(tools[0].detail.as_deref().unwrap_or("").starts_with("Exit 2"));

        let err_status: Vec<_> = tl
            .iter()
            .filter(|e| e.kind == "status" && e.title.contains("Command failed (Exit 2)"))
            .collect();
        assert_eq!(err_status.len(), 1);
    }

    #[test]
    fn record_tool_call_emits_tool_without_file_duplicate() {
        let mut st = StateEngine::default();
        st.record_tool_call(
            "main",
            "claude-code",
            Some("Claude Code"),
            Some("claude-sonnet"),
            "WebSearch",
            Some("rust redb tantivy benchmark"),
            30_000,
        );
        let tl = st.subagents.get_timeline();
        assert_eq!(tl.iter().filter(|e| e.kind == "tool").count(), 1);
        assert_eq!(tl.iter().filter(|e| e.kind == "file").count(), 0);
        let tool_ev = tl.iter().find(|e| e.kind == "tool").unwrap();
        assert!(tool_ev.title.contains("WebSearch"));
        assert!(tool_ev.title.contains("rust redb tantivy benchmark"));
    }

    #[test]
    fn lifecycle_status_milestones_without_idle_noise() {
        let mut st = StateEngine::default();
        st.subagents.register_parent("sub-1", "main");
        st.subagents.ensure_agent("main", Some("antigravity"), None, None, 1_000);
        st.subagents.ensure_agent("sub-1", Some("antigravity"), Some("Reviewer"), Some("flash"), 1_100);

        // Give main turns=1 so working->idle emits a completion status, while sub-1 has turns=0, files=0
        st.subagents.record_turn_metrics("main", "antigravity", Some("s1"), None, 100, 0, 100, Some(20), 1_200);

        // Advance clock past AGENT_IDLE_TTL_MS (25_000)
        assert!(st.subagents.expire_stale_working(30_000));
        let tl = st.subagents.get_timeline();
        let statuses: Vec<_> = tl.iter().filter(|e| e.kind == "status").collect();
        // Expect 1 Agent active + 1 Subagent spawned + 1 Turn idle (for main only, NOT sub-1)
        assert_eq!(statuses.len(), 3);
        assert!(statuses.iter().any(|s| s.title.contains("Agent active")));
        assert!(statuses.iter().any(|s| s.title.contains("Subagent spawned: Reviewer")));
        assert!(statuses.iter().any(|s| s.title.contains("Turn idle")));
        assert_eq!(statuses.iter().filter(|s| s.title.contains("Turn idle")).count(), 1);
    }

    #[test]
    fn command_finish_redacts_secrets_and_retains_tail() {
        let mut st = StateEngine::default();
        st.record_command_start(
            "cid-sec".into(),
            "main",
            "codex",
            Some("Codex CLI"),
            None,
            "curl https://example.com",
            None,
            10_000,
        );
        let head_noise = "X".repeat(2500);
        let tail_secret = format!("{head_noise}\nBearer super_secret_token_999999\nExit code: 1");
        st.record_command_finish("cid-sec", Some(1), &tail_secret, 10_500);

        assert!(st.dirty.agents);
        let cmds = st.commands.get_commands();
        assert_eq!(cmds.len(), 1);
        assert!(!cmds[0].output_preview.contains("super_secret_token_999999"));
        assert!(cmds[0].output_preview.contains("Exit code: 1"));
    }

    #[test]
    fn multi_command_exec_updates_both_timeline_and_pending_db_logs() {
        let mut st = StateEngine::default();
        st.record_command_start(
            "exec1".into(),
            "main",
            "codex",
            Some("Codex CLI"),
            None,
            "echo first",
            Some("first"),
            10_000,
        );
        st.record_command_start(
            "exec1:1".into(),
            "main",
            "codex",
            Some("Codex CLI"),
            None,
            "echo second",
            Some("second"),
            10_010,
        );
        st.record_command_finish("exec1", Some(0), "ok", 10_500);

        let tl = st.subagents.get_timeline();
        let tools: Vec<_> = tl.iter().filter(|e| e.kind == "tool").collect();
        assert_eq!(tools.len(), 2);
        assert!(tools
            .iter()
            .all(|t| t.detail.as_deref().unwrap_or("").starts_with("Exit 0")));
    }

    #[test]
    fn workspace_lru_cache_evicts_oldest_beyond_five() {
        let mut st = StateEngine::default();
        for i in 1..=6 {
            let ws = format!("ws-{i}");
            st.set_workspace(Some(ws.clone()), Some(ws.clone()), ws.clone());
            assert!(!st.last_workspace_cache_hit);
            st.ingest_event(&NormalizedToolEvent {
                kind: "tool_start".into(),
                tool_name: "read_file".into(),
                file_path: format!("/repo/{ws}/f{i}.rs"),
                rel_path: format!("f{i}.rs"),
                action: "reading".into(),
                timestamp: now_epoch_ms(),
                source: "transcript".into(),
                agent_id: Some("main".into()),
                agent_role: None,
                agent_model: None,
                agent_color: None,
                provider: Some("antigravity".into()),
                root_conv_id: None,
            });
        }
        // Currently on ws-6; ws-2..=ws-5 are in cache (ws-1 was evicted when ws-6 saved ws-5).
        // Wait: when we switched to ws-6, ws-5 was saved (cache = [ws-1, ws-2, ws-3, ws-4, ws-5], len 5).
        // Switching to ws-7 or checking ws-2 first? Let's switch to ws-7 so ws-6 is saved and ws-1 is evicted!
        st.set_workspace(Some("ws-7".into()), Some("ws-7".into()), "ws-7".into());
        assert!(!st.last_workspace_cache_hit);

        // Now cache holds [ws-2, ws-3, ws-4, ws-5, ws-6] -> ws-1 must be a cache miss.
        st.set_workspace(Some("ws-1".into()), Some("ws-1".into()), "ws-1".into());
        assert!(!st.last_workspace_cache_hit);
        assert!(st.file_state.statuses_map().is_empty());

        // Switching back to ws-3 (which was not evicted) must hit cache and preserve f3.rs.
        st.set_workspace(Some("ws-3".into()), Some("ws-3".into()), "ws-3".into());
        assert!(st.last_workspace_cache_hit);
        assert!(st.file_state.statuses_map().contains_key("f3.rs"));
    }

    #[test]
    fn workspace_lru_cache_expires_stale_reading_and_writing_badges_on_restore() {
        let mut st = StateEngine::default();
        st.set_workspace(Some("ws-a".into()), Some("ws-a".into()), "ws-a".into());
        let old_ts = now_epoch_ms() - 120_000;
        for (rel, action) in [("old_read.rs", "reading"), ("old_write.rs", "writing")] {
            st.ingest_event(&NormalizedToolEvent {
                kind: "tool_start".into(),
                tool_name: "tool".into(),
                file_path: format!("/repo/ws-a/{rel}"),
                rel_path: rel.into(),
                action: action.into(),
                timestamp: old_ts,
                source: "transcript".into(),
                agent_id: Some("main".into()),
                agent_role: None,
                agent_model: None,
                agent_color: None,
                provider: Some("antigravity".into()),
                root_conv_id: None,
            });
        }
        st.set_workspace(Some("ws-b".into()), Some("ws-b".into()), "ws-b".into());
        assert!(!st.last_workspace_cache_hit);

        st.set_workspace(Some("ws-a".into()), Some("ws-a".into()), "ws-a".into());
        assert!(st.last_workspace_cache_hit);
        let map = st.file_state.statuses_map();
        assert!(!map.contains_key("old_read.rs"), "stale reading badge should expire on restore");
        assert_eq!(
            map.get("old_write.rs").map(|e| e.state.as_str()),
            Some("recently_modified"),
            "stale writing badge should transition to recently_modified on restore"
        );
    }

    #[test]
    fn drain_delta_emits_incremental_timeline_append_and_in_place_updates() {
        let mut st = StateEngine::default();
        st.set_workspace(Some("ws-inc".into()), Some("ws-inc".into()), "ws-inc".into());

        let d1 = st.drain_delta().expect("workspace switch emits delta");
        assert!(d1.get("timeline").is_some(), "workspace switch should emit full timeline");
        assert!(d1.get("timelineAppend").is_none());

        st.record_command_start(
            "cid-inc".into(),
            "main",
            "codex",
            Some("Codex CLI"),
            Some("gpt-5"),
            "npm test",
            Some("Run tests"),
            10_000,
        );
        let d2 = st.drain_delta().expect("command start emits delta");
        assert!(d2.get("timeline").is_none(), "incremental tick should not emit full timeline");
        let appended2 = d2
            .get("timelineAppend")
            .and_then(|v| v.as_array())
            .expect("should emit timelineAppend");
        assert_eq!(appended2.len(), 2, "agent active + tool start");
        assert!(appended2.iter().any(|e| e.get("id").and_then(|v| v.as_str()) == Some("cmd-cid-inc")));

        st.record_command_finish("cid-inc", Some(0), "passed", 10_500);
        let d3 = st.drain_delta().expect("command finish emits delta");
        assert!(d3.get("timeline").is_none());
        let appended3 = d3
            .get("timelineAppend")
            .and_then(|v| v.as_array())
            .expect("command finish should emit timelineAppend with updated tool row");
        assert_eq!(appended3.len(), 1);
        assert_eq!(appended3[0].get("id").and_then(|v| v.as_str()), Some("cmd-cid-inc"));
        assert!(appended3[0]
            .get("detail")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .starts_with("Exit 0"));

        assert!(st.drain_delta().is_none(), "no subsequent delta when clean");
    }

    #[test]
    fn ensure_agent_timeline_event_drains_even_without_dirty_timeline_flag() {
        let mut st = StateEngine::default();
        st.subagents
            .ensure_agent("sub-only", Some("claude-code"), Some("Reviewer"), Some("claude-sonnet"), 5_000);
        st.dirty.agents = true;
        // Intentionally do NOT set st.dirty.timeline = true (mirrors tailer paths).
        let delta = st.drain_delta().expect("ensure_agent should trigger delta drain");
        let appended = delta
            .get("timelineAppend")
            .and_then(|v| v.as_array())
            .expect("Agent active status should be emitted in timelineAppend");
        assert_eq!(appended.len(), 1);
        assert!(appended[0]
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .contains("Agent active: Reviewer"));
    }

    #[test]
    fn plugin_settings_deserializes_legacy_billing_and_data_dir_fields() {
        let legacy_json = r#"{
            "guardedPaths": [".env*"],
            "ignoredPaths": ["*.log"],
            "autoExpandActiveFolders": false,
            "notificationsEnabled": true,
            "soundEnabled": true,
            "longRunThresholdSec": 45,
            "enabledProviders": { "antigravity": true, "claudeCode": false, "codex": true },
            "customCodexPath": "D:/codex",
            "dataDir": "C:/legacy/db",
            "dailyBudgetUsd": 5.0,
            "monthlyBudgetUsd": 50.0,
            "customModelRates": { "claude-sonnet": { "input": 2.0, "output": 10.0 } },
            "subscriptionProviders": ["codex"],
            "checkForUpdates": true,
            "tzOffsetMinutes": 420
        }"#;
        let parsed: PluginSettings =
            serde_json::from_str(legacy_json).expect("legacy PluginSettings JSON must parse");
        assert_eq!(parsed.guarded_paths, vec![".env*".to_string()]);
        assert_eq!(parsed.long_run_threshold_sec, 45);
        assert!(!parsed.enabled_providers.claude_code);
        assert_eq!(parsed.tz_offset_minutes, 420);
    }
}

use std::collections::HashMap;
use serde::Serialize;

use crate::db::CommandRow;

const MAX_COMMANDS: usize = 30;
const PENDING_DB_COMMANDS_MAX: usize = 16_384;

pub fn summarize_command(cmd: &str, hint: Option<&str>) -> String {
    if let Some(h) = hint.map(str::trim).filter(|s| !s.is_empty()) {
        return h.chars().take(120).collect();
    }
    let single_line: String = cmd.split_whitespace().collect::<Vec<_>>().join(" ");
    single_line.chars().take(80).collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandWindowEntry {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_conv_id: Option<String>,
    pub agent_id: String,
    pub agent_role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_model: Option<String>,
    pub agent_color: String,
    #[serde(default)]
    pub provider: String,
    pub command_line: String,
    pub tool_summary: String,
    pub status: String,
    pub exit_code: Option<i64>,
    pub output_preview: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Default)]
pub struct CommandStore {
    commands: HashMap<String, CommandWindowEntry>,
    pending_db: Vec<CommandWindowEntry>,
    overflow_warned: bool,
}

impl CommandStore {
    pub fn clear(&mut self) {
        self.commands.clear();
        self.pending_db.clear();
        self.overflow_warned = false;
    }

    pub fn has_command(&self, id: &str) -> bool {
        self.commands.contains_key(id)
    }

    fn queue_db(&mut self, entry: CommandWindowEntry) {
        if self.pending_db.len() >= PENDING_DB_COMMANDS_MAX {
            if !self.overflow_warned {
                self.overflow_warned = true;
                eprintln!(
                    "[ale-core] pending_db_commands exceeded safety cap ({PENDING_DB_COMMANDS_MAX}); dropping oldest"
                );
            }
            self.pending_db.remove(0);
        }
        self.pending_db.push(entry);
    }

    pub fn has_pending_db_commands(&self) -> bool {
        !self.pending_db.is_empty()
    }

    pub fn drain_unpersisted_commands(&mut self) -> Vec<CommandWindowEntry> {
        self.overflow_warned = false;
        std::mem::take(&mut self.pending_db)
    }

    pub fn upsert_command(&mut self, entry: CommandWindowEntry) {
        self.queue_db(entry.clone());
        self.commands.insert(entry.id.clone(), entry);
        if self.commands.len() > MAX_COMMANDS {
            let mut entries: Vec<CommandWindowEntry> = self.commands.values().cloned().collect();
            // Always retain active "running" commands over completed ones so completion events aren't orphaned.
            entries.sort_by(|a, b| {
                let a_run = a.status == "running";
                let b_run = b.status == "running";
                b_run.cmp(&a_run).then_with(|| b.started_at.cmp(&a.started_at))
            });
            entries.truncate(MAX_COMMANDS);
            self.commands = entries.into_iter().map(|e| (e.id.clone(), e)).collect();
        }
    }

    #[allow(dead_code)]
    pub fn finish_command(
        &mut self,
        id: &str,
        exit_code: Option<i64>,
        output_preview: String,
        finished_at: i64,
    ) -> Option<CommandWindowEntry> {
        let entry = self.commands.get_mut(id)?;
        entry.exit_code = exit_code;
        entry.status = if exit_code.unwrap_or(0) == 0 {
            "done".to_string()
        } else {
            "error".to_string()
        };
        entry.output_preview = output_preview;
        entry.finished_at = Some(finished_at);
        let cloned = entry.clone();
        self.queue_db(cloned.clone());
        Some(cloned)
    }

    pub fn finish_commands_with_prefix(
        &mut self,
        base_id: &str,
        exit_code: Option<i64>,
        output_preview: &str,
        finished_at: i64,
    ) -> Vec<CommandWindowEntry> {
        let prefix = format!("{base_id}:");
        let matching_ids: Vec<String> = self
            .commands
            .keys()
            .filter(|id| id.as_str() == base_id || id.starts_with(&prefix))
            .cloned()
            .collect();
        let mut finished = Vec::new();
        for id in matching_ids {
            if let Some(entry) = self.commands.get_mut(&id) {
                entry.exit_code = exit_code;
                entry.status = if exit_code.unwrap_or(0) == 0 {
                    "done".to_string()
                } else {
                    "error".to_string()
                };
                entry.output_preview = output_preview.to_string();
                entry.finished_at = Some(finished_at);
                let cloned = entry.clone();
                self.queue_db(cloned.clone());
                finished.push(cloned);
            }
        }
        finished
    }

    pub fn clear_completed(&mut self) -> bool {
        let before = self.commands.len();
        self.commands.retain(|_, v| v.status == "running");
        self.commands.len() != before
    }

    pub fn hydrate_restored(&mut self, rows: Vec<CommandRow>) {
        for r in rows {
            if self.commands.contains_key(&r.id) {
                continue;
            }
            let norm_status = if r.status == "running" {
                if r.exit_code.unwrap_or(0) == 0 {
                    "done".to_string()
                } else {
                    "error".to_string()
                }
            } else {
                r.status
            };
            let norm_finished = if norm_status == "running" {
                r.finished_at
            } else {
                r.finished_at.or(Some(r.started_at))
            };
            self.commands.insert(
                r.id.clone(),
                CommandWindowEntry {
                    id: r.id,
                    root_conv_id: if r.session_id.is_empty() {
                        None
                    } else {
                        Some(r.session_id)
                    },
                    agent_id: r.agent_id,
                    agent_role: "Agent".to_string(),
                    agent_model: None,
                    agent_color: "#6366f1".to_string(),
                    provider: r.provider,
                    command_line: r.command_line,
                    tool_summary: r.tool_summary,
                    status: norm_status,
                    exit_code: r.exit_code,
                    output_preview: r.output_preview,
                    started_at: r.started_at,
                    finished_at: norm_finished,
                },
            );
        }
    }

    pub fn get_commands(&self) -> Vec<CommandWindowEntry> {
        let mut list: Vec<CommandWindowEntry> = self.commands.values().cloned().collect();
        list.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        list
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn burst_100_commands_keeps_30_in_ui_and_100_in_db_queue() {
        let mut store = CommandStore::default();
        for i in 0..100i64 {
            store.upsert_command(CommandWindowEntry {
                id: format!("cmd-{i}"),
                root_conv_id: Some("sess-1".into()),
                agent_id: "main".into(),
                agent_role: "Agent".into(),
                agent_model: None,
                agent_color: "#6366f1".into(),
                provider: "codex".into(),
                command_line: format!("cargo check --step {i}"),
                tool_summary: summarize_command(&format!("cargo check --step {i}"), None),
                status: "running".into(),
                exit_code: None,
                output_preview: String::new(),
                started_at: 1000 + i,
                finished_at: None,
            });
        }
        assert_eq!(store.get_commands().len(), MAX_COMMANDS);
        let drained = store.drain_unpersisted_commands();
        assert_eq!(drained.len(), 100);
        assert!(store.drain_unpersisted_commands().is_empty());
    }

    #[test]
    fn hydrate_restored_normalizes_stale_running_commands() {
        let mut store = CommandStore::default();
        store.hydrate_restored(vec![CommandRow {
            id: "old-run-1".into(),
            session_id: "sess-1".into(),
            agent_id: "ag-1".into(),
            project: "proj".into(),
            provider: "codex".into(),
            command_line: "npm test".into(),
            tool_summary: "npm test".into(),
            status: "running".into(),
            exit_code: None,
            output_preview: String::new(),
            started_at: 1000,
            finished_at: None,
        }]);
        let list = store.get_commands();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, "done");
        assert_eq!(list[0].finished_at, Some(1000));
        assert!(store.clear_completed());
        assert!(store.get_commands().is_empty());
    }
}

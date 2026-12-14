use std::collections::HashMap;
use serde::Serialize;

use crate::db::CommandRow;

const MAX_COMMANDS: usize = 30;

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
}

impl CommandStore {
    pub fn clear(&mut self) {
        self.commands.clear();
    }

    pub fn upsert_command(&mut self, entry: CommandWindowEntry) {
        self.commands.insert(entry.id.clone(), entry);
        if self.commands.len() > MAX_COMMANDS {
            let mut entries: Vec<CommandWindowEntry> = self.commands.values().cloned().collect();
            entries.sort_by(|a, b| b.started_at.cmp(&a.started_at));
            entries.truncate(MAX_COMMANDS);
            self.commands = entries.into_iter().map(|e| (e.id.clone(), e)).collect();
        }
    }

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
        Some(entry.clone())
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
                    command_line: r.command_line,
                    tool_summary: r.tool_summary,
                    status: r.status,
                    exit_code: r.exit_code,
                    output_preview: r.output_preview,
                    started_at: r.started_at,
                    finished_at: r.finished_at,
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

use std::collections::HashMap;
use serde::Serialize;

const MAX_COMMANDS: usize = 30;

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
}

impl CommandStore {
    pub fn clear(&mut self) {
        self.commands.clear();
    }

    pub fn has_command(&self, id: &str) -> bool {
        self.commands.contains_key(id)
    }

    pub fn upsert_command(&mut self, entry: CommandWindowEntry) {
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
        Some(entry.clone())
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
                finished.push(entry.clone());
            }
        }
        finished
    }

    pub fn clear_completed(&mut self) -> bool {
        let before = self.commands.len();
        self.commands.retain(|_, v| v.status == "running");
        self.commands.len() != before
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
    fn burst_100_commands_caps_in_memory_store_at_max() {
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
    }
}

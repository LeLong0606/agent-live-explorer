use std::collections::HashMap;
use serde::{Deserialize, Serialize};

use super::path_utils::{is_guarded_path, is_secret_file};

pub const READING_TTL_MS: i64 = 12_000;
pub const WRITING_TTL_MS: i64 = 18_000;
pub const RECENTLY_MODIFIED_TTL_MS: i64 = 60_000;
pub const PINNED_MAX: usize = 30;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedToolEvent {
    pub kind: String,
    pub tool_name: String,
    pub file_path: String,
    pub rel_path: String,
    pub action: String,
    pub timestamp: i64,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_conv_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatusEntry {
    pub rel_path: String,
    pub state: String,
    pub is_guarded: bool,
    pub is_secret: bool,
    pub last_tool_name: String,
    pub last_source: String,
    pub updated_at: i64,
    pub started_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_conv_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<u64>,
}

#[derive(Debug, Default)]
pub struct FileStateMachine {
    entries: HashMap<String, FileStatusEntry>,
    guarded_patterns: Vec<String>,
    last_modified_file: Option<String>,
}

impl FileStateMachine {
    pub fn set_guarded_patterns(&mut self, patterns: Vec<String>) {
        self.guarded_patterns = patterns;
        for entry in self.entries.values_mut() {
            entry.is_guarded = is_guarded_path(&entry.rel_path, &self.guarded_patterns);
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.last_modified_file = None;
    }

    pub fn ingest(&mut self, ev: &NormalizedToolEvent) -> bool {
        if ev.rel_path.is_empty() {
            return false;
        }
        let next_state = match ev.action.as_str() {
            "reading" | "writing" | "creating" | "deleting" | "recently_modified" => {
                ev.action.clone()
            }
            _ => return false,
        };
        let is_write = matches!(
            next_state.as_str(),
            "writing" | "creating" | "deleting" | "recently_modified"
        );
        if is_write {
            self.last_modified_file = Some(ev.rel_path.clone());
        }

        let is_guarded = is_guarded_path(&ev.rel_path, &self.guarded_patterns);
        let is_secret = is_secret_file(&ev.rel_path);
        let started_at = self
            .entries
            .get(&ev.rel_path)
            .map(|e| e.started_at)
            .unwrap_or(ev.timestamp);

        let entry = FileStatusEntry {
            rel_path: ev.rel_path.clone(),
            state: next_state,
            is_guarded,
            is_secret,
            last_tool_name: ev.tool_name.clone(),
            last_source: ev.source.clone(),
            updated_at: ev.timestamp,
            started_at,
            agent_id: ev.agent_id.clone(),
            agent_role: ev.agent_role.clone(),
            agent_model: ev.agent_model.clone(),
            agent_color: ev.agent_color.clone(),
            provider: ev.provider.clone(),
            root_conv_id: ev.root_conv_id.clone(),
            added: None,
            removed: None,
        };
        self.entries.insert(ev.rel_path.clone(), entry);
        true
    }

    pub fn tick_expire(&mut self, now_ms: i64) -> bool {
        let mut changed = false;
        let mut to_remove = Vec::new();
        for (k, entry) in self.entries.iter_mut() {
            let age = now_ms - entry.updated_at;
            match entry.state.as_str() {
                "reading" if age > READING_TTL_MS => {
                    to_remove.push(k.clone());
                    changed = true;
                }
                "writing" | "creating" | "deleting" if age > WRITING_TTL_MS => {
                    entry.state = "recently_modified".to_string();
                    entry.updated_at = now_ms;
                    changed = true;
                }
                "recently_modified" if age > RECENTLY_MODIFIED_TTL_MS => {
                    to_remove.push(k.clone());
                    changed = true;
                }
                _ => {}
            }
        }
        for k in to_remove {
            self.entries.remove(&k);
        }
        changed
    }

    pub fn statuses_map(&self) -> HashMap<String, FileStatusEntry> {
        self.entries.clone()
    }

    pub fn status_entries(&self) -> Vec<FileStatusEntry> {
        let mut list: Vec<FileStatusEntry> = self.entries.values().cloned().collect();
        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        list
    }

    pub fn pinned_files(&self) -> Vec<FileStatusEntry> {
        let mut list = self.status_entries();
        list.truncate(PINNED_MAX);
        list
    }

    pub fn last_modified_file(&self) -> Option<String> {
        self.last_modified_file.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expires_reading_and_transitions_writing_to_recently_modified() {
        let mut fsm = FileStateMachine::default();
        fsm.ingest(&NormalizedToolEvent {
            kind: "tool_start".into(),
            tool_name: "read".into(),
            file_path: "C:/ws/a.ts".into(),
            rel_path: "a.ts".into(),
            action: "reading".into(),
            timestamp: 1_000,
            source: "transcript".into(),
            agent_id: None,
            agent_role: None,
            agent_model: None,
            agent_color: None,
            provider: Some("codex".into()),
            root_conv_id: None,
        });
        fsm.ingest(&NormalizedToolEvent {
            kind: "tool_start".into(),
            tool_name: "write".into(),
            file_path: "C:/ws/b.ts".into(),
            rel_path: "b.ts".into(),
            action: "writing".into(),
            timestamp: 1_000,
            source: "transcript".into(),
            agent_id: None,
            agent_role: None,
            agent_model: None,
            agent_color: None,
            provider: Some("codex".into()),
            root_conv_id: None,
        });

        assert!(fsm.tick_expire(25_000));
        let map = fsm.statuses_map();
        assert!(!map.contains_key("a.ts"));
        assert_eq!(map.get("b.ts").map(|e| e.state.as_str()), Some("recently_modified"));
    }
}

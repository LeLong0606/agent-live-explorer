use std::collections::HashMap;
use serde::{Deserialize, Serialize};

use super::path_utils::{is_guarded_path, is_secret_file};

pub const READING_TTL_MS: i64 = 20_000;
pub const WRITING_TTL_MS: i64 = 12_000;
pub const RECENTLY_MODIFIED_TTL_MS: i64 = 30_000;
pub const CREATING_MAX_MS: i64 = 15_000;
pub const PINNED_MAX: usize = 30;

fn state_priority(state: &str) -> u8 {
    match state {
        "deleting" => 5,
        "creating" => 4,
        "writing" => 3,
        "reading" => 2,
        "recently_modified" => 1,
        _ => 0,
    }
}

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
            "created" => "recently_modified".to_string(),
            _ => return false,
        };
        let is_write = matches!(
            next_state.as_str(),
            "writing" | "creating" | "deleting" | "recently_modified"
        );
        if is_write {
            self.last_modified_file = Some(ev.rel_path.clone());
        }

        let existing = self.entries.get(&ev.rel_path);
        let from_watch = ev.source == "fs-watch";
        let preserve_transcript_owner = from_watch
            && existing.is_some_and(|e| {
                e.last_source != "fs-watch"
                    && ev.timestamp.saturating_sub(e.updated_at) <= WRITING_TTL_MS
                    && matches!(
                        e.state.as_str(),
                        "reading" | "writing" | "creating" | "deleting"
                    )
            });

        let final_state = if let Some(prev) = existing {
            if from_watch && prev.state == "creating" && next_state == "writing" {
                "creating".to_string()
            } else if next_state == "reading"
                && matches!(prev.state.as_str(), "writing" | "creating" | "deleting")
            {
                prev.state.clone()
            } else {
                next_state
            }
        } else {
            next_state
        };

        let is_guarded = is_guarded_path(&ev.rel_path, &self.guarded_patterns);
        let is_secret = is_secret_file(&ev.rel_path);
        let started_at = existing.map(|e| e.started_at).unwrap_or(ev.timestamp);
        // External touches (fs-watch) or follow-up reads that merely reinforce an
        // existing write-ish state must not restart its TTL clock, otherwise a file
        // stays pinned in `creating` forever while anything keeps touching it.
        let keep_clock = existing.is_some_and(|p| {
            p.state == final_state
                && (from_watch || (ev.action == "reading" && p.state != "reading"))
        });
        let updated_at = if keep_clock {
            existing.map(|e| e.updated_at).unwrap_or(ev.timestamp)
        } else {
            ev.timestamp
        };

        let entry = FileStatusEntry {
            rel_path: ev.rel_path.clone(),
            state: final_state,
            is_guarded,
            is_secret,
            last_tool_name: if preserve_transcript_owner {
                existing.unwrap().last_tool_name.clone()
            } else {
                ev.tool_name.clone()
            },
            last_source: if preserve_transcript_owner {
                existing.unwrap().last_source.clone()
            } else {
                ev.source.clone()
            },
            updated_at,
            started_at,
            agent_id: if preserve_transcript_owner {
                existing.unwrap().agent_id.clone()
            } else {
                ev.agent_id.clone()
            },
            agent_role: if preserve_transcript_owner {
                existing.unwrap().agent_role.clone()
            } else {
                ev.agent_role.clone()
            },
            agent_model: if preserve_transcript_owner {
                existing.unwrap().agent_model.clone()
            } else {
                ev.agent_model.clone()
            },
            agent_color: if preserve_transcript_owner {
                existing.unwrap().agent_color.clone()
            } else {
                ev.agent_color.clone()
            },
            provider: if preserve_transcript_owner {
                existing.unwrap().provider.clone()
            } else {
                ev.provider.clone()
            },
            root_conv_id: if preserve_transcript_owner {
                existing.unwrap().root_conv_id.clone()
            } else {
                ev.root_conv_id.clone()
            },
            added: None,
            removed: None,
        };
        self.entries.insert(ev.rel_path.clone(), entry);
        true
    }

    /// Returns (changed, deleted_entry_expired).
    pub fn tick_expire(&mut self, now_ms: i64) -> (bool, bool) {
        let mut changed = false;
        let mut deleted_expired = false;
        let mut to_remove = Vec::new();
        for (k, entry) in self.entries.iter_mut() {
            let age = now_ms - entry.updated_at;
            match entry.state.as_str() {
                "reading" if age > READING_TTL_MS => {
                    to_remove.push(k.clone());
                    changed = true;
                }
                "deleting" if age > WRITING_TTL_MS => {
                    to_remove.push(k.clone());
                    changed = true;
                    deleted_expired = true;
                }
                "writing" | "creating"
                    if age > WRITING_TTL_MS
                        || (entry.state == "creating"
                            && now_ms - entry.started_at > CREATING_MAX_MS) =>
                {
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
            if self.last_modified_file.as_deref() == Some(k.as_str()) {
                self.last_modified_file = None;
            }
        }
        (changed, deleted_expired)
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
        let mut list: Vec<FileStatusEntry> = self.entries.values().cloned().collect();
        list.sort_by(|a, b| {
            state_priority(&b.state)
                .cmp(&state_priority(&a.state))
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });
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

        assert!(fsm.tick_expire(27_000).0);
        let map = fsm.statuses_map();
        assert!(!map.contains_key("a.ts"));
        assert_eq!(map.get("b.ts").map(|e| e.state.as_str()), Some("recently_modified"));
    }

    #[test]
    fn preserves_creating_owner_across_watch_and_expires_deleting_directly() {
        let mut fsm = FileStateMachine::default();
        fsm.ingest(&NormalizedToolEvent {
            kind: "tool_start".into(),
            tool_name: "write_file".into(),
            file_path: "C:/ws/new.ts".into(),
            rel_path: "new.ts".into(),
            action: "creating".into(),
            timestamp: 1_000,
            source: "transcript".into(),
            agent_id: Some("conv-1".into()),
            agent_role: Some("Antigravity".into()),
            agent_model: None,
            agent_color: None,
            provider: Some("antigravity".into()),
            root_conv_id: Some("root-1".into()),
        });
        // Subsequent fs-watch event must keep creating state and transcript owner
        fsm.ingest(&NormalizedToolEvent {
            kind: "fs_change".into(),
            tool_name: "ale_core_watch".into(),
            file_path: "C:/ws/new.ts".into(),
            rel_path: "new.ts".into(),
            action: "writing".into(),
            timestamp: 1_200,
            source: "fs-watch".into(),
            agent_id: None,
            agent_role: None,
            agent_model: None,
            agent_color: None,
            provider: None,
            root_conv_id: None,
        });
        let entry = fsm.statuses_map().get("new.ts").cloned().unwrap();
        assert_eq!(entry.state, "creating");
        assert_eq!(entry.root_conv_id.as_deref(), Some("root-1"));

        // Follow-up read must not downgrade creating -> reading
        fsm.ingest(&NormalizedToolEvent {
            kind: "tool_start".into(),
            tool_name: "read_file".into(),
            file_path: "C:/ws/new.ts".into(),
            rel_path: "new.ts".into(),
            action: "reading".into(),
            timestamp: 2_000,
            source: "transcript".into(),
            agent_id: Some("conv-1".into()),
            agent_role: None,
            agent_model: None,
            agent_color: None,
            provider: None,
            root_conv_id: Some("root-1".into()),
        });
        assert_eq!(fsm.statuses_map()["new.ts"].state, "creating");

        // Deleting expires directly after WRITING_TTL_MS instead of becoming recently_modified
        fsm.ingest(&NormalizedToolEvent {
            kind: "fs_change".into(),
            tool_name: "ale_core_watch".into(),
            file_path: "C:/ws/gone.ts".into(),
            rel_path: "gone.ts".into(),
            action: "deleting".into(),
            timestamp: 1_000,
            source: "fs-watch".into(),
            agent_id: None,
            agent_role: None,
            agent_model: None,
            agent_color: None,
            provider: None,
            root_conv_id: None,
        });
        let (changed, deleted_expired) = fsm.tick_expire(30_000);
        assert!(changed && deleted_expired);
        assert!(!fsm.statuses_map().contains_key("gone.ts"));
    }

    fn watch_ev(rel: &str, ts: i64) -> NormalizedToolEvent {
        NormalizedToolEvent {
            kind: "fs_change".into(),
            tool_name: "ale_core_watch".into(),
            file_path: format!("C:/ws/{rel}"),
            rel_path: rel.into(),
            action: "writing".into(),
            timestamp: ts,
            source: "fs-watch".into(),
            agent_id: None,
            agent_role: None,
            agent_model: None,
            agent_color: None,
            provider: None,
            root_conv_id: None,
        }
    }

    #[test]
    fn repeated_fs_watch_touches_do_not_pin_creating_and_expiry_clears_last_modified() {
        let mut fsm = FileStateMachine::default();
        fsm.ingest(&NormalizedToolEvent {
            kind: "tool_start".into(),
            tool_name: "write_file".into(),
            file_path: "C:/ws/new.ts".into(),
            rel_path: "new.ts".into(),
            action: "creating".into(),
            timestamp: 1_000,
            source: "transcript".into(),
            agent_id: Some("c1".into()),
            agent_role: None,
            agent_model: None,
            agent_color: None,
            provider: None,
            root_conv_id: None,
        });
        // Formatter/linter keeps touching the file every 5s.
        for i in 1..=4 {
            fsm.ingest(&watch_ev("new.ts", 1_000 + i * 5_000));
        }
        assert_eq!(fsm.statuses_map()["new.ts"].state, "creating");
        // 15s+ after creation it must leave `creating` regardless of touches.
        let (changed, _) = fsm.tick_expire(1_000 + 16_000);
        assert!(changed);
        assert_eq!(fsm.statuses_map()["new.ts"].state, "recently_modified");
        assert_eq!(fsm.last_modified_file().as_deref(), Some("new.ts"));
        // ...and is removed (clearing last_modified_file) after the saved TTL.
        fsm.tick_expire(1_000 + 16_000 + RECENTLY_MODIFIED_TTL_MS + 1);
        assert!(!fsm.statuses_map().contains_key("new.ts"));
        assert_eq!(fsm.last_modified_file(), None);
    }
}

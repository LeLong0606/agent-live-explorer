use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::state::file_state::NormalizedToolEvent;
use crate::state::path_utils::{is_inside_workspace, is_shared_system_path, to_workspace_relative};
use crate::state::StateEngine;

use super::{home_dir, now_ms, read_range, WorkspaceAffinity, ACTIVE_TRANSCRIPT_WINDOW_MS, MAX_POLL_CHUNK_BYTES};

const PATH_ARG_KEYS: &[&str] = &[
    "Path",
    "path",
    "file_path",
    "filePath",
    "SearchPath",
    "Directory",
    "target_file",
];

#[derive(Debug)]
struct Cursor {
    offset: u64,
    partial: String,
    conv_id: String,
    model: Option<String>,
    affinity: WorkspaceAffinity,
    seen_steps: HashSet<String>,
}

#[derive(Debug, Default)]
pub struct AntigravityTailer {
    brain_dir: Option<PathBuf>,
    cursors: HashMap<PathBuf, Cursor>,
    matched_convs: HashSet<String>,
}

impl AntigravityTailer {
    pub fn new(brain_dir: Option<PathBuf>) -> Self {
        Self {
            brain_dir,
            cursors: HashMap::new(),
            matched_convs: HashSet::new(),
        }
    }

    fn resolve_brain_dir(&self) -> PathBuf {
        if let Some(ref p) = self.brain_dir {
            return p.clone();
        }
        home_dir().join(".gemini").join("antigravity-cli").join("brain")
    }

    pub fn discover(&mut self, seek_to_end: bool) {
        let root = self.resolve_brain_dir();
        let Ok(entries) = fs::read_dir(&root) else {
            return;
        };
        let cutoff = now_ms() - ACTIVE_TRANSCRIPT_WINDOW_MS;
        let mut active = HashSet::new();

        for entry in entries.flatten() {
            let transcript = entry
                .path()
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            let Ok(meta) = fs::metadata(&transcript) else {
                continue;
            };
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if mtime_ms < cutoff {
                continue;
            }
            active.insert(transcript.clone());
            if !self.cursors.contains_key(&transcript) {
                let conv_id = entry.file_name().to_string_lossy().into_owned();
                let pre_matched = self.matched_convs.contains(&conv_id);
                self.cursors.insert(
                    transcript,
                    Cursor {
                        offset: if seek_to_end { meta.len() } else { 0 },
                        partial: String::new(),
                        conv_id,
                        model: None,
                        affinity: if pre_matched {
                            WorkspaceAffinity::Match
                        } else {
                            WorkspaceAffinity::Unknown
                        },
                        seen_steps: HashSet::new(),
                    },
                );
            }
        }
        self.cursors.retain(|p, _| active.contains(p));
    }

    pub fn hydrate(&mut self, state: &mut StateEngine) {
        self.matched_convs.clear();
        for c in self.cursors.values_mut() {
            c.affinity = WorkspaceAffinity::Unknown;
        }
        if state.workspace_root.is_none() || !state.settings.enabled_providers.antigravity {
            return;
        }
        self.discover(true);
    }

    pub fn poll(&mut self, state: &mut StateEngine) {
        if !state.settings.enabled_providers.antigravity || self.cursors.is_empty() {
            return;
        }
        let ws_root = state.workspace_root.clone();
        let paths: Vec<PathBuf> = self.cursors.keys().cloned().collect();
        for path in paths {
            let Some(cursor) = self.cursors.get_mut(&path) else {
                continue;
            };
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            let size = meta.len();
            if size < cursor.offset {
                cursor.offset = 0;
                cursor.partial.clear();
            }
            if size == cursor.offset {
                continue;
            }
            let remaining = (size - cursor.offset) as usize;
            let to_read = remaining.min(MAX_POLL_CHUNK_BYTES);
            let Ok(mut buf) = read_range(&path, cursor.offset, to_read) else {
                continue;
            };
            if remaining > MAX_POLL_CHUNK_BYTES {
                if let Some(pos) = buf.iter().rposition(|&b| b == b'\n') {
                    buf.truncate(pos + 1);
                }
            }
            cursor.offset += buf.len() as u64;
            let chunk = format!("{}{}", cursor.partial, String::from_utf8_lossy(&buf));
            let mut lines: Vec<&str> = chunk.split('\n').collect();
            cursor.partial = lines.pop().unwrap_or("").to_string();

            for raw in lines {
                let t = raw.trim();
                if t.is_empty() {
                    continue;
                }
                Self::process_line(cursor, &mut self.matched_convs, t, ws_root.as_deref(), state);
            }
        }
    }

    fn process_line(
        cursor: &mut Cursor,
        matched_convs: &mut HashSet<String>,
        raw_json: &str,
        ws_root: Option<&str>,
        state: &mut StateEngine,
    ) {
        let Ok(v) = serde_json::from_str::<Value>(raw_json) else {
            return;
        };
        if let Some(m) = v.get("model").and_then(|x| x.as_str()) {
            cursor.model = Some(m.to_string());
        }
        let ts = now_ms();

        if let Some(tcs) = v.get("tool_calls").and_then(|x| x.as_array()) {
            if let Some(root) = ws_root {
                for tc in tcs {
                    if let Some(args) = tc.get("args").and_then(|x| x.as_object()) {
                        for k in PATH_ARG_KEYS {
                            if let Some(p) = args.get(*k).and_then(|x| x.as_str()) {
                                if is_inside_workspace(p, root) {
                                    cursor.affinity = WorkspaceAffinity::Match;
                                    matched_convs.insert(cursor.conv_id.clone());
                                } else if cursor.affinity == WorkspaceAffinity::Unknown
                                    && Path::new(p).is_absolute()
                                    && !is_shared_system_path(p)
                                {
                                    cursor.affinity = WorkspaceAffinity::Other;
                                }
                            }
                        }
                    }
                }
            }

            if cursor.affinity == WorkspaceAffinity::Match {
                if let Some(root) = ws_root {
                    for tc in tcs {
                        let name = tc.get("name").and_then(|x| x.as_str()).unwrap_or("");
                        let action = match name {
                            "read_file" | "view_file" | "grep_search" | "find_by_name" | "list_dir" => "reading",
                            "write_file" | "write_to_file" => "creating",
                            "edit_file" | "replace_file_content" | "multi_replace_file_content" => "writing",
                            _ => continue,
                        };
                        if let Some(args) = tc.get("args").and_then(|x| x.as_object()) {
                            for k in PATH_ARG_KEYS {
                                if let Some(p) = args.get(*k).and_then(|x| x.as_str()) {
                                    if let Some(rel) = to_workspace_relative(p, root) {
                                        if !rel.is_empty() {
                                            let ev = NormalizedToolEvent {
                                                kind: "tool_start".into(),
                                                tool_name: name.to_string(),
                                                file_path: p.to_string(),
                                                rel_path: rel,
                                                action: action.to_string(),
                                                timestamp: ts,
                                                source: "transcript".into(),
                                                agent_id: Some(cursor.conv_id.clone()),
                                                agent_role: Some("Antigravity".into()),
                                                agent_model: cursor.model.clone(),
                                                agent_color: None,
                                                provider: Some("antigravity".into()),
                                                root_conv_id: Some(cursor.conv_id.clone()),
                                            };
                                            state.ingest_event(&ev);
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if cursor.affinity == WorkspaceAffinity::Match {
            if let Some(thinking) = v.get("thinking").and_then(|x| x.as_str()) {
                state.subagents.record_thinking(&cursor.conv_id, "antigravity", thinking, ts);
                state.dirty.agents = true;
                state.dirty.timeline = true;
            }
            if let Some(in_tok) = v.get("input_tokens").and_then(|x| x.as_u64()) {
                let step = v.get("step_index").and_then(|x| x.as_u64()).map(|n| n.to_string());
                let cache = v.get("cache_read_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                let out_tok = v.get("output_tokens").and_then(|x| x.as_u64());
                let key = step.unwrap_or_else(|| format!("t:{ts}"));
                if cursor.seen_steps.insert(key.clone())
                    && state.subagents.record_turn_metrics(
                        &cursor.conv_id,
                        "antigravity",
                        Some(&key),
                        cursor.model.as_deref(),
                        in_tok,
                        cache,
                        in_tok,
                        out_tok,
                        ts,
                    )
                {
                    state.dirty.agents = true;
                    state.dirty.metrics = true;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn polls_antigravity_transcript_and_updates_state() {
        let root = std::env::temp_dir().join(format!("ale-agy-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("repo");
        let brain = root.join("brain");
        let conv = brain.join("conv-1").join(".system_generated").join("logs");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&conv).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let file_str = ws.join("src.rs").to_string_lossy().into_owned();
        let transcript = conv.join("transcript.jsonl");
        let line = serde_json::json!({
            "step_index": 1,
            "model": "gemini-pro",
            "input_tokens": 1200,
            "cache_read_tokens": 400,
            "output_tokens": 100,
            "tool_calls": [{ "name": "read_file", "args": { "Path": file_str } }]
        });
        fs::write(&transcript, format!("{line}\n")).unwrap();

        let mut tailer = AntigravityTailer::new(Some(brain));
        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str);
        tailer.discover(false);
        tailer.poll(&mut state);

        assert!(state.file_state.statuses_map().contains_key("src.rs"));
        assert_eq!(state.subagents.get_agents().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }
}

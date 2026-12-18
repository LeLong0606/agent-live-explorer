use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::state::file_state::NormalizedToolEvent;
use crate::state::path_utils::{is_inside_workspace, is_shared_system_path, to_workspace_relative};
use crate::state::StateEngine;

use super::cmd_parser::extract_workspace_file_actions;
use super::{
    home_dir, now_ms, read_range, PendingTextBatch, WorkspaceAffinity,
    ACTIVE_TRANSCRIPT_WINDOW_MS, MAX_POLL_CHUNK_BYTES, TAIL_HYDRATE_BYTES,
};

#[derive(Debug)]
struct ClaudeCursor {
    offset: u64,
    partial: String,
    conv_id: String,
    parent_conv_id: Option<String>,
    affinity: WorkspaceAffinity,
    seen_tool_ids: HashSet<String>,
}

#[derive(Debug, Default)]
pub struct ClaudeTailer {
    projects_dir: Option<PathBuf>,
    cursors: HashMap<PathBuf, ClaudeCursor>,
    matched_convs: HashSet<String>,
}

impl ClaudeTailer {
    pub fn new(projects_dir: Option<PathBuf>) -> Self {
        Self {
            projects_dir,
            cursors: HashMap::new(),
            matched_convs: HashSet::new(),
        }
    }

    fn resolve_projects_dir(&self) -> PathBuf {
        if let Some(ref p) = self.projects_dir {
            return p.clone();
        }
        home_dir().join(".claude").join("projects")
    }

    pub fn discover(&mut self, seek_to_end: bool) {
        let root = self.resolve_projects_dir();
        let Ok(proj_entries) = fs::read_dir(&root) else {
            return;
        };
        let cutoff = now_ms() - ACTIVE_TRANSCRIPT_WINDOW_MS;
        let mut active = HashSet::new();

        for proj in proj_entries.flatten() {
            let pdir = proj.path();
            if !pdir.is_dir() {
                continue;
            }
            let Ok(entries) = fs::read_dir(&pdir) else {
                continue;
            };
            let mut candidates: Vec<(PathBuf, Option<String>)> = Vec::new();
            for entry in entries.flatten() {
                let ep = entry.path();
                if ep.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    candidates.push((ep, None));
                } else if ep.is_dir() {
                    let sub_dir = ep.join("subagents");
                    if let Ok(sub_files) = fs::read_dir(&sub_dir) {
                        let parent_id = format!(
                            "claude:{}",
                            entry.file_name().to_string_lossy()
                        );
                        for sf in sub_files.flatten() {
                            let sp = sf.path();
                            if sp.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                                candidates.push((sp, Some(parent_id.clone())));
                            }
                        }
                    }
                }
            }
            for (fpath, parent_conv_id) in candidates {
                let Ok(meta) = fs::metadata(&fpath) else {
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
                active.insert(fpath.clone());
                if !self.cursors.contains_key(&fpath) {
                    let stem = fpath
                        .file_stem()
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let conv_id = format!("claude:{stem}");
                    let pre_matched = self.matched_convs.contains(&conv_id);
                    self.cursors.insert(
                        fpath,
                        ClaudeCursor {
                            offset: if seek_to_end { meta.len() } else { 0 },
                            partial: String::new(),
                            conv_id,
                            parent_conv_id,
                            affinity: if pre_matched {
                                WorkspaceAffinity::Match
                            } else {
                                WorkspaceAffinity::Unknown
                            },
                            seen_tool_ids: HashSet::new(),
                        },
                    );
                }
            }
        }
        self.cursors.retain(|p, _| active.contains(p) || p.exists());
    }

    pub fn hydrate(&mut self, state: &mut StateEngine) {
        self.matched_convs.clear();
        for c in self.cursors.values_mut() {
            c.affinity = WorkspaceAffinity::Unknown;
        }
        let Some(ws_root) = state.workspace_root.clone() else {
            return;
        };
        if !state.settings.enabled_providers.claude_code {
            return;
        }
        self.discover(true);

        let paths: Vec<PathBuf> = self.cursors.keys().cloned().collect();
        for path in paths {
            let Some(cursor) = self.cursors.get_mut(&path) else {
                continue;
            };
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            let size = meta.len();
            cursor.offset = size;
            cursor.partial.clear();
            if size == 0 {
                continue;
            }
            let read_len = (size as usize).min(TAIL_HYDRATE_BYTES);
            let start = size.saturating_sub(read_len as u64);
            let Ok(buf) = read_range(&path, start, read_len) else {
                continue;
            };
            let text = String::from_utf8_lossy(&buf);
            let mut lines: Vec<&str> = text.split('\n').collect();
            if start > 0 && !lines.is_empty() {
                lines.remove(0);
            }
            let mut latest_usage: Option<Value> = None;
            for raw in lines {
                let t = raw.trim();
                if t.is_empty() {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(t) else {
                    continue;
                };
                if let Some(cwd) = v.get("cwd").and_then(|x| x.as_str()) {
                    if is_inside_workspace(cwd, &ws_root) {
                        cursor.affinity = WorkspaceAffinity::Match;
                        self.matched_convs.insert(cursor.conv_id.clone());
                    } else if cursor.affinity == WorkspaceAffinity::Unknown && !is_shared_system_path(cwd) {
                        cursor.affinity = WorkspaceAffinity::Other;
                    }
                }
                if v.get("message").and_then(|m| m.get("usage")).is_some() {
                    latest_usage = Some(v);
                }
            }
            if cursor.affinity == WorkspaceAffinity::Unknown {
                if let Some(ref pid) = cursor.parent_conv_id {
                    if self.matched_convs.contains(pid) {
                        cursor.affinity = WorkspaceAffinity::Match;
                        self.matched_convs.insert(cursor.conv_id.clone());
                    }
                }
            }
            if cursor.affinity == WorkspaceAffinity::Match {
                if let Some(ref pid) = cursor.parent_conv_id {
                    state.subagents.register_parent(&cursor.conv_id, pid);
                }
                if let Some(v) = latest_usage {
                    let msg = v.get("message");
                    let model = msg.and_then(|m| m.get("model")).and_then(|x| x.as_str());
                    if let Some(usage) = msg.and_then(|m| m.get("usage")) {
                        let input_tok = usage.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                        let cache_read = usage.get("cache_read_input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                        let cache_write = usage.get("cache_creation_input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                        let cw5m_raw = usage
                            .get("cache_creation")
                            .and_then(|c| c.get("ephemeral_5m_input_tokens"))
                            .and_then(|x| x.as_u64());
                        let cw1h = usage
                            .get("cache_creation")
                            .and_then(|c| c.get("ephemeral_1h_input_tokens"))
                            .and_then(|x| x.as_u64())
                            .unwrap_or(0)
                            .min(cache_write);
                        let cw5m = cw5m_raw.unwrap_or_else(|| cache_write.saturating_sub(cw1h));
                        let out_tok = usage.get("output_tokens").and_then(|x| x.as_u64());
                        let ctx = input_tok + cache_read + cache_write;
                        let step_key = v
                            .get("requestId")
                            .and_then(|x| x.as_str())
                            .map(|s| format!("req:{s}"));
                        if state.subagents.record_turn_metrics_ext(
                            &cursor.conv_id,
                            "claude-code",
                            step_key.as_deref(),
                            model,
                            input_tok,
                            cache_read,
                            ctx,
                            out_tok,
                            cw5m,
                            cw1h,
                            now_ms(),
                        ) {
                            state.dirty.agents = true;
                            state.db_dirty_agents = true;
                            state.dirty.metrics = true;
                        }
                    }
                }
            }
        }
    }

    /// Phase 1 (no lock, immutable cursors): read pending bytes from disk.
    pub fn read_pending(&self) -> Vec<PendingTextBatch> {
        let mut out = Vec::new();
        for (path, cursor) in &self.cursors {
            let Ok(meta) = fs::metadata(path) else {
                continue;
            };
            let size = meta.len();
            let (mut offset, mut next_partial) = if size < cursor.offset {
                (0, String::new())
            } else {
                (cursor.offset, cursor.partial.clone())
            };
            if size == offset {
                if offset != cursor.offset || next_partial != cursor.partial {
                    out.push(PendingTextBatch { path: path.clone(), lines: Vec::new(), next_offset: offset, next_partial });
                }
                continue;
            }
            let remaining = (size - offset) as usize;
            let to_read = remaining.min(MAX_POLL_CHUNK_BYTES);
            let Ok(mut buf) = read_range(path, offset, to_read) else {
                continue;
            };
            if remaining > MAX_POLL_CHUNK_BYTES {
                if let Some(pos) = buf.iter().rposition(|&b| b == b'\n') {
                    buf.truncate(pos + 1);
                }
            }
            offset += buf.len() as u64;
            let chunk = format!("{next_partial}{}", String::from_utf8_lossy(&buf));
            let mut lines: Vec<&str> = chunk.split('\n').collect();
            next_partial = lines.pop().unwrap_or("").to_string();
            if next_partial.len() > super::MAX_PARTIAL_BYTES {
                next_partial.clear();
            }
            let batch: Vec<String> = lines
                .into_iter()
                .map(|raw| raw.trim())
                .filter(|t| !t.is_empty())
                .map(|t| t.to_string())
                .collect();
            if !batch.is_empty() || offset != cursor.offset || next_partial != cursor.partial {
                out.push(PendingTextBatch {
                    path: path.clone(),
                    lines: batch,
                    next_offset: offset,
                    next_partial,
                });
            }
        }
        out
    }

    /// Phase 2 (brief StateEngine lock): commit cursor advances and process lines.
    pub fn apply_lines(&mut self, batches: Vec<PendingTextBatch>, state: &mut StateEngine) {
        let ws_root = state.workspace_root.clone();
        for b in batches {
            let Some(cursor) = self.cursors.get_mut(&b.path) else {
                continue;
            };
            cursor.offset = b.next_offset;
            cursor.partial = b.next_partial;
            for t in b.lines {
                Self::process_line(cursor, &mut self.matched_convs, &t, ws_root.as_deref(), state);
            }
        }
    }

    pub fn poll(&mut self, state: &mut StateEngine) {
        if !state.settings.enabled_providers.claude_code {
            return;
        }
        let batches = self.read_pending();
        self.apply_lines(batches, state);
    }

    fn process_line(
        cursor: &mut ClaudeCursor,
        matched_convs: &mut HashSet<String>,
        raw_json: &str,
        ws_root: Option<&str>,
        state: &mut StateEngine,
    ) {
        let Ok(v) = serde_json::from_str::<Value>(raw_json) else {
            return;
        };
        if let Some(cwd) = v.get("cwd").and_then(|x| x.as_str()) {
            if let Some(root) = ws_root {
                if is_inside_workspace(cwd, root) {
                    cursor.affinity = WorkspaceAffinity::Match;
                    matched_convs.insert(cursor.conv_id.clone());
                } else if cursor.affinity == WorkspaceAffinity::Unknown && !is_shared_system_path(cwd) {
                    cursor.affinity = WorkspaceAffinity::Other;
                }
            }
        }
        if cursor.affinity == WorkspaceAffinity::Unknown {
            if let Some(ref pid) = cursor.parent_conv_id {
                if matched_convs.contains(pid) {
                    cursor.affinity = WorkspaceAffinity::Match;
                    matched_convs.insert(cursor.conv_id.clone());
                }
            }
        }
        if cursor.affinity != WorkspaceAffinity::Match {
            return;
        }
        if let Some(ref pid) = cursor.parent_conv_id {
            state.subagents.register_parent(&cursor.conv_id, pid);
        }
        let Some(root) = ws_root else {
            return;
        };
        let ts = now_ms();
        let msg = v.get("message");
        let model = msg.and_then(|m| m.get("model")).and_then(|x| x.as_str());

        if let Some(usage) = msg.and_then(|m| m.get("usage")) {
            let input_tok = usage.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
            let cache_read = usage.get("cache_read_input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
            let cache_write = usage.get("cache_creation_input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
            let cw5m_raw = usage
                .get("cache_creation")
                .and_then(|c| c.get("ephemeral_5m_input_tokens"))
                .and_then(|x| x.as_u64());
            let cw1h = usage
                .get("cache_creation")
                .and_then(|c| c.get("ephemeral_1h_input_tokens"))
                .and_then(|x| x.as_u64())
                .unwrap_or(0)
                .min(cache_write);
            let cw5m = cw5m_raw.unwrap_or_else(|| cache_write.saturating_sub(cw1h));
            let out_tok = usage.get("output_tokens").and_then(|x| x.as_u64());
            let ctx = input_tok + cache_read + cache_write;
            let step_key = v
                .get("requestId")
                .and_then(|x| x.as_str())
                .map(|s| format!("req:{s}"));
            if state.subagents.record_turn_metrics_ext(
                &cursor.conv_id,
                "claude-code",
                step_key.as_deref(),
                model,
                input_tok,
                cache_read,
                ctx,
                out_tok,
                cw5m,
                cw1h,
                ts,
            ) {
                state.dirty.agents = true;
                state.db_dirty_agents = true;
                state.dirty.metrics = true;
            }
        }

        if let Some(blocks) = msg.and_then(|m| m.get("content")).and_then(|c| c.as_array()) {
            for b in blocks {
                let btype = b.get("type").and_then(|x| x.as_str()).unwrap_or("");
                if btype == "thinking" {
                    if let Some(txt) = b.get("thinking").and_then(|x| x.as_str()) {
                        state.subagents.record_thinking(&cursor.conv_id, "claude-code", txt, ts);
                        state.dirty.agents = true;
                        state.db_dirty_agents = true;
                        state.dirty.timeline = true;
                    }
                    continue;
                }
                if btype == "tool_result" {
                    if let Some(tid) = b.get("tool_use_id").and_then(|x| x.as_str()) {
                        let out_text = match b.get("content") {
                            Some(Value::String(s)) => s.clone(),
                            Some(Value::Array(arr)) => arr
                                .iter()
                                .filter_map(|item| item.get("text").and_then(|x| x.as_str()))
                                .collect::<Vec<_>>()
                                .join("\n"),
                            _ => String::new(),
                        };
                        let is_err = b.get("is_error").and_then(|x| x.as_bool()).unwrap_or(false);
                        let exit_code = super::parse_command_exit_code(&out_text)
                            .or(Some(if is_err { 1 } else { 0 }));
                        state.record_command_finish(tid, exit_code, &out_text, ts);
                    }
                    continue;
                }
                if btype != "tool_use" {
                    continue;
                }
                let tid_opt = b.get("id").and_then(|x| x.as_str()).map(|s| s.to_string());
                if let Some(ref tid) = tid_opt {
                    if !cursor.seen_tool_ids.insert(tid.clone()) {
                        continue;
                    }
                }
                let name = b.get("name").and_then(|x| x.as_str()).unwrap_or("");
                let input = b.get("input");
                if name == "Bash" {
                    if let Some(cmd) = input.and_then(|i| i.get("command")).and_then(|x| x.as_str()) {
                        let cmd_id = tid_opt.unwrap_or_else(|| {
                            let seq = state.next_cmd_seq();
                            format!("claude:{}:{ts}:{seq}", cursor.conv_id)
                        });
                        let desc = input.and_then(|i| i.get("description")).and_then(|x| x.as_str());
                        state.record_command_start(
                            cmd_id,
                            &cursor.conv_id,
                            "claude-code",
                            Some("Claude Code"),
                            model,
                            cmd,
                            desc,
                            ts,
                        );
                        for act in extract_workspace_file_actions(cmd, root, None) {
                            let ev = NormalizedToolEvent {
                                kind: "tool_start".into(),
                                tool_name: "Bash".into(),
                                file_path: Path::new(root).join(&act.rel_path).to_string_lossy().into_owned(),
                                rel_path: act.rel_path,
                                action: act.action.to_string(),
                                timestamp: ts,
                                source: "transcript".into(),
                                agent_id: Some(cursor.conv_id.clone()),
                                agent_role: Some("Claude Code".into()),
                                agent_model: model.map(|s| s.to_string()),
                                agent_color: None,
                                provider: Some("claude-code".into()),
                                root_conv_id: Some(state.subagents.resolve_root(&cursor.conv_id)),
                            };
                            state.ingest_event(&ev);
                        }
                    }
                    continue;
                }
                let action = match name {
                    "Read" | "Grep" | "Glob" => "reading",
                    "Write" => "creating",
                    "Edit" | "MultiEdit" => "writing",
                    _ => {
                        if !name.is_empty() {
                            let summary = input
                                .and_then(|x| x.as_object())
                                .and_then(super::extract_tool_summary_from_map);
                            state.record_tool_call(
                                &cursor.conv_id,
                                "claude-code",
                                Some("Claude Code"),
                                model,
                                name,
                                summary.as_deref(),
                                ts,
                            );
                        }
                        continue;
                    }
                };
                if let Some(fp) = input
                    .and_then(|i| i.get("file_path").or_else(|| i.get("path")))
                    .and_then(|x| x.as_str())
                {
                    if let Some(rel) = to_workspace_relative(fp, root) {
                        if !rel.is_empty() {
                            let ev = NormalizedToolEvent {
                                kind: "tool_start".into(),
                                tool_name: name.to_string(),
                                file_path: fp.to_string(),
                                rel_path: rel,
                                action: action.to_string(),
                                timestamp: ts,
                                source: "transcript".into(),
                                agent_id: Some(cursor.conv_id.clone()),
                                agent_role: Some("Claude Code".into()),
                                agent_model: model.map(|s| s.to_string()),
                                agent_color: None,
                                provider: Some("claude-code".into()),
                                root_conv_id: Some(state.subagents.resolve_root(&cursor.conv_id)),
                            };
                            state.ingest_event(&ev);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn polls_claude_code_jsonl_and_records_metrics() {
        let root = std::env::temp_dir().join(format!("ale-claude-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("repo");
        let proj = root.join("projects").join("repo");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&proj).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let fp = ws.join("app.ts").to_string_lossy().into_owned();
        let jsonl = proj.join("sess-1.jsonl");
        let line = serde_json::json!({
            "type": "assistant",
            "cwd": ws_str,
            "requestId": "req-1",
            "message": {
                "model": "claude-sonnet-4-5",
                "usage": { "input_tokens": 500, "cache_read_input_tokens": 1000, "output_tokens": 80 },
                "content": [{ "type": "tool_use", "id": "tu-1", "name": "Edit", "input": { "file_path": fp } }]
            }
        });
        fs::write(&jsonl, format!("{line}\n")).unwrap();

        let mut tailer = ClaudeTailer::new(Some(root.join("projects")));
        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str);
        tailer.discover(false);
        tailer.poll(&mut state);

        assert!(state.file_state.statuses_map().contains_key("app.ts"));
        assert_eq!(state.subagents.get_agents().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }
}

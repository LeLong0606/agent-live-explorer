use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::state::file_state::NormalizedToolEvent;
use crate::state::path_utils::{
    is_inside_workspace, is_shared_system_path, normalize_windows_path, to_workspace_relative,
};
use crate::state::StateEngine;

use super::cmd_parser::extract_workspace_file_actions;
use super::{
    home_dir, now_ms, read_first_head_line, read_range, PendingTextBatch, WorkspaceAffinity,
    ACTIVE_TRANSCRIPT_WINDOW_MS, MAX_POLL_CHUNK_BYTES, TAIL_HYDRATE_BYTES,
};

const SEEN_STEPS_MAX: usize = 5000;
const PENDING_INVOKES_MAX: usize = 64;

/// First line of a spawned subagent transcript is a SYSTEM_MESSAGE carrying
/// `sender=<parent-conversation-id>`; this survives restarts regardless of how
/// far back the parent's "Created the following subagent" line is.
fn parse_parent_sender(first_line: &str) -> Option<String> {
    let v = serde_json::from_str::<Value>(first_line).ok()?;
    if v.get("type").and_then(|x| x.as_str()) != Some("SYSTEM_MESSAGE") {
        return None;
    }
    let content = v.get("content").and_then(|x| x.as_str())?;
    let idx = content.find("sender=")?;
    let rest = &content[idx + "sender=".len()..];
    let id: String = rest
        .chars()
        .take_while(|c| c.is_ascii_hexdigit() || *c == '-')
        .collect();
    if id.len() == 36 && id.matches('-').count() == 4 {
        Some(id)
    } else {
        None
    }
}

fn parse_invoke_subagent(args: &serde_json::Map<String, Value>) -> (Option<String>, Option<String>) {
    let get = |k: &str| {
        args.get(k)
            .and_then(|x| x.as_str())
            .map(unquote_json_arg)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let role = get("Role").or_else(|| get("SubagentName")).or_else(|| get("TypeName"));
    (role, get("Model"))
}

const PATH_ARG_KEYS: &[&str] = &[
    "Path",
    "path",
    "file_path",
    "filePath",
    "SearchPath",
    "Directory",
    "target_file",
    "TargetFile",
    "AbsolutePath",
    "DirectoryPath",
    "SearchDirectory",
    "Cwd",
];

fn unquote_json_arg(raw: &str) -> String {
    if raw.starts_with('"') && raw.ends_with('"') && raw.len() >= 2 {
        if let Ok(unquoted) = serde_json::from_str::<String>(raw) {
            return unquoted;
        }
    }
    raw.to_string()
}

fn extract_spawned_subagent_id(content: &str) -> Option<String> {
    if !content.contains("Created the following subagent:") || !content.contains("conversationId") {
        return None;
    }
    let start = content.find('{')?;
    let end = content.rfind('}')?;
    if end <= start {
        return None;
    }
    let val = serde_json::from_str::<Value>(&content[start..=end]).ok()?;
    val.get("conversationId")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
}

#[derive(Debug)]
struct Cursor {
    offset: u64,
    partial: String,
    conv_id: String,
    model: Option<String>,
    affinity: WorkspaceAffinity,
    seen_steps: HashSet<String>,
    parent_hint: Option<String>,
    pending_invokes: VecDeque<(Option<String>, Option<String>)>,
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
                let parent_hint = parse_parent_sender(&read_first_head_line(&transcript, meta.len()))
                    .filter(|p| *p != conv_id);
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
                        parent_hint,
                        pending_invokes: VecDeque::new(),
                    },
                );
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
        if !state.settings.enabled_providers.antigravity {
            return;
        }
        self.discover(true);

        let paths: Vec<PathBuf> = self.cursors.keys().cloned().collect();
        let norm_root_lower = normalize_windows_path(&ws_root).to_lowercase();
        for path in paths {
            let Some(cursor) = self.cursors.get_mut(&path) else {
                continue;
            };
            Self::apply_parent_hint(cursor, &mut self.matched_convs, state);
            if state.subagents.has_agent(&cursor.conv_id)
                || state.subagents.has_parent(&cursor.conv_id)
            {
                cursor.affinity = WorkspaceAffinity::Match;
                self.matched_convs.insert(cursor.conv_id.clone());
            }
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
            let mut latest_tok: Option<Value> = None;
            for raw in lines {
                let t = raw.trim();
                if t.is_empty() {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(t) else {
                    continue;
                };
                if let Some(m) = v.get("model").and_then(|x| x.as_str()) {
                    cursor.model = Some(m.to_string());
                }
                if let Some(content) = v.get("content").and_then(|x| x.as_str()) {
                    if cursor.affinity != WorkspaceAffinity::Match
                        && normalize_windows_path(content).to_lowercase().contains(&norm_root_lower)
                    {
                        cursor.affinity = WorkspaceAffinity::Match;
                        self.matched_convs.insert(cursor.conv_id.clone());
                    }
                    if cursor.affinity == WorkspaceAffinity::Match {
                        if let Some(child_id) = extract_spawned_subagent_id(content) {
                            state.subagents.register_parent(&child_id, &cursor.conv_id);
                        }
                    }
                }
                if let Some(tcs) = v.get("tool_calls").and_then(|x| x.as_array()) {
                    for tc in tcs {
                        if let Some(args) = tc.get("args").and_then(|x| x.as_object()) {
                            for k in PATH_ARG_KEYS {
                                if let Some(raw_p) = args.get(*k).and_then(|x| x.as_str()) {
                                    let p = unquote_json_arg(raw_p);
                                    if is_inside_workspace(&p, &ws_root) {
                                        cursor.affinity = WorkspaceAffinity::Match;
                                        self.matched_convs.insert(cursor.conv_id.clone());
                                    } else if cursor.affinity == WorkspaceAffinity::Unknown
                                        && Path::new(&p).is_absolute()
                                        && !is_shared_system_path(&p)
                                    {
                                        cursor.affinity = WorkspaceAffinity::Other;
                                    }
                                }
                            }
                            if cursor.affinity != WorkspaceAffinity::Match {
                                for k in ["CommandLine", "command", "Prompt"] {
                                    if let Some(raw_s) = args.get(k).and_then(|x| x.as_str()) {
                                        let s = unquote_json_arg(raw_s);
                                        if normalize_windows_path(&s).to_lowercase().contains(&norm_root_lower) {
                                            cursor.affinity = WorkspaceAffinity::Match;
                                            self.matched_convs.insert(cursor.conv_id.clone());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if v.get("input_tokens").and_then(|x| x.as_u64()).is_some() {
                    latest_tok = Some(v);
                }
            }
            if cursor.affinity == WorkspaceAffinity::Match {
                if let Some(v) = latest_tok {
                    let ts = now_ms();
                    let in_tok = v.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                    let cache = v.get("cache_read_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                    let out_tok = v.get("output_tokens").and_then(|x| x.as_u64());
                    let step = v.get("step_index").and_then(|x| x.as_u64()).map(|n| n.to_string());
                    let key = step.unwrap_or_else(|| format!("hyd:{ts}"));
                    if cursor.seen_steps.insert(key.clone())
                        && state.subagents.record_turn_metrics(
                            &cursor.conv_id,
                            "antigravity",
                            Some(&key),
                            cursor.model.as_deref(),
                            in_tok,
                            cache,
                            in_tok + cache,
                            out_tok,
                            ts,
                        )
                    {
                        state.dirty.agents = true;
                        state.db_dirty_agents = true;
                        state.dirty.metrics = true;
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
        if !state.settings.enabled_providers.antigravity {
            return;
        }
        let batches = self.read_pending();
        self.apply_lines(batches, state);
    }

    fn apply_parent_hint(
        cursor: &mut Cursor,
        matched_convs: &mut HashSet<String>,
        state: &mut StateEngine,
    ) {
        let Some(parent) = cursor.parent_hint.clone() else {
            return;
        };
        if matched_convs.contains(&parent)
            || state.subagents.has_agent(&parent)
            || state.subagents.has_parent(&parent)
        {
            state.subagents.register_parent(&cursor.conv_id, &parent);
            matched_convs.insert(cursor.conv_id.clone());
            cursor.affinity = WorkspaceAffinity::Match;
            cursor.parent_hint = None;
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
        Self::apply_parent_hint(cursor, matched_convs, state);
        if state.subagents.has_agent(&cursor.conv_id)
            || state.subagents.has_parent(&cursor.conv_id)
        {
            cursor.affinity = WorkspaceAffinity::Match;
            matched_convs.insert(cursor.conv_id.clone());
        }
        if let Some(m) = v.get("model").and_then(|x| x.as_str()) {
            cursor.model = Some(m.to_string());
        }
        let ts = now_ms();
        // Authoritative model of this conversation: register it immediately, even
        // when the line carries no token counts (tool-only / streaming lines).
        if cursor.affinity == WorkspaceAffinity::Match {
            if let Some(m) = cursor.model.clone().filter(|s| !s.is_empty()) {
                if v.get("model").is_some() {
                    state.subagents.ensure_agent(&cursor.conv_id, Some("antigravity"), None, Some(&m), ts);
                    state.dirty.agents = true;
                    state.db_dirty_agents = true;
                }
            }
        }
        // Remember invoke_subagent arguments (Role / Model) in call order so they can
        // be bound to the conversation id reported by "Created the following subagent".
        if let Some(tcs) = v.get("tool_calls").and_then(|x| x.as_array()) {
            for tc in tcs {
                if tc.get("name").and_then(|x| x.as_str()) == Some("invoke_subagent") {
                    if let Some(args) = tc.get("args").and_then(|x| x.as_object()) {
                        let (role, model_hint) = parse_invoke_subagent(args);
                        let model_hint = match model_hint.as_deref() {
                            Some("inherit") => cursor.model.clone(),
                            _ => model_hint,
                        };
                        if cursor.pending_invokes.len() >= PENDING_INVOKES_MAX {
                            cursor.pending_invokes.pop_front();
                        }
                        cursor.pending_invokes.push_back((role, model_hint));
                    }
                }
            }
        }
        if let Some(content) = v.get("content").and_then(|x| x.as_str()) {
            if cursor.affinity != WorkspaceAffinity::Match {
                if let Some(root) = ws_root {
                    let norm_root_lower = normalize_windows_path(root).to_lowercase();
                    if normalize_windows_path(content).to_lowercase().contains(&norm_root_lower) {
                        cursor.affinity = WorkspaceAffinity::Match;
                        matched_convs.insert(cursor.conv_id.clone());
                    }
                }
            }
            if cursor.affinity == WorkspaceAffinity::Match {
                if let Some(child_id) = extract_spawned_subagent_id(content) {
                    if let Some((role, model_hint)) = cursor.pending_invokes.pop_front() {
                        state.subagents.register_spawn_meta(&child_id, role, model_hint);
                    }
                    state.subagents.register_parent(&child_id, &cursor.conv_id);
                }
            }
        }

        if let Some(tcs) = v.get("tool_calls").and_then(|x| x.as_array()) {
            if let Some(root) = ws_root {
                let norm_root_lower = normalize_windows_path(root).to_lowercase();
                for tc in tcs {
                    if let Some(args) = tc.get("args").and_then(|x| x.as_object()) {
                        for k in PATH_ARG_KEYS {
                            if let Some(raw_p) = args.get(*k).and_then(|x| x.as_str()) {
                                let p = unquote_json_arg(raw_p);
                                if is_inside_workspace(&p, root) {
                                    cursor.affinity = WorkspaceAffinity::Match;
                                    matched_convs.insert(cursor.conv_id.clone());
                                } else if cursor.affinity == WorkspaceAffinity::Unknown
                                    && Path::new(&p).is_absolute()
                                    && !is_shared_system_path(&p)
                                {
                                    cursor.affinity = WorkspaceAffinity::Other;
                                }
                            }
                        }
                        if cursor.affinity != WorkspaceAffinity::Match {
                            for k in ["CommandLine", "command", "Prompt"] {
                                if let Some(raw_s) = args.get(k).and_then(|x| x.as_str()) {
                                    let s = unquote_json_arg(raw_s);
                                    if normalize_windows_path(&s).to_lowercase().contains(&norm_root_lower) {
                                        cursor.affinity = WorkspaceAffinity::Match;
                                        matched_convs.insert(cursor.conv_id.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if cursor.affinity == WorkspaceAffinity::Match {
                let root_conv = state.subagents.resolve_root(&cursor.conv_id);
                if let Some(root) = ws_root {
                    for tc in tcs {
                        let name = tc.get("name").and_then(|x| x.as_str()).unwrap_or("");
                        if name == "run_command" {
                            if let Some(raw_cmd) = tc
                                .get("args")
                                .and_then(|a| a.get("CommandLine").or_else(|| a.get("command")))
                                .and_then(|x| x.as_str())
                            {
                                let cmd = unquote_json_arg(raw_cmd);
                                let summary = tc
                                    .get("args")
                                    .and_then(|a| a.get("toolSummary"))
                                    .and_then(|x| x.as_str())
                                    .map(unquote_json_arg);
                                let cmd_id = tc
                                    .get("id")
                                    .and_then(|x| x.as_str())
                                    .map(|s| s.to_string())
                                    .unwrap_or_else(|| {
                                        let seq = state.next_cmd_seq();
                                        format!("agy:{}:{ts}:{seq}", cursor.conv_id)
                                    });
                                let role_hint = state.subagents.role_of(&cursor.conv_id);
                                state.record_command_start(
                                    cmd_id,
                                    &cursor.conv_id,
                                    "antigravity",
                                    role_hint.as_deref().or(Some("Antigravity")),
                                    cursor.model.as_deref(),
                                    &cmd,
                                    summary.as_deref(),
                                    ts,
                                );
                                let cwd = tc
                                    .get("args")
                                    .and_then(|a| a.get("Cwd").or_else(|| a.get("cwd")))
                                    .and_then(|x| x.as_str())
                                    .map(unquote_json_arg);
                                for act in extract_workspace_file_actions(&cmd, root, cwd.as_deref()) {
                                    let ev = NormalizedToolEvent {
                                        kind: "tool_start".into(),
                                        tool_name: "run_command".into(),
                                        file_path: Path::new(root).join(&act.rel_path).to_string_lossy().into_owned(),
                                        rel_path: act.rel_path,
                                        action: act.action.to_string(),
                                        timestamp: ts,
                                        source: "transcript".into(),
                                        agent_id: Some(cursor.conv_id.clone()),
                                        agent_role: state.subagents.role_of(&cursor.conv_id).or(Some("Antigravity".into())),
                                        agent_model: cursor.model.clone(),
                                        agent_color: None,
                                        provider: Some("antigravity".into()),
                                        root_conv_id: Some(root_conv.clone()),
                                    };
                                    state.ingest_event(&ev);
                                }
                            }
                            continue;
                        }
                        let action = match name {
                            "read_file" | "view_file" | "grep_search" | "find_by_name" | "list_dir" => "reading",
                            "write_file" | "write_to_file" => "creating",
                            "edit_file" | "replace_file_content" | "multi_replace_file_content" => "writing",
                            _ => {
                                if !name.is_empty() {
                                    let role_hint = state.subagents.role_of(&cursor.conv_id);
                                    let summary = tc
                                        .get("args")
                                        .and_then(|x| x.as_object())
                                        .and_then(super::extract_tool_summary_from_map);
                                    state.record_tool_call(
                                        &cursor.conv_id,
                                        "antigravity",
                                        role_hint.as_deref().or(Some("Antigravity")),
                                        cursor.model.as_deref(),
                                        name,
                                        summary.as_deref(),
                                        ts,
                                    );
                                }
                                continue;
                            }
                        };
                        if let Some(args) = tc.get("args").and_then(|x| x.as_object()) {
                            for k in PATH_ARG_KEYS {
                                if let Some(raw_p) = args.get(*k).and_then(|x| x.as_str()) {
                                    let p = unquote_json_arg(raw_p);
                                    if let Some(rel) = to_workspace_relative(&p, root) {
                                        if !rel.is_empty() {
                                            let ev = NormalizedToolEvent {
                                                kind: "tool_start".into(),
                                                tool_name: name.to_string(),
                                                file_path: p,
                                                rel_path: rel,
                                                action: action.to_string(),
                                                timestamp: ts,
                                                source: "transcript".into(),
                                                agent_id: Some(cursor.conv_id.clone()),
                                                agent_role: state.subagents.role_of(&cursor.conv_id).or(Some("Antigravity".into())),
                                                agent_model: cursor.model.clone(),
                                                agent_color: None,
                                                provider: Some("antigravity".into()),
                                                root_conv_id: Some(root_conv.clone()),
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
            if let Some(cid) = v
                .get("tool_call_id")
                .or_else(|| v.get("call_id"))
                .and_then(|x| x.as_str())
            {
                let out_str = v
                    .get("content")
                    .or_else(|| v.get("output"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let exit_code = v
                    .get("exit_code")
                    .and_then(|x| x.as_i64())
                    .or_else(|| super::parse_command_exit_code(out_str))
                    .or(Some(0));
                state.record_command_finish(cid, exit_code, out_str, ts);
            }
            if let Some(thinking) = v.get("thinking").and_then(|x| x.as_str()) {
                state.subagents.record_thinking(&cursor.conv_id, "antigravity", thinking, ts);
                state.dirty.agents = true;
                state.db_dirty_agents = true;
                state.dirty.timeline = true;
            }
            if let Some(in_tok) = v.get("input_tokens").and_then(|x| x.as_u64()) {
                let step = v.get("step_index").and_then(|x| x.as_u64()).map(|n| n.to_string());
                let cache = v.get("cache_read_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                let out_tok = v.get("output_tokens").and_then(|x| x.as_u64());
                let key = step.unwrap_or_else(|| format!("t:{ts}"));
                if cursor.seen_steps.len() > SEEN_STEPS_MAX {
                    cursor.seen_steps.clear();
                }
                if cursor.seen_steps.insert(key.clone())
                    && state.subagents.record_turn_metrics(
                        &cursor.conv_id,
                        "antigravity",
                        Some(&key),
                        cursor.model.as_deref(),
                        in_tok,
                        cache,
                        in_tok + cache,
                        out_tok,
                        ts,
                    )
                {
                    state.dirty.agents = true;
                    state.db_dirty_agents = true;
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

    #[test]
    fn polls_double_json_encoded_path_and_command_args() {
        let root = std::env::temp_dir().join(format!("ale-agy-quoted-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("repo");
        let brain = root.join("brain");
        let conv = brain.join("conv-q").join(".system_generated").join("logs");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&conv).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let file_str = ws.join("mod.rs").to_string_lossy().into_owned();
        let double_encoded_path = serde_json::to_string(&file_str).unwrap();
        let transcript = conv.join("transcript.jsonl");
        let line = serde_json::json!({
            "step_index": 2,
            "model": "gemini-4-neon-low",
            "tool_calls": [{ "name": "read_file", "args": { "Path": double_encoded_path } }]
        });
        fs::write(&transcript, format!("{line}\n")).unwrap();

        let mut tailer = AntigravityTailer::new(Some(brain));
        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str);
        tailer.discover(false);
        tailer.poll(&mut state);

        assert_eq!(
            state.file_state.statuses_map().get("mod.rs").map(|e| e.state.as_str()),
            Some("reading")
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn links_spawned_subagent_to_parent_and_inherits_match() {
        let root = std::env::temp_dir().join(format!("ale-agy-sub-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("repo");
        let brain = root.join("brain");
        let parent_dir = brain.join("parent-1").join(".system_generated").join("logs");
        let child_dir = brain.join("child-1").join(".system_generated").join("logs");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&parent_dir).unwrap();
        fs::create_dir_all(&child_dir).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let file_str = ws.join("lib.rs").to_string_lossy().into_owned();
        fs::write(&file_str, "pub fn ok() {}\n").unwrap();

        let p_t = parent_dir.join("transcript.jsonl");
        let p_l1 = serde_json::json!({
            "step_index": 1,
            "model": "gemini-4",
            "tool_calls": [{ "name": "read_file", "args": { "Path": ws.join("lib.rs").to_string_lossy() } }]
        });
        let p_l2 = serde_json::json!({
            "step_index": 2,
            "type": "GENERIC",
            "content": "Created the following subagent:\n{\n  \"conversationId\": \"child-1\"\n}\n"
        });
        fs::write(&p_t, format!("{p_l1}\n{p_l2}\n")).unwrap();

        let c_t = child_dir.join("transcript.jsonl");
        let c_l1 = serde_json::json!({
            "step_index": 1,
            "model": "gemini-flash",
            "tool_calls": [{ "name": "read_file", "args": { "Path": file_str } }]
        });
        fs::write(&c_t, format!("{c_l1}\n")).unwrap();

        let mut tailer = AntigravityTailer::new(Some(brain));
        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str);
        tailer.discover(false);
        tailer.poll(&mut state);

        let lib_entry = state.file_state.statuses_map().get("lib.rs").cloned().unwrap();
        assert_eq!(lib_entry.root_conv_id.as_deref(), Some("parent-1"));
        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod subagent_link_tests {
    use super::*;

    #[test]
    fn parses_parent_from_first_system_message() {
        let line = r#"{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"[Message] timestamp=1 sender=97690ec3-3687-4ad2-a660-541d08b7f3c7 priority=HIGH content=hi"}"#;
        assert_eq!(
            parse_parent_sender(line).as_deref(),
            Some("97690ec3-3687-4ad2-a660-541d08b7f3c7")
        );
        assert!(parse_parent_sender(r#"{"type":"USER_INPUT","content":"sender=x"}"#).is_none());
    }

    #[test]
    fn parses_invoke_subagent_role_and_model() {
        let v: Value = serde_json::json!({"Role":"\"Fresh Reviewer\"","Model":"\"flash\"","TypeName":"research"});
        let (role, model) = parse_invoke_subagent(v.as_object().unwrap());
        assert_eq!(role.as_deref(), Some("Fresh Reviewer"));
        assert_eq!(model.as_deref(), Some("flash"));
    }

    #[test]
    fn dropped_read_pending_batch_does_not_lose_lines() {
        let root = std::env::temp_dir().join(format!("ale-agy-twophase-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("repo");
        let brain = root.join("brain");
        let conv = brain.join("conv-1").join(".system_generated").join("logs");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&conv).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let file_str = ws.join("keep.rs").to_string_lossy().into_owned();
        let line = serde_json::json!({
            "step_index": 1,
            "model": "gemini-4-neon-high",
            "tool_calls": [{ "name": "read_file", "args": { "Path": file_str } }]
        });
        fs::write(conv.join("transcript.jsonl"), format!("{line}\n")).unwrap();

        let mut tailer = AntigravityTailer::new(Some(brain));
        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str);
        tailer.discover(false);

        // Simulate epoch mismatch: read_pending runs, then its batch is discarded.
        let discarded = tailer.read_pending();
        assert_eq!(discarded.len(), 1);
        drop(discarded);

        // Next pass must still read and apply the exact same line.
        let retry = tailer.read_pending();
        assert_eq!(retry.len(), 1);
        tailer.apply_lines(retry, &mut state);
        assert!(state.file_state.statuses_map().contains_key("keep.rs"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hydrate_seeks_existing_zero_offset_cursors_to_eof_without_replaying_history() {
        let root = std::env::temp_dir().join(format!("ale-agy-no-replay-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("repo");
        let conv = root.join("brain").join("conv-hist").join(".system_generated").join("logs");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&conv).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let file_str = ws.join("old.rs").to_string_lossy().into_owned();
        let line = serde_json::json!({
            "step_index": 1,
            "model": "gemini-4-neon-high",
            "tool_calls": [{ "name": "read_file", "args": { "Path": file_str } }]
        });
        fs::write(conv.join("transcript.jsonl"), format!("{line}\n")).unwrap();

        let mut tailer = AntigravityTailer::new(Some(root.join("brain")));
        // Simulate premature rescan_tick calling discover(false) before set_workspace.
        tailer.discover(false);

        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str);
        tailer.hydrate(&mut state);

        assert!(tailer.read_pending().is_empty());
        assert!(state.file_state.statuses_map().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cross_workspace_session_upgrades_from_other_to_match() {
        let root = std::env::temp_dir().join(format!("ale-agy-cross-ws-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("code-mindmap");
        let other_ws = root.join("Soft_v3");
        let brain = root.join("brain");
        let conv = brain.join("conv-cross").join(".system_generated").join("logs");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&other_ws).unwrap();
        fs::create_dir_all(&conv).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let other_file = other_ws.join("external.txt").to_string_lossy().into_owned();
        let target_file = ws.join("src").join("main.rs").to_string_lossy().into_owned();

        // Line 1: session first touches an external workspace -> sets affinity = Other.
        let l1 = serde_json::json!({
            "step_index": 1,
            "model": "gemini-4-neon-high",
            "tool_calls": [{ "name": "read_file", "args": { "Path": other_file } }]
        });
        let transcript = conv.join("transcript.jsonl");
        fs::write(&transcript, format!("{l1}\n")).unwrap();

        let mut tailer = AntigravityTailer::new(Some(brain));
        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str.clone());
        tailer.hydrate(&mut state);

        // Line 2: later in the same session, a CommandLine mentions the active workspace,
        // and Line 3 reads a file inside the active workspace.
        let l2 = serde_json::json!({
            "step_index": 2,
            "tool_calls": [{
                "name": "run_command",
                "args": { "CommandLine": format!("dir {ws_str}") }
            }]
        });
        let l3 = serde_json::json!({
            "step_index": 3,
            "tool_calls": [{ "name": "read_file", "args": { "Path": target_file } }]
        });
        fs::write(&transcript, format!("{l1}\n{l2}\n{l3}\n")).unwrap();

        tailer.poll(&mut state);

        assert!(
            state.file_state.statuses_map().contains_key("src/main.rs"),
            "expected cross-workspace session to upgrade from Other to Match and record src/main.rs"
        );
        let _ = fs::remove_dir_all(&root);
    }
}

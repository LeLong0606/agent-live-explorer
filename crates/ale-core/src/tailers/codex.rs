use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::state::file_state::NormalizedToolEvent;
use crate::state::path_utils::{
    canonicalize_path, is_inside_workspace, is_shared_system_path, to_workspace_relative,
};
use crate::state::{CodexDiagnostics, StateEngine};

use super::cmd_parser::{
    extract_js_exec_calls, extract_workspace_file_actions, parse_apply_patch_actions,
};
use super::zstd_reader::decompress_zst_capped;
use super::{
    home_dir, now_ms, read_first_head_line, read_range, WorkspaceAffinity,
    MAX_POLL_CHUNK_BYTES, TAIL_HYDRATE_BYTES,
};

#[derive(Debug)]
struct CodexCursor {
    offset: u64,
    partial: String,
    is_zst: bool,
    last_file_size: u64,
    decompressed_offset: usize,
    conv_id: String,
    session_uuid: Option<String>,
    model: Option<String>,
    cwd: Option<String>,
    affinity: WorkspaceAffinity,
    seen_call_ids: HashSet<String>,
}

fn expand_home(raw: &str, home: &Path) -> PathBuf {
    let t = raw.trim();
    if t == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = t.strip_prefix("~/").or_else(|| t.strip_prefix("~\\")) {
        return home.join(rest);
    }
    PathBuf::from(t)
}

fn to_sessions_candidate(raw: &str, home: &Path) -> PathBuf {
    let expanded = expand_home(raw, home);
    let is_sessions = expanded
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("sessions"))
        .unwrap_or(false);
    if is_sessions {
        expanded
    } else {
        expanded.join("sessions")
    }
}

pub fn resolve_codex_session_dirs(custom_path: Option<&str>) -> Vec<PathBuf> {
    let home = home_dir();
    let mut candidates = Vec::new();
    if let Some(cp) = custom_path.filter(|s| !s.trim().is_empty()) {
        candidates.push(to_sessions_candidate(cp, &home));
    }
    if let Ok(env_home) = std::env::var("CODEX_HOME") {
        if !env_home.trim().is_empty() {
            candidates.push(to_sessions_candidate(&env_home, &home));
        }
    }
    candidates.push(home.join(".codex").join("sessions"));

    let orca_accounts = if cfg!(windows) {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
            .join("orca")
            .join("codex-accounts")
    } else if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join("orca")
            .join("codex-accounts")
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join("orca")
            .join("codex-accounts")
    };

    if let Ok(entries) = fs::read_dir(&orca_accounts) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                candidates.push(p.join("home").join("sessions"));
            }
        }
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for c in candidates {
        let canon = canonicalize_path(&c.to_string_lossy());
        let key = if cfg!(windows) { canon.to_lowercase() } else { canon };
        if seen.insert(key) {
            out.push(c);
        }
    }
    out
}

fn utc_ymd_parts(ts_ms: i64) -> (String, String, String) {
    let secs = ts_ms.div_euclid(1000);
    let z = secs.div_euclid(86_400) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (format!("{year:04}"), format!("{m:02}"), format!("{d:02}"))
}

fn collect_session_files(root: &Path, cutoff_ms: i64) -> Vec<(PathBuf, bool, u64)> {
    let mut out = Vec::new();
    let now = now_ms();
    let recent_days = [
        utc_ymd_parts(now - 86_400_000),
        utc_ymd_parts(now),
        utc_ymd_parts(now + 86_400_000),
    ];
    let Ok(years) = fs::read_dir(root) else {
        return out;
    };
    for y in years.flatten() {
        let yp = y.path();
        if !yp.is_dir() {
            continue;
        }
        let y_name = y.file_name().to_string_lossy().into_owned();
        let Ok(months) = fs::read_dir(&yp) else {
            continue;
        };
        for m in months.flatten() {
            let mp = m.path();
            if !mp.is_dir() {
                continue;
            }
            let m_name = m.file_name().to_string_lossy().into_owned();
            let Ok(days) = fs::read_dir(&mp) else {
                continue;
            };
            for d in days.flatten() {
                let dp = d.path();
                if !dp.is_dir() {
                    continue;
                }
                let d_name = d.file_name().to_string_lossy().into_owned();
                // Windows NTFS freezes mtime while codex holds an open append handle;
                // always include today/yesterday YYYY/MM/DD directories regardless of mtime.
                let is_recent_day = recent_days
                    .iter()
                    .any(|(ry, rm, rd)| ry == &y_name && rm == &m_name && rd == &d_name);
                let Ok(files) = fs::read_dir(&dp) else {
                    continue;
                };
                for entry in files.flatten() {
                    let fpath = entry.path();
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let is_zst = name.ends_with(".jsonl.zst");
                    let is_jsonl = !is_zst && name.ends_with(".jsonl");
                    if !is_zst && !is_jsonl {
                        continue;
                    }
                    let Ok(meta) = fs::metadata(&fpath) else {
                        continue;
                    };
                    let mtime_ms = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|dur| dur.as_millis() as i64)
                        .unwrap_or(0);
                    if is_recent_day || mtime_ms >= cutoff_ms {
                        out.push((fpath, is_zst, meta.len()));
                    }
                }
            }
        }
    }
    out
}

#[derive(Debug, Default)]
pub struct CodexTailer {
    sessions_dir: Option<PathBuf>,
    cursors: HashMap<PathBuf, CodexCursor>,
    matched_convs: HashSet<String>,
    pub diagnostics: CodexDiagnostics,
}

pub struct PendingCodexBatch {
    pub path: PathBuf,
    pub lines: Vec<String>,
    pub next_offset: u64,
    pub next_decompressed_offset: usize,
    pub next_last_file_size: u64,
    pub next_partial: String,
}

impl CodexTailer {
    pub fn new(sessions_dir: Option<PathBuf>) -> Self {
        Self {
            sessions_dir,
            cursors: HashMap::new(),
            matched_convs: HashSet::new(),
            diagnostics: CodexDiagnostics::default(),
        }
    }

    pub fn discover(&mut self, custom_path: Option<&str>, seek_to_end: bool) {
        let roots = match self.sessions_dir {
            Some(ref dir) => vec![dir.clone()],
            None => resolve_codex_session_dirs(custom_path),
        };
        let cutoff = now_ms() - 24 * 60 * 60 * 1000;
        let mut active = HashSet::new();
        let mut dirs_scanned = 0usize;

        for root in roots {
            if !root.exists() {
                continue;
            }
            dirs_scanned += 1;
            for (fpath, is_zst, file_len) in collect_session_files(&root, cutoff) {
                active.insert(fpath.clone());
                if !self.cursors.contains_key(&fpath) {
                    let name = fpath
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let base_id = if is_zst {
                        name.trim_end_matches(".jsonl.zst").to_string()
                    } else {
                        name.trim_end_matches(".jsonl").to_string()
                    };
                    let conv_id = format!("codex:{base_id}");
                    let pre_matched = self.matched_convs.contains(&conv_id);
                    let decomp_len = if is_zst && seek_to_end {
                        decompress_zst_capped(&fpath).map(|b| b.len()).unwrap_or(0)
                    } else {
                        0
                    };
                    self.cursors.insert(
                        fpath,
                        CodexCursor {
                            offset: if !is_zst && seek_to_end { file_len } else { 0 },
                            partial: String::new(),
                            is_zst,
                            last_file_size: if seek_to_end { file_len } else { 0 },
                            decompressed_offset: decomp_len,
                            conv_id,
                            session_uuid: None,
                            model: None,
                            cwd: None,
                            affinity: if pre_matched {
                                WorkspaceAffinity::Match
                            } else {
                                WorkspaceAffinity::Unknown
                            },
                            seen_call_ids: HashSet::new(),
                        },
                    );
                }
            }
        }
        self.cursors.retain(|p, _| active.contains(p));
        self.diagnostics = CodexDiagnostics {
            dirs_scanned,
            active_files: active.len(),
            matched_files: self.matched_convs.len(),
        };
    }

    pub fn hydrate(&mut self, state: &mut StateEngine) {
        self.matched_convs.clear();
        for c in self.cursors.values_mut() {
            c.affinity = WorkspaceAffinity::Unknown;
        }
        if state.workspace_root.is_none() || !state.settings.enabled_providers.codex {
            return;
        }
        let custom = state.settings.custom_codex_path.clone();
        self.discover(custom.as_deref(), true);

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
            if size == 0 {
                cursor.offset = 0;
                cursor.partial.clear();
                cursor.last_file_size = 0;
                continue;
            }
            let (head_line, tail_text) = if cursor.is_zst {
                let Some(decomp) = decompress_zst_capped(&path) else {
                    continue;
                };
                cursor.decompressed_offset = decomp.len();
                cursor.last_file_size = size;
                let nl = decomp.iter().position(|&b| b == b'\n').unwrap_or(decomp.len());
                let head = String::from_utf8_lossy(&decomp[..nl]).trim().to_string();
                let tail_start = decomp.len().saturating_sub(TAIL_HYDRATE_BYTES);
                let tail = String::from_utf8_lossy(&decomp[tail_start..]).into_owned();
                (head, tail)
            } else {
                cursor.offset = size;
                cursor.partial.clear();
                cursor.last_file_size = size;
                let head = read_first_head_line(&path, size);
                let tail_len = (size as usize).min(TAIL_HYDRATE_BYTES);
                let tail_off = size.saturating_sub(tail_len as u64);
                let tail = read_range(&path, tail_off, tail_len)
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default();
                (head, tail)
            };

            if let Ok(v) = serde_json::from_str::<Value>(&head_line) {
                if v.get("type").and_then(|x| x.as_str()) == Some("session_meta") {
                    if let Some(payload) = v.get("payload") {
                        if let Some(id) = payload.get("id").and_then(|x| x.as_str()) {
                            cursor.session_uuid = Some(id.to_string());
                        }
                        if let Some(cwd) = payload.get("cwd").and_then(|x| x.as_str()) {
                            cursor.cwd = Some(cwd.to_string());
                            if let Some(ref root) = ws_root {
                                if is_inside_workspace(cwd, root) {
                                    cursor.affinity = WorkspaceAffinity::Match;
                                    self.matched_convs.insert(cursor.conv_id.clone());
                                } else if !is_shared_system_path(cwd) {
                                    cursor.affinity = WorkspaceAffinity::Other;
                                }
                            }
                        }
                    }
                }
            }

            let mut latest_tok: Option<Value> = None;
            for raw in tail_text.lines() {
                let t = raw.trim();
                if t.is_empty() {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(t) else {
                    continue;
                };
                let ltype = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                if ltype == "turn_context" {
                    if let Some(m) = v.get("payload").and_then(|p| p.get("model")).and_then(|x| x.as_str()) {
                        cursor.model = Some(m.to_string());
                    }
                    if let Some(cwd) = v.get("payload").and_then(|p| p.get("cwd")).and_then(|x| x.as_str()) {
                        cursor.cwd = Some(cwd.to_string());
                        if let Some(ref root) = ws_root {
                            if is_inside_workspace(cwd, root) {
                                cursor.affinity = WorkspaceAffinity::Match;
                                self.matched_convs.insert(cursor.conv_id.clone());
                            } else if cursor.affinity == WorkspaceAffinity::Unknown && !is_shared_system_path(cwd) {
                                cursor.affinity = WorkspaceAffinity::Other;
                            }
                        }
                    }
                } else if ltype == "event_msg"
                    && v.get("payload").and_then(|p| p.get("type")).and_then(|x| x.as_str()) == Some("token_count")
                {
                    latest_tok = Some(v);
                }
            }
            if cursor.affinity == WorkspaceAffinity::Match {
                if let Some(v) = latest_tok {
                    Self::process_line(cursor, &mut self.matched_convs, &v.to_string(), ws_root.as_deref(), state);
                }
            }
        }
        self.diagnostics.matched_files = self.matched_convs.len();
        state.codex_diagnostics = self.diagnostics.clone();
        state.dirty.diagnostics = true;
    }

    /// Phase 1 (no lock, immutable cursors): read / decompress new bytes without advancing cursors.
    pub fn read_pending(&self) -> Vec<PendingCodexBatch> {
        let mut out = Vec::new();
        for (path, cursor) in &self.cursors {
            let Ok(meta) = fs::metadata(path) else {
                continue;
            };
            let size = meta.len();
            let mut next_offset = cursor.offset;
            let mut next_decomp = cursor.decompressed_offset;
            let mut next_last_sz = cursor.last_file_size;
            let mut next_partial = cursor.partial.clone();

            let buf: Vec<u8> = if cursor.is_zst {
                if size < next_last_sz {
                    next_decomp = 0;
                    next_partial.clear();
                }
                if size == next_last_sz {
                    continue;
                }
                let Some(decomp) = decompress_zst_capped(path) else {
                    continue;
                };
                if decomp.len() <= next_decomp {
                    if size != cursor.last_file_size || next_decomp != cursor.decompressed_offset || next_partial != cursor.partial {
                        out.push(PendingCodexBatch {
                            path: path.clone(),
                            lines: Vec::new(),
                            next_offset,
                            next_decompressed_offset: next_decomp,
                            next_last_file_size: size,
                            next_partial,
                        });
                    }
                    continue;
                }
                let remaining = decomp.len() - next_decomp;
                let mut end = next_decomp + remaining.min(MAX_POLL_CHUNK_BYTES);
                if remaining > MAX_POLL_CHUNK_BYTES {
                    if let Some(pos) = decomp[next_decomp..end].iter().rposition(|&b| b == b'\n') {
                        end = next_decomp + pos + 1;
                    }
                }
                let slice = decomp[next_decomp..end].to_vec();
                next_decomp = end;
                if next_decomp >= decomp.len() {
                    next_last_sz = size;
                }
                slice
            } else {
                if size < next_offset {
                    next_offset = 0;
                    next_partial.clear();
                }
                if size == next_offset {
                    if next_offset != cursor.offset || next_partial != cursor.partial {
                        out.push(PendingCodexBatch {
                            path: path.clone(),
                            lines: Vec::new(),
                            next_offset,
                            next_decompressed_offset: next_decomp,
                            next_last_file_size: next_last_sz,
                            next_partial,
                        });
                    }
                    continue;
                }
                let remaining = (size - next_offset) as usize;
                let Ok(mut b) = read_range(path, next_offset, remaining.min(MAX_POLL_CHUNK_BYTES)) else {
                    continue;
                };
                if remaining > MAX_POLL_CHUNK_BYTES {
                    if let Some(pos) = b.iter().rposition(|&c| c == b'\n') {
                        b.truncate(pos + 1);
                    }
                }
                next_offset += b.len() as u64;
                b
            };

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
            out.push(PendingCodexBatch {
                path: path.clone(),
                lines: batch,
                next_offset,
                next_decompressed_offset: next_decomp,
                next_last_file_size: next_last_sz,
                next_partial,
            });
        }
        out
    }

    /// Phase 2 (brief StateEngine lock): commit cursor advances and process lines.
    pub fn apply_lines(&mut self, batches: Vec<PendingCodexBatch>, state: &mut StateEngine) {
        let ws_root = state.workspace_root.clone();
        for b in batches {
            let Some(cursor) = self.cursors.get_mut(&b.path) else {
                continue;
            };
            cursor.offset = b.next_offset;
            cursor.decompressed_offset = b.next_decompressed_offset;
            cursor.last_file_size = b.next_last_file_size;
            cursor.partial = b.next_partial;
            for t in b.lines {
                Self::process_line(cursor, &mut self.matched_convs, &t, ws_root.as_deref(), state);
            }
        }
        self.diagnostics.matched_files = self.matched_convs.len();
        if state.codex_diagnostics.matched_files != self.diagnostics.matched_files
            || state.codex_diagnostics.active_files != self.diagnostics.active_files
            || state.codex_diagnostics.dirs_scanned != self.diagnostics.dirs_scanned
        {
            state.codex_diagnostics = self.diagnostics.clone();
            state.dirty.diagnostics = true;
        }
        let _ = TAIL_HYDRATE_BYTES;
    }

    pub fn poll(&mut self, state: &mut StateEngine) {
        if !state.settings.enabled_providers.codex {
            return;
        }
        let batches = self.read_pending();
        self.apply_lines(batches, state);
    }

    fn process_line(
        cursor: &mut CodexCursor,
        matched_convs: &mut HashSet<String>,
        raw_json: &str,
        ws_root: Option<&str>,
        state: &mut StateEngine,
    ) {
        let Ok(v) = serde_json::from_str::<Value>(raw_json) else {
            return;
        };
        let ltype = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
        let payload = v.get("payload");
        let ts = now_ms();

        if ltype == "session_meta" {
            if let Some(p) = payload {
                if let Some(id) = p.get("id").and_then(|x| x.as_str()) {
                    cursor.session_uuid = Some(id.to_string());
                }
                if let Some(cwd) = p.get("cwd").and_then(|x| x.as_str()) {
                    cursor.cwd = Some(cwd.to_string());
                    if let Some(root) = ws_root {
                        if is_inside_workspace(cwd, root) {
                            cursor.affinity = WorkspaceAffinity::Match;
                            matched_convs.insert(cursor.conv_id.clone());
                        } else if !is_shared_system_path(cwd) {
                            cursor.affinity = WorkspaceAffinity::Other;
                        }
                    }
                }
            }
            return;
        }

        if ltype == "turn_context" {
            if let Some(p) = payload {
                if let Some(m) = p.get("model").and_then(|x| x.as_str()) {
                    cursor.model = Some(m.to_string());
                }
                if let Some(cwd) = p.get("cwd").and_then(|x| x.as_str()) {
                    cursor.cwd = Some(cwd.to_string());
                    if let Some(root) = ws_root {
                        if is_inside_workspace(cwd, root) {
                            cursor.affinity = WorkspaceAffinity::Match;
                            matched_convs.insert(cursor.conv_id.clone());
                        } else if cursor.affinity == WorkspaceAffinity::Unknown && !is_shared_system_path(cwd) {
                            cursor.affinity = WorkspaceAffinity::Other;
                        }
                    }
                }
            }
            return;
        }

        if ltype == "event_msg" {
            if let Some(p) = payload {
                let ptype = p.get("type").and_then(|x| x.as_str()).unwrap_or("");
                if ptype == "agent_reasoning" && cursor.affinity == WorkspaceAffinity::Match {
                    if let Some(txt) = p.get("text").and_then(|x| x.as_str()) {
                        state.subagents.record_thinking(&cursor.conv_id, "codex", txt, ts);
                        state.dirty.agents = true;
                        state.db_dirty_agents = true;
                        state.dirty.timeline = true;
                    }
                } else if ptype == "token_count" && cursor.affinity == WorkspaceAffinity::Match {
                    if let Some(u) = p.get("info").and_then(|i| i.get("last_token_usage")) {
                        let input_total = u.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                        let cached = u
                            .get("cached_input_tokens")
                            .and_then(|x| x.as_u64())
                            .unwrap_or(0)
                            .min(input_total);
                        let out = u.get("output_tokens").and_then(|x| x.as_u64());
                        let step_key = p
                            .get("info")
                            .and_then(|i| i.get("total_token_usage"))
                            .map(|t| {
                                format!(
                                    "tok:{}:{}:{}",
                                    t.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                                    t.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                                    t.get("cached_input_tokens").and_then(|x| x.as_u64()).unwrap_or(0)
                                )
                            })
                            .or_else(|| {
                                v.get("timestamp")
                                    .and_then(|x| x.as_str())
                                    .map(|s| format!("tok:{s}"))
                            });
                        if state.subagents.record_turn_metrics(
                            &cursor.conv_id,
                            "codex",
                            step_key.as_deref(),
                            cursor.model.as_deref(),
                            input_total.saturating_sub(cached),
                            cached,
                            input_total,
                            out,
                            ts,
                        ) {
                            state.dirty.agents = true;
                            state.db_dirty_agents = true;
                            state.dirty.metrics = true;
                        }
                    }
                }
            }
            return;
        }

        if ltype == "response_item" {
            let Some(p) = payload else { return };
            let ptype = p.get("type").and_then(|x| x.as_str()).unwrap_or("");
            if matches!(ptype, "function_call_output" | "custom_tool_call_output") {
                if cursor.affinity == WorkspaceAffinity::Match {
                    if let Some(cid) = p.get("call_id").and_then(|x| x.as_str()) {
                        let out_str = p.get("output").and_then(|x| x.as_str()).unwrap_or("");
                        let exit_code = super::parse_command_exit_code(out_str).or(Some(0));
                        state.record_command_finish(cid, exit_code, out_str, ts);
                    }
                }
                return;
            }
            if ptype != "function_call" && ptype != "custom_tool_call" {
                return;
            }
            let call_id_opt = p.get("call_id").and_then(|x| x.as_str()).map(|s| s.to_string());
            if let Some(ref cid) = call_id_opt {
                if !cursor.seen_call_ids.insert(cid.clone()) {
                    return;
                }
            }
            let Some(root) = ws_root else { return };
            let name = p.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let raw_args = p.get("arguments").or_else(|| p.get("input"));
            let parsed_args: Value = match raw_args {
                Some(Value::Object(_)) => raw_args.cloned().unwrap(),
                Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.clone())),
                _ => Value::Null,
            };

            if name == "apply_patch" {
                if cursor.affinity != WorkspaceAffinity::Match {
                    return;
                }
                let patch_txt = match &parsed_args {
                    Value::String(s) => s.as_str(),
                    Value::Object(m) => m
                        .get("patch")
                        .or_else(|| m.get("raw"))
                        .and_then(|x| x.as_str())
                        .unwrap_or(""),
                    _ => "",
                };
                for act in parse_apply_patch_actions(patch_txt) {
                    let abs_path = if Path::new(&act.file_path).is_absolute() {
                        PathBuf::from(&act.file_path)
                    } else {
                        Path::new(cursor.cwd.as_deref().unwrap_or(root)).join(&act.file_path)
                    };
                    let abs = abs_path.to_string_lossy().into_owned();
                    let Some(rel) = to_workspace_relative(&abs, root) else {
                        continue;
                    };
                    if rel.is_empty() {
                        continue;
                    }
                    let ev = NormalizedToolEvent {
                        kind: "tool_start".into(),
                        tool_name: "apply_patch".into(),
                        file_path: abs,
                        rel_path: rel,
                        action: act.action.to_string(),
                        timestamp: ts,
                        source: "transcript".into(),
                        agent_id: Some(cursor.conv_id.clone()),
                        agent_role: Some("Codex CLI".into()),
                        agent_model: cursor.model.clone(),
                        agent_color: None,
                        provider: Some("codex".into()),
                        root_conv_id: Some(cursor.conv_id.clone()),
                    };
                    state.ingest_event(&ev);
                }
                return;
            }

            if name == "exec" {
                let js_src = match &parsed_args {
                    Value::String(s) => s.as_str(),
                    Value::Object(m) => m
                        .get("input")
                        .or_else(|| m.get("code"))
                        .or_else(|| m.get("script"))
                        .and_then(|x| x.as_str())
                        .unwrap_or(""),
                    _ => "",
                };
                for (call_idx, call) in extract_js_exec_calls(js_src).into_iter().enumerate() {
                    if let Some(ref wd) = call.workdir {
                        if is_inside_workspace(wd, root) {
                            cursor.affinity = WorkspaceAffinity::Match;
                            matched_convs.insert(cursor.conv_id.clone());
                        } else if !is_shared_system_path(wd) {
                            continue;
                        }
                    }
                    if cursor.affinity != WorkspaceAffinity::Match {
                        continue;
                    }
                    let cid = call_id_opt
                        .as_ref()
                        .map(|base| if call_idx == 0 { base.clone() } else { format!("{base}:{call_idx}") })
                        .unwrap_or_else(|| {
                            let seq = state.next_cmd_seq();
                            format!("codex:{}:{ts}:{seq}", cursor.conv_id)
                        });
                    state.record_command_start(
                        cid,
                        &cursor.conv_id,
                        "codex",
                        Some("Codex CLI"),
                        cursor.model.as_deref(),
                        &call.cmd,
                        None,
                        ts,
                    );
                    for act in extract_workspace_file_actions(&call.cmd, root, call.workdir.as_deref()) {
                        let ev = NormalizedToolEvent {
                            kind: "tool_start".into(),
                            tool_name: "exec".into(),
                            file_path: Path::new(root).join(&act.rel_path).to_string_lossy().into_owned(),
                            rel_path: act.rel_path,
                            action: act.action.to_string(),
                            timestamp: ts,
                            source: "transcript".into(),
                            agent_id: Some(cursor.conv_id.clone()),
                            agent_role: Some("Codex CLI".into()),
                            agent_model: cursor.model.clone(),
                            agent_color: None,
                            provider: Some("codex".into()),
                            root_conv_id: Some(cursor.conv_id.clone()),
                        };
                        state.ingest_event(&ev);
                    }
                }
                if cursor.affinity == WorkspaceAffinity::Match && js_src.contains("*** Begin Patch") {
                    let unescaped = js_src
                        .replace("\\r\\n", "\n")
                        .replace("\\n", "\n")
                        .replace("\\r", "\n")
                        .replace("\\\"", "\"")
                        .replace("\\\\", "\\");
                    for act in parse_apply_patch_actions(&unescaped) {
                        let abs_path = if Path::new(&act.file_path).is_absolute() {
                            PathBuf::from(&act.file_path)
                        } else {
                            Path::new(cursor.cwd.as_deref().unwrap_or(root)).join(&act.file_path)
                        };
                        let abs = abs_path.to_string_lossy().into_owned();
                        let Some(rel) = to_workspace_relative(&abs, root) else {
                            continue;
                        };
                        if rel.is_empty() {
                            continue;
                        }
                        let ev = NormalizedToolEvent {
                            kind: "tool_start".into(),
                            tool_name: "apply_patch".into(),
                            file_path: abs,
                            rel_path: rel,
                            action: act.action.to_string(),
                            timestamp: ts,
                            source: "transcript".into(),
                            agent_id: Some(cursor.conv_id.clone()),
                            agent_role: Some("Codex CLI".into()),
                            agent_model: cursor.model.clone(),
                            agent_color: None,
                            provider: Some("codex".into()),
                            root_conv_id: Some(cursor.conv_id.clone()),
                        };
                        state.ingest_event(&ev);
                    }
                }
                return;
            }

            if matches!(name, "exec_command" | "shell_command" | "shell") {
                let workdir = parsed_args
                    .get("workdir")
                    .or_else(|| parsed_args.get("cwd"))
                    .and_then(|x| x.as_str());
                if let Some(wd) = workdir {
                    if is_inside_workspace(wd, root) {
                        cursor.affinity = WorkspaceAffinity::Match;
                        matched_convs.insert(cursor.conv_id.clone());
                    } else if !is_shared_system_path(wd) {
                        return;
                    }
                }
                if cursor.affinity != WorkspaceAffinity::Match {
                    return;
                }
                let cmd_str = parsed_args
                    .get("command")
                    .or_else(|| parsed_args.get("cmd"))
                    .or_else(|| parsed_args.get("script"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let cid = call_id_opt.unwrap_or_else(|| {
                    let seq = state.next_cmd_seq();
                    format!("codex:{}:{ts}:{seq}", cursor.conv_id)
                });
                state.record_command_start(
                    cid,
                    &cursor.conv_id,
                    "codex",
                    Some("Codex CLI"),
                    cursor.model.as_deref(),
                    cmd_str,
                    None,
                    ts,
                );
                for act in extract_workspace_file_actions(cmd_str, root, workdir) {
                    let ev = NormalizedToolEvent {
                        kind: "tool_start".into(),
                        tool_name: name.to_string(),
                        file_path: Path::new(root).join(&act.rel_path).to_string_lossy().into_owned(),
                        rel_path: act.rel_path,
                        action: act.action.to_string(),
                        timestamp: ts,
                        source: "transcript".into(),
                        agent_id: Some(cursor.conv_id.clone()),
                        agent_role: Some("Codex CLI".into()),
                        agent_model: cursor.model.clone(),
                        agent_color: None,
                        provider: Some("codex".into()),
                        root_conv_id: Some(cursor.conv_id.clone()),
                    };
                    state.ingest_event(&ev);
                }
                return;
            }

            if cursor.affinity == WorkspaceAffinity::Match && !name.is_empty() {
                let summary = parsed_args
                    .as_object()
                    .and_then(super::extract_tool_summary_from_map);
                state.record_tool_call(
                    &cursor.conv_id,
                    "codex",
                    Some("Codex CLI"),
                    cursor.model.as_deref(),
                    name,
                    summary.as_deref(),
                    ts,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hydrates_large_session_meta_and_polls_powershell_command() {
        let root = std::env::temp_dir().join(format!("ale-codex-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let ws = root.join("repo");
        let sessions = root.join("sessions");
        let day_dir = sessions.join("2026").join("11").join("26");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&day_dir).unwrap();
        fs::write(ws.join("big.rs"), "fn main() {}\n").unwrap();
        fs::create_dir_all(ws.join("web").join("src").join("hooks")).unwrap();
        fs::write(ws.join("web").join("src").join("hooks").join("useProgress.ts"), "").unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let rollout = day_dir.join("rollout-2026-11-26T12-00-00-c1.jsonl");
        let l1 = serde_json::json!({
            "type": "session_meta",
            "payload": { "id": "c1", "base_instructions": "B".repeat(18_000), "cwd": ws_str }
        });
        let l2 = serde_json::json!({
            "type": "response_item",
            "payload": {
                "type": "custom_tool_call",
                "name": "exec",
                "call_id": "call-exec-1",
                "input": r#"const r = await tools.exec_command({cmd:"Get-Content big.rs; Get-Content -Encoding utf8 web\\src\\hooks\\useProgress.ts"});"#
            }
        });
        fs::write(&rollout, format!("{l1}\n")).unwrap();

        let mut tailer = CodexTailer::new(Some(sessions));
        let mut state = StateEngine::default();
        state.workspace_root = Some(ws_str);
        tailer.hydrate(&mut state);
        assert_eq!(tailer.diagnostics.matched_files, 1);

        fs::write(&rollout, format!("{l1}\n{l2}\n")).unwrap();
        tailer.poll(&mut state);
        assert!(state.file_state.statuses_map().contains_key("big.rs"));
        assert!(state.file_state.statuses_map().contains_key("web/src/hooks/useProgress.ts"));
        assert_eq!(state.subagents.get_agents().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn collects_todays_session_even_when_mtime_is_stale() {
        let root = std::env::temp_dir().join(format!("ale-codex-recent-day-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (y, m, d) = utc_ymd_parts(now_ms());
        let day_dir = root.join(y).join(m).join(d);
        fs::create_dir_all(&day_dir).unwrap();
        let rollout = day_dir.join("rollout-today.jsonl");
        fs::write(&rollout, "{}\n").unwrap();

        let future_cutoff = now_ms() + 86_400_000;
        let found = collect_session_files(&root, future_cutoff);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0, rollout);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn foreign_session_with_shared_tmp_workdir_does_not_leak_commands() {
        let root = std::env::temp_dir().join(format!("ale-codex-shared-tmp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let active_ws = root.join("active-repo");
        let other_ws = root.join("other-repo");
        let sessions = root.join("sessions");
        let (y, m, d) = utc_ymd_parts(now_ms());
        let day_dir = sessions.join(y).join(m).join(d);
        fs::create_dir_all(&active_ws).unwrap();
        fs::create_dir_all(&other_ws).unwrap();
        fs::create_dir_all(&day_dir).unwrap();

        let rollout = day_dir.join("rollout-foreign.jsonl");
        let l1 = serde_json::json!({
            "type": "session_meta",
            "payload": { "id": "foreign-1", "cwd": other_ws.to_string_lossy() }
        });
        let tmp_dir = std::env::temp_dir().to_string_lossy().into_owned();
        let l2 = serde_json::json!({
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "name": "exec_command",
                "call_id": "foreign-call-1",
                "arguments": serde_json::json!({
                    "cmd": "echo leak-probe",
                    "workdir": tmp_dir
                }).to_string()
            }
        });
        fs::write(&rollout, format!("{l1}\n{l2}\n")).unwrap();

        let mut tailer = CodexTailer::new(Some(sessions));
        let mut state = StateEngine::default();
        state.workspace_root = Some(active_ws.to_string_lossy().into_owned());
        tailer.hydrate(&mut state);
        tailer.poll(&mut state);

        assert!(state.commands.get_commands().is_empty());
        assert!(state.subagents.get_agents().is_empty());
        let _ = fs::remove_dir_all(&root);
    }
}

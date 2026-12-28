pub mod antigravity;
pub mod claude;
pub mod cmd_parser;
pub mod codex;
pub mod zstd_reader;

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crossbeam_channel::{bounded, select, tick, unbounded, Sender};

use crate::state::StateEngine;
use antigravity::AntigravityTailer;
use claude::ClaudeTailer;
use codex::CodexTailer;

pub const ACTIVE_TRANSCRIPT_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
pub const MAX_POLL_CHUNK_BYTES: usize = 256 * 1024;
pub const TAIL_HYDRATE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceAffinity {
    Unknown,
    Match,
    Other,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn read_range(path: &Path, offset: u64, len: usize) -> std::io::Result<Vec<u8>> {
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; len];
    let n = f.read(&mut buf)?;
    buf.truncate(n);
    Ok(buf)
}

pub fn read_first_head_line(path: &Path, total_size: u64) -> String {
    if total_size == 0 {
        return String::new();
    }
    let max_read = (total_size as usize).min(MAX_POLL_CHUNK_BYTES);
    let mut target = max_read.min(TAIL_HYDRATE_BYTES);
    loop {
        let Ok(buf) = read_range(path, 0, target) else {
            return String::new();
        };
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            return String::from_utf8_lossy(&buf[..pos]).trim().to_string();
        }
        if target >= max_read {
            return String::from_utf8_lossy(&buf).trim().to_string();
        }
        target = (target + TAIL_HYDRATE_BYTES).min(max_read);
    }
}

pub enum TailerCmd {
    Hydrate(Option<Sender<()>>),
    Shutdown,
}

pub struct TailerHandle {
    tx: Sender<TailerCmd>,
    worker: Option<std::thread::JoinHandle<()>>,
}

/// Run a tailer step; a panic is logged and swallowed so it can never kill the
/// tailer thread or poison the shared StateEngine mutex.
fn guarded<F: FnOnce()>(label: &str, f: F) {
    if let Err(e) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        let msg = e
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| e.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "unknown panic".to_string());
        eprintln!("[ale-core] tailer step '{label}' panicked: {msg}");
    }
}

/// Cap for a transcript line fragment waiting for its newline.
pub const MAX_PARTIAL_BYTES: usize = 4 * 1024 * 1024;

pub fn parse_command_exit_code(output: &str) -> Option<i64> {
    for prefix in ["Exit code:", "Process exited with code ", "exit code:"] {
        if let Some(pos) = output.find(prefix) {
            let rest = output[pos + prefix.len()..].trim_start();
            let num: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '-')
                .collect();
            if let Ok(code) = num.parse::<i64>() {
                return Some(code);
            }
        }
    }
    None
}

pub fn extract_tool_summary_from_map(
    args: &serde_json::Map<String, serde_json::Value>,
) -> Option<String> {
    let get_str = |k: &str| -> Option<String> {
        let s = args.get(k)?.as_str()?.trim();
        let clean = s
            .strip_prefix('"')
            .and_then(|x| x.strip_suffix('"'))
            .unwrap_or(s)
            .trim();
        if clean.is_empty() {
            None
        } else {
            let redacted = crate::redact::redact_preview(clean, 160, false);
            if redacted.is_empty() { None } else { Some(redacted) }
        }
    };
    if let (Some(role), Some(tn)) = (get_str("Role"), get_str("TypeName")) {
        return Some(format!("{role} ({tn})"));
    }
    if let Some(srv) = get_str("ServerName") {
        if let Some(uri) = get_str("Uri") {
            return Some(format!("{srv} · {uri}"));
        }
        return Some(srv);
    }
    for k in [
        "query",
        "q",
        "url",
        "domain",
        "Role",
        "subagent_type",
        "description",
        "Description",
        "toolSummary",
        "Action",
        "Prompt",
        "prompt",
        "TaskId",
    ] {
        if let Some(val) = get_str(k) {
            return Some(val);
        }
    }
    None
}

/// Disk-read result for text tailers; cursor state only advances once apply_lines succeeds.
pub struct PendingTextBatch {
    pub path: PathBuf,
    pub lines: Vec<String>,
    pub next_offset: u64,
    pub next_partial: String,
}

impl TailerHandle {
    pub fn start(state: Arc<Mutex<StateEngine>>) -> Self {
        let (tx, rx) = unbounded::<TailerCmd>();
        let worker = std::thread::spawn(move || {
            let mut agy = AntigravityTailer::default();
            let mut claude = ClaudeTailer::default();
            let mut codex = CodexTailer::default();

            let mut hydrated_epoch: u64 = 0;

            if let Ok(mut st) = state.lock() {
                guarded("hydrate", || {
                    agy.hydrate(&mut st);
                    claude.hydrate(&mut st);
                    codex.hydrate(&mut st);
                    hydrated_epoch = st.epoch;
                });
            }

            let poll_tick = tick(Duration::from_millis(200));
            let rescan_tick = tick(Duration::from_millis(500));

            let run_hydrate = |ack: Option<Sender<()>>,
                               hydrated_ep: &mut u64,
                               agy: &mut AntigravityTailer,
                               claude: &mut ClaudeTailer,
                               codex: &mut CodexTailer| {
                if let Ok(mut st) = state.lock() {
                    guarded("hydrate", || {
                        agy.hydrate(&mut st);
                        claude.hydrate(&mut st);
                        codex.hydrate(&mut st);
                        *hydrated_ep = st.epoch;
                    });
                }
                if let Some(tx_ack) = ack {
                    let _ = tx_ack.send(());
                }
            };

            loop {
                select! {
                    recv(rx) -> msg => match msg {
                        Ok(TailerCmd::Hydrate(ack)) => {
                            run_hydrate(ack, &mut hydrated_epoch, &mut agy, &mut claude, &mut codex);
                        }
                        Ok(TailerCmd::Shutdown) | Err(_) => break,
                    },
                    recv(poll_tick) -> _ => {
                        // Drain queued Hydrate/Shutdown before polling so an epoch bump never polls stale affinities.
                        let mut shutdown = false;
                        while let Ok(cmd) = rx.try_recv() {
                            match cmd {
                                TailerCmd::Hydrate(ack) => {
                                    run_hydrate(ack, &mut hydrated_epoch, &mut agy, &mut claude, &mut codex);
                                }
                                TailerCmd::Shutdown => {
                                    shutdown = true;
                                    break;
                                }
                            }
                        }
                        if shutdown {
                            break;
                        }
                        // Phase 1: snapshot cheap settings only if this epoch has already been hydrated.
                        let snap = state.lock().ok().and_then(|st| {
                            if st.epoch != hydrated_epoch {
                                None
                            } else {
                                Some((
                                    st.epoch,
                                    st.settings.enabled_providers.antigravity,
                                    st.settings.enabled_providers.claude_code,
                                    st.settings.enabled_providers.codex,
                                ))
                            }
                        });
                        if let Some((epoch, en_agy, en_claude, en_codex)) = snap {
                            // Phase 2: disk reads / zstd decompression with NO state lock held.
                            let mut agy_b = Vec::new();
                            let mut claude_b = Vec::new();
                            let mut codex_b = Vec::new();
                            guarded("read_pending", || {
                                if en_agy {
                                    agy_b = agy.read_pending();
                                }
                                if en_claude {
                                    claude_b = claude.read_pending();
                                }
                                if en_codex {
                                    codex_b = codex.read_pending();
                                }
                            });
                            // Phase 3: apply and commit cursor positions.
                            let has_batches = !(agy_b.is_empty() && claude_b.is_empty() && codex_b.is_empty());
                            if has_batches {
                                if let Ok(mut st) = state.lock() {
                                    if st.epoch == epoch && st.epoch == hydrated_epoch {
                                        guarded("agy.apply", || agy.apply_lines(std::mem::take(&mut agy_b), &mut st));
                                        guarded("claude.apply", || claude.apply_lines(std::mem::take(&mut claude_b), &mut st));
                                        guarded("codex.apply", || codex.apply_lines(std::mem::take(&mut codex_b), &mut st));
                                    }
                                }
                            }
                        }
                    },
                    recv(rescan_tick) -> _ => {
                        let rescan_cfg = state.lock().ok().and_then(|s| {
                            if s.workspace_root.is_none() || s.epoch != hydrated_epoch {
                                None
                            } else {
                                Some((
                                    s.settings.enabled_providers.antigravity,
                                    s.settings.enabled_providers.claude_code,
                                    s.settings.enabled_providers.codex,
                                    s.settings.custom_codex_path.clone(),
                                ))
                            }
                        });
                        if let Some((en_agy, en_claude, en_codex, custom_codex)) = rescan_cfg {
                            guarded("discover", || {
                                if en_agy {
                                    agy.discover(false);
                                }
                                if en_claude {
                                    claude.discover(false);
                                }
                                if en_codex {
                                    codex.discover(custom_codex.as_deref(), false);
                                }
                            });
                        }
                        if let Ok(mut st) = state.lock() {
                            if st.codex_diagnostics.dirs_scanned != codex.diagnostics.dirs_scanned
                                || st.codex_diagnostics.active_files != codex.diagnostics.active_files
                            {
                                st.codex_diagnostics = codex.diagnostics.clone();
                                st.dirty.diagnostics = true;
                            }
                        }
                    }
                }
            }
        });
        Self {
            tx,
            worker: Some(worker),
        }
    }

    pub fn hydrate(&self) {
        let _ = self.tx.send(TailerCmd::Hydrate(None));
    }

    pub fn hydrate_and_wait(&self, timeout: Duration) {
        let (ack_tx, ack_rx) = bounded(1);
        if self.tx.send(TailerCmd::Hydrate(Some(ack_tx))).is_ok() {
            let _ = ack_rx.recv_timeout(timeout);
        }
    }

    pub fn shutdown(&mut self) {
        let _ = self.tx.send(TailerCmd::Shutdown);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_tool_summary_redacts_url_credentials_past_160_chars() {
        let mut map = serde_json::Map::new();
        let long_pad = "a".repeat(165);
        map.insert(
            "url".into(),
            serde_json::Value::String(format!("https://alice:secretpass123@{long_pad}.example.com/path")),
        );
        let sum = extract_tool_summary_from_map(&map).unwrap();
        assert!(!sum.contains("secretpass123"));
    }
}

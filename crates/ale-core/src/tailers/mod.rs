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

use crate::db::{AgentInput, DbHandle, LogInput, UsageInput};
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

fn local_day_utc_fallback(ts_ms: i64) -> String {
    let secs = ts_ms / 1000;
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
    format!("{year:04}-{m:02}-{d:02}")
}

fn persist_live_updates(state: &mut StateEngine, db_arc: &Arc<Mutex<Option<DbHandle>>>) {
    if state.project_key.is_empty() {
        return;
    }
    let Ok(guard) = db_arc.lock() else {
        return;
    };
    let Some(ref db) = *guard else {
        return;
    };
    let new_logs = state.subagents.drain_unpersisted_timeline();
    let live_agents: Vec<_> = if state.dirty.agents {
        state
            .subagents
            .get_agents()
            .into_iter()
            .filter(|a| a.restored != Some(true))
            .collect()
    } else {
        Vec::new()
    };
    if new_logs.is_empty() && live_agents.is_empty() {
        return;
    }
    let project = &state.project_key;
    let custom_rates = if state.settings.custom_model_rates.is_empty() {
        None
    } else {
        Some(state.settings.custom_model_rates.clone())
    };
    for a in live_agents {
        let session_id = a.root_conv_id.clone().unwrap_or_else(|| a.id.clone());
        let model = a.model.clone().unwrap_or_default();
        if a.turns > 0 && (a.input_tokens > 0 || a.output_tokens > 0 || a.cache_read_tokens > 0) {
            let _ = db.record_usage(UsageInput {
                session_id: session_id.clone(),
                request_id: a.id.clone(),
                message_id: "live-cum".to_string(),
                project: project.clone(),
                model: model.clone(),
                day: local_day_utc_fallback(a.last_activity_at),
                ts: a.last_activity_at,
                tokens_in: a.input_tokens,
                tokens_out: a.output_tokens,
                cache_write_5m: 0,
                cache_write_1h: 0,
                cache_read: a.cache_read_tokens,
                custom_rates: custom_rates.clone(),
            });
        }
        let _ = db.upsert_agent(AgentInput {
            id: a.id.clone(),
            project: project.clone(),
            session_id,
            role: a.role,
            type_name: a.type_name,
            provider: a.provider.unwrap_or_default(),
            model,
            color: a.color,
            is_main: a.is_main,
            status: a.status,
            started_at: a.started_at,
            updated_at: a.last_activity_at,
            turns: a.turns,
            files_touched: a.files_touched,
            input_tokens: a.input_tokens,
            output_tokens: a.output_tokens,
            cache_read_tokens: a.cache_read_tokens,
            last_thinking: a.last_thinking.unwrap_or_default(),
        });
    }
    for ev in new_logs {
        let _ = db.record_log(LogInput {
            session_id: ev.root_conv_id.unwrap_or_else(|| ev.agent_id.clone()),
            project: project.clone(),
            kind: ev.kind,
            day: local_day_utc_fallback(ev.timestamp),
            ts: ev.timestamp,
            payload: ev.title.clone(),
            agent_id: ev.agent_id,
            agent_role: ev.agent_role,
            agent_color: ev.agent_color,
            title: ev.title,
            detail: ev.detail.unwrap_or_default(),
        });
    }
}

impl TailerHandle {
    pub fn start(state: Arc<Mutex<StateEngine>>, db: Arc<Mutex<Option<DbHandle>>>) -> Self {
        let (tx, rx) = unbounded::<TailerCmd>();
        let worker = std::thread::spawn(move || {
            let mut agy = AntigravityTailer::default();
            let mut claude = ClaudeTailer::default();
            let mut codex = CodexTailer::default();

            if let Ok(mut st) = state.lock() {
                agy.hydrate(&mut st);
                claude.hydrate(&mut st);
                codex.hydrate(&mut st);
                persist_live_updates(&mut st, &db);
            }

            let poll_tick = tick(Duration::from_millis(200));
            let rescan_tick = tick(Duration::from_millis(500));

            loop {
                select! {
                    recv(rx) -> msg => match msg {
                        Ok(TailerCmd::Hydrate(ack)) => {
                            if let Ok(mut st) = state.lock() {
                                agy.hydrate(&mut st);
                                claude.hydrate(&mut st);
                                codex.hydrate(&mut st);
                                persist_live_updates(&mut st, &db);
                            }
                            if let Some(tx_ack) = ack {
                                let _ = tx_ack.send(());
                            }
                        }
                        Ok(TailerCmd::Shutdown) | Err(_) => break,
                    },
                    recv(poll_tick) -> _ => {
                        if let Ok(mut st) = state.lock() {
                            agy.poll(&mut st);
                            claude.poll(&mut st);
                            codex.poll(&mut st);
                            persist_live_updates(&mut st, &db);
                        }
                    },
                    recv(rescan_tick) -> _ => {
                        let custom_codex = state.lock().ok().and_then(|s| s.settings.custom_codex_path.clone());
                        agy.discover(false);
                        claude.discover(false);
                        codex.discover(custom_codex.as_deref(), false);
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

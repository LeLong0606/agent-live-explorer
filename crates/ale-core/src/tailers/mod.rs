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

use crossbeam_channel::{select, tick, unbounded, Sender};

use crate::state::StateEngine;
use antigravity::AntigravityTailer;
use claude::ClaudeTailer;
use codex::CodexTailer;

pub const ACTIVE_TRANSCRIPT_WINDOW_MS: i64 = 10 * 60 * 1000;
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
    Hydrate,
    Shutdown,
}

pub struct TailerHandle {
    tx: Sender<TailerCmd>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl TailerHandle {
    pub fn start(state: Arc<Mutex<StateEngine>>) -> Self {
        let (tx, rx) = unbounded::<TailerCmd>();
        let worker = std::thread::spawn(move || {
            let mut agy = AntigravityTailer::default();
            let mut claude = ClaudeTailer::default();
            let mut codex = CodexTailer::default();

            if let Ok(mut st) = state.lock() {
                agy.hydrate(&mut st);
                claude.hydrate(&mut st);
                codex.hydrate(&mut st);
            }

            let poll_tick = tick(Duration::from_millis(200));
            let rescan_tick = tick(Duration::from_millis(2500));

            loop {
                select! {
                    recv(rx) -> msg => match msg {
                        Ok(TailerCmd::Hydrate) => {
                            if let Ok(mut st) = state.lock() {
                                agy.hydrate(&mut st);
                                claude.hydrate(&mut st);
                                codex.hydrate(&mut st);
                            }
                        }
                        Ok(TailerCmd::Shutdown) | Err(_) => break,
                    },
                    recv(poll_tick) -> _ => {
                        if let Ok(mut st) = state.lock() {
                            agy.poll(&mut st);
                            claude.poll(&mut st);
                            codex.poll(&mut st);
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
        let _ = self.tx.send(TailerCmd::Hydrate);
    }

    pub fn shutdown(&mut self) {
        let _ = self.tx.send(TailerCmd::Shutdown);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}

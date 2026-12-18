use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crossbeam_channel::{bounded, Receiver, RecvTimeoutError, Sender, TrySendError};
use redb::Database;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tantivy::{Index, IndexReader};

use super::queries::query_cli_on_handles;
use super::schema::{CliQueryOpts, SearchFields};
use super::writer::WriteCmd;

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 256 * 1024;
const MAX_CONCURRENT_CONNS: usize = 16;
const QUERY_META_FILE: &str = "ale-query.json";

#[derive(Clone, Default, Debug)]
pub struct LiveEventHub {
    subs: Arc<Mutex<Vec<Sender<String>>>>,
}

impl LiveEventHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn subscribe(&self) -> Receiver<String> {
        let (tx, rx) = bounded(256);
        if let Ok(mut guard) = self.subs.lock() {
            guard.push(tx);
        }
        rx
    }

    pub fn publish(&self, json_line: String) {
        let Ok(mut guard) = self.subs.lock() else {
            return;
        };
        guard.retain(|tx| match tx.try_send(json_line.clone()) {
            Ok(()) | Err(TrySendError::Full(_)) => true,
            Err(TrySendError::Disconnected(_)) => false,
        });
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointMeta {
    pub port: u16,
    pub token: String,
    pub pid: u32,
    pub data_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackQueryReq {
    pub kind: String,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub since_ms: Option<i64>,
    #[serde(default = "default_limit")]
    pub limit: usize,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub kinds: Option<Vec<String>>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub cursor: Option<(i64, i64)>,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub q: Option<String>,
}

fn default_limit() -> usize {
    20
}

pub struct EndpointHandle {
    data_dir: PathBuf,
    port: u16,
    pid: u32,
    stop: Arc<AtomicBool>,
    active_conns: Arc<AtomicUsize>,
    worker: Option<JoinHandle<()>>,
}

fn random_hex_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("CSPRNG failed: {e}"))?;
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn write_meta_file(path: &Path, meta: &EndpointMeta) -> Result<(), String> {
    let payload = serde_json::to_vec_pretty(meta).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("create ale-query.json.tmp failed: {e}"))?;
        f.write_all(&payload)
            .map_err(|e| format!("write ale-query.json.tmp failed: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(&tmp, &payload).map_err(|e| format!("write ale-query.json failed: {e}"))?;
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename ale-query.json failed: {e}"));
    }
    Ok(())
}

fn write_http_json(stream: &mut TcpStream, status: u16, status_text: &str, body: &serde_json::Value) {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {status} {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&bytes);
    let _ = stream.flush();
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

fn write_sse_stream(
    mut stream: TcpStream,
    live_hub: &LiveEventHub,
    stop: &AtomicBool,
) {
    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n";
    if stream.write_all(hdr.as_bytes()).is_err() || stream.flush().is_err() {
        return;
    }
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let rx = live_hub.subscribe();
    let mut last_keepalive = Instant::now();

    loop {
        if stop.load(Ordering::Acquire) {
            break;
        }
        match rx.recv_timeout(Duration::from_millis(250)) {
            Ok(payload) => {
                let frame = format!("data: {payload}\n\n");
                if stream.write_all(frame.as_bytes()).is_err() || stream.flush().is_err() {
                    break;
                }
                last_keepalive = Instant::now();
            }
            Err(RecvTimeoutError::Timeout) => {
                if last_keepalive.elapsed() >= Duration::from_secs(15) {
                    if stream.write_all(b": keepalive\n\n").is_err() || stream.flush().is_err() {
                        break;
                    }
                    last_keepalive = Instant::now();
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

#[allow(clippy::too_many_arguments)]
fn handle_connection(
    mut stream: TcpStream,
    expected_token: &str,
    db: &Database,
    search_index: &Index,
    search_reader: &IndexReader,
    search_fields: &SearchFields,
    write_tx: &Sender<WriteCmd>,
    live_hub: &LiveEventHub,
    stop: &AtomicBool,
) {
    let deadline = Instant::now() + Duration::from_secs(3);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

    let Ok(cloned) = stream.try_clone() else { return };
    let mut reader = BufReader::new(cloned);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() || request_line.is_empty() {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut total_hdr = request_line.len();
    let mut auth_header: Option<String> = None;
    let mut content_length: usize = 0;

    loop {
        if Instant::now() > deadline {
            write_http_json(&mut stream, 408, "Request Timeout", &json!({ "ok": false, "error": "header timeout" }));
            return;
        }
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                total_hdr += n;
                if total_hdr > MAX_HEADER_BYTES {
                    write_http_json(&mut stream, 431, "Headers Too Large", &json!({ "ok": false, "error": "headers too large" }));
                    return;
                }
                let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                if trimmed.is_empty() {
                    break;
                }
                if let Some((k, v)) = trimmed.split_once(':') {
                    let kl = k.trim().to_ascii_lowercase();
                    let val = v.trim();
                    if kl == "authorization" {
                        auth_header = Some(val.to_string());
                    } else if kl == "content-length" {
                        content_length = val.parse::<usize>().unwrap_or(0);
                    }
                }
            }
        }
    }

    let route_path = path.split('?').next().unwrap_or(path);
    let provided_tok = auth_header
        .as_deref()
        .and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("");

    if route_path == "/v1/live-events" {
        if method != "GET" {
            write_http_json(&mut stream, 405, "Method Not Allowed", &json!({ "ok": false, "error": "method not allowed" }));
            return;
        }
        if !constant_time_eq(provided_tok.as_bytes(), expected_token.as_bytes()) {
            write_http_json(&mut stream, 401, "Unauthorized", &json!({ "ok": false, "error": "unauthorized" }));
            return;
        }
        write_sse_stream(stream, live_hub, stop);
        return;
    }

    if route_path != "/query" {
        write_http_json(&mut stream, 404, "Not Found", &json!({ "ok": false, "error": "not found" }));
        return;
    }
    if method != "POST" {
        write_http_json(&mut stream, 405, "Method Not Allowed", &json!({ "ok": false, "error": "method not allowed" }));
        return;
    }

    if !constant_time_eq(provided_tok.as_bytes(), expected_token.as_bytes()) {
        write_http_json(&mut stream, 401, "Unauthorized", &json!({ "ok": false, "error": "unauthorized" }));
        return;
    }

    if content_length > MAX_BODY_BYTES {
        write_http_json(&mut stream, 413, "Payload Too Large", &json!({ "ok": false, "error": "payload too large" }));
        return;
    }
    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_buf).is_err() {
        write_http_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "incomplete body" }));
        return;
    }

    let req: LoopbackQueryReq = match serde_json::from_slice(&body_buf) {
        Ok(r) => r,
        Err(e) => {
            write_http_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": format!("invalid json: {e}") }));
            return;
        }
    };

    // Ensure queued writes from live tailers are committed before serving live queries.
    let (ack_tx, ack_rx) = bounded(1);
    if write_tx.send(WriteCmd::Flush(ack_tx)).is_ok() {
        let _ = ack_rx.recv_timeout(Duration::from_secs(4));
    }

    let opts = CliQueryOpts {
        project: req.project.as_deref(),
        session: req.session.as_deref(),
        since_ms: req.since_ms,
        limit: req.limit,
        mode: req.mode.as_deref(),
        kinds: req.kinds.as_deref(),
        provider: req.provider.as_deref(),
        cursor: req.cursor,
        file: req.file.as_deref(),
        q: req.q.as_deref(),
    };
    match query_cli_on_handles(db, Some((search_index, search_reader, search_fields)), &req.kind, &opts) {
        Ok(val) => write_http_json(&mut stream, 200, "OK", &val),
        Err(e) => write_http_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": e })),
    }
}

impl EndpointHandle {
    pub fn start(
        data_dir: &Path,
        db: Arc<Database>,
        search_index: Arc<Index>,
        search_reader: Arc<IndexReader>,
        search_fields: SearchFields,
        write_tx: Sender<WriteCmd>,
        live_hub: LiveEventHub,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to bind loopback query endpoint: {e}"))?;
        let _ = listener.set_nonblocking(true);
        let port = listener
            .local_addr()
            .map_err(|e| format!("local_addr failed: {e}"))?
            .port();
        let token = random_hex_token()?;
        let pid = std::process::id();
        let meta = EndpointMeta {
            port,
            token: token.clone(),
            pid,
            data_dir: data_dir.to_string_lossy().into_owned(),
        };
        write_meta_file(&data_dir.join(QUERY_META_FILE), &meta)?;

        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let active_conns = Arc::new(AtomicUsize::new(0));
        let active_worker = Arc::clone(&active_conns);
        let worker = std::thread::spawn(move || {
            loop {
                if stop_flag.load(Ordering::Acquire) {
                    break;
                }
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if stop_flag.load(Ordering::Acquire) {
                            break;
                        }
                        let _ = stream.set_nonblocking(false);
                        if active_worker.load(Ordering::Acquire) >= MAX_CONCURRENT_CONNS {
                            write_http_json(
                                &mut stream,
                                503,
                                "Service Unavailable",
                                &json!({ "ok": false, "error": "too many concurrent queries" }),
                            );
                            continue;
                        }
                        active_worker.fetch_add(1, Ordering::AcqRel);
                        let active_guard = Arc::clone(&active_worker);
                        let tok = token.clone();
                        let db_c = Arc::clone(&db);
                        let idx_c = Arc::clone(&search_index);
                        let rdr_c = Arc::clone(&search_reader);
                        let fields_c = search_fields;
                        let tx_c = write_tx.clone();
                        let hub_c = live_hub.clone();
                        let stop_c = Arc::clone(&stop_flag);
                        std::thread::spawn(move || {
                            struct ConnGuard(Arc<AtomicUsize>);
                            impl Drop for ConnGuard {
                                fn drop(&mut self) {
                                    self.0.fetch_sub(1, Ordering::AcqRel);
                                }
                            }
                            let _guard = ConnGuard(active_guard);
                            handle_connection(
                                stream,
                                &tok,
                                &db_c,
                                &idx_c,
                                &rdr_c,
                                &fields_c,
                                &tx_c,
                                &hub_c,
                                &stop_c,
                            );
                        });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                }
            }
        });

        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            port,
            pid,
            stop,
            active_conns,
            worker: Some(worker),
        })
    }

    pub fn shutdown(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
        let drain_deadline = Instant::now() + Duration::from_millis(1500);
        while self.active_conns.load(Ordering::Acquire) > 0 && Instant::now() < drain_deadline {
            std::thread::sleep(Duration::from_millis(15));
        }
        let meta_path = self.data_dir.join(QUERY_META_FILE);
        if let Ok(bytes) = fs::read(&meta_path) {
            if let Ok(meta) = serde_json::from_slice::<EndpointMeta>(&bytes) {
                if meta.pid == self.pid && meta.port == self.port {
                    let _ = fs::remove_file(&meta_path);
                }
            }
        }
    }
}

impl Drop for EndpointHandle {
    fn drop(&mut self) {
        if self.worker.is_some() {
            self.shutdown();
        }
    }
}

/// Attempts a fast loopback query against the running sidecar.
/// Returns `None` if no live endpoint exists (caller falls back to direct local open).
pub fn try_query_loopback(
    data_dir: &Path,
    req: &LoopbackQueryReq,
) -> Option<Result<serde_json::Value, String>> {
    let meta_bytes = fs::read(data_dir.join(QUERY_META_FILE)).ok()?;
    let meta: EndpointMeta = serde_json::from_slice(&meta_bytes).ok()?;
    if meta.port == 0 || meta.token.is_empty() {
        return None;
    }

    let addr: SocketAddr = ([127, 0, 0, 1], meta.port).into();
    // ConnectionRefused returns immediately (<1ms) on loopback; 1500ms guards heavy CPU/disk spikes.
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(1500)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let body = serde_json::to_vec(req).ok()?;
    let http_req = format!(
        "POST /query HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        meta.port,
        meta.token,
        body.len()
    );
    stream.write_all(http_req.as_bytes()).ok()?;
    stream.write_all(&body).ok()?;
    stream.flush().ok()?;
    let _ = stream.shutdown(std::net::Shutdown::Write);

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).ok()?;
    let split_pos = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let header_str = String::from_utf8_lossy(&raw[..split_pos]);
    let status_code = header_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())?;
    let json_val: serde_json::Value = serde_json::from_slice(&raw[split_pos + 4..]).ok()?;

    if status_code == 200 {
        Some(Ok(json_val))
    } else if status_code == 401 {
        // Stale or mismatched ale-query.json; fall back to direct DB open if available.
        None
    } else {
        let err_msg = json_val["error"]
            .as_str()
            .unwrap_or("loopback query error")
            .to_string();
        Some(Err(err_msg))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::DbHandle;

    #[test]
    fn sse_live_events_requires_bearer_and_streams_payloads() {
        let tmp = std::env::temp_dir().join(format!(
            "ale_sse_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let mut db = DbHandle::open(&tmp).expect("open DbHandle");
        let meta_bytes = fs::read(tmp.join(QUERY_META_FILE)).expect("read ale-query.json");
        let meta: EndpointMeta = serde_json::from_slice(&meta_bytes).expect("parse meta");
        let addr: SocketAddr = ([127, 0, 0, 1], meta.port).into();

        // 1. Missing bearer token -> 401
        {
            let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).expect("connect");
            s.set_read_timeout(Some(Duration::from_secs(2))).ok();
            s.write_all(b"GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
                .expect("write");
            let mut raw = String::new();
            s.read_to_string(&mut raw).expect("read 401");
            assert!(raw.starts_with("HTTP/1.1 401 Unauthorized"), "got: {raw}");
        }

        // 2. Valid bearer token -> 200 SSE + receives published payload
        {
            let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).expect("connect");
            s.set_read_timeout(Some(Duration::from_secs(3))).ok();
            let req = format!(
                "GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\n\r\n",
                meta.token
            );
            s.write_all(req.as_bytes()).expect("write");
            s.flush().ok();

            let mut reader = BufReader::new(s);
            let mut status = String::new();
            reader.read_line(&mut status).expect("status line");
            assert!(status.starts_with("HTTP/1.1 200 OK"), "got: {status}");

            let mut saw_ct = false;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).expect("hdr line");
                if line.trim().is_empty() {
                    break;
                }
                if line.to_ascii_lowercase().contains("text/event-stream") {
                    saw_ct = true;
                }
            }
            assert!(saw_ct, "missing text/event-stream header");

            // Give the server thread a moment to subscribe, then publish an event.
            std::thread::sleep(Duration::from_millis(50));
            let payload = json!({
                "relPath": "src/main.rs",
                "action": "edit",
                "agentId": "a1",
                "provider": "claude-code",
                "ts": 1734500000000i64
            })
            .to_string();
            db.live_hub().publish(payload.clone());

            let mut data_line = String::new();
            reader.read_line(&mut data_line).expect("sse data line");
            assert_eq!(data_line.trim(), format!("data: {payload}"));
        }

        db.shutdown();
        let _ = fs::remove_dir_all(&tmp);
    }
}

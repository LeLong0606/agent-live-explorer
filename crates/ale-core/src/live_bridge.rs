use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crossbeam_channel::{bounded, Receiver, RecvTimeoutError, Sender, TrySendError};
use serde::{Deserialize, Serialize};
use serde_json::json;

pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_BODY_BYTES: usize = 256 * 1024;
pub const MAX_CONCURRENT_CONNS: usize = 16;
pub const QUERY_META_FILE: &str = "ale-query.json";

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

pub struct LiveBridgeHandle {
    data_dir: PathBuf,
    port: u16,
    pid: u32,
    stop: Arc<AtomicBool>,
    active_conns: Arc<AtomicUsize>,
    worker: Option<JoinHandle<()>>,
}

pub(crate) struct ParsedHttpHead {
    pub method: String,
    pub route_path: String,
    pub provided_token: String,
    pub content_length: usize,
}

pub(crate) fn random_hex_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("CSPRNG failed: {e}"))?;
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) fn write_meta_file(path: &Path, meta: &EndpointMeta) -> Result<(), String> {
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

pub(crate) fn write_http_json(
    stream: &mut TcpStream,
    status: u16,
    status_text: &str,
    body: &serde_json::Value,
) {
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

pub(crate) fn write_sse_stream(mut stream: TcpStream, live_hub: &LiveEventHub, stop: &AtomicBool) {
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

pub(crate) fn read_http_head<R: BufRead>(
    stream: &mut TcpStream,
    reader: &mut R,
    header_timeout: Duration,
) -> Option<ParsedHttpHead> {
    let deadline = Instant::now() + header_timeout;
    let mut request_line = String::new();
    match reader.read_line(&mut request_line) {
        Ok(0) => return None,
        Err(ref e) if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) => {
            if Instant::now() >= deadline {
                write_http_json(
                    stream,
                    408,
                    "Request Timeout",
                    &json!({ "ok": false, "error": "header timeout" }),
                );
            }
            return None;
        }
        Err(_) => return None,
        Ok(n) if n > MAX_HEADER_BYTES => {
            write_http_json(
                stream,
                431,
                "Headers Too Large",
                &json!({ "ok": false, "error": "headers too large" }),
            );
            return None;
        }
        Ok(_) => {}
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("");
    let route_path = path.split('?').next().unwrap_or(path).to_string();

    let mut total_hdr = request_line.len();
    let mut auth_header: Option<String> = None;
    let mut content_length: usize = 0;

    loop {
        if Instant::now() > deadline {
            write_http_json(
                stream,
                408,
                "Request Timeout",
                &json!({ "ok": false, "error": "header timeout" }),
            );
            return None;
        }
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Err(ref e) if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) => {
                if Instant::now() > deadline {
                    write_http_json(
                        stream,
                        408,
                        "Request Timeout",
                        &json!({ "ok": false, "error": "header timeout" }),
                    );
                    return None;
                }
                break;
            }
            Err(_) => break,
            Ok(n) => {
                total_hdr += n;
                if total_hdr > MAX_HEADER_BYTES {
                    write_http_json(
                        stream,
                        431,
                        "Headers Too Large",
                        &json!({ "ok": false, "error": "headers too large" }),
                    );
                    return None;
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

    let provided_token = auth_header
        .as_deref()
        .and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    Some(ParsedHttpHead {
        method,
        route_path,
        provided_token,
        content_length,
    })
}

fn handle_live_connection(
    mut stream: TcpStream,
    expected_token: &str,
    live_hub: &LiveEventHub,
    stop: &AtomicBool,
    header_timeout: Duration,
) {
    let read_wait = header_timeout.min(Duration::from_secs(2));
    let _ = stream.set_read_timeout(Some(read_wait));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);
    let Some(head) = read_http_head(&mut stream, &mut reader, header_timeout) else {
        return;
    };

    if head.route_path != "/v1/live-events" {
        write_http_json(
            &mut stream,
            404,
            "Not Found",
            &json!({ "ok": false, "error": "not found" }),
        );
        return;
    }
    if head.method != "GET" {
        write_http_json(
            &mut stream,
            405,
            "Method Not Allowed",
            &json!({ "ok": false, "error": "method not allowed" }),
        );
        return;
    }
    if !constant_time_eq(head.provided_token.as_bytes(), expected_token.as_bytes()) {
        write_http_json(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "ok": false, "error": "unauthorized" }),
        );
        return;
    }
    write_sse_stream(stream, live_hub, stop);
}

impl LiveBridgeHandle {
    pub fn start(data_dir: &Path, live_hub: LiveEventHub) -> Result<Self, String> {
        Self::start_with_timeout(data_dir, live_hub, Duration::from_secs(3))
    }

    fn start_with_timeout(
        data_dir: &Path,
        live_hub: LiveEventHub,
        header_timeout: Duration,
    ) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|e| format!("create data_dir failed: {e}"))?;
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to bind loopback live bridge: {e}"))?;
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
                                &json!({ "ok": false, "error": "too many concurrent connections" }),
                            );
                            continue;
                        }
                        active_worker.fetch_add(1, Ordering::AcqRel);
                        let active_guard = Arc::clone(&active_worker);
                        let tok = token.clone();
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
                            handle_live_connection(stream, &tok, &hub_c, &stop_c, header_timeout);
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

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn pid(&self) -> u32 {
        self.pid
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

impl Drop for LiveBridgeHandle {
    fn drop(&mut self) {
        if self.worker.is_some() {
            self.shutdown();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::SocketAddr;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ale_bridge_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn send_raw_http(addr: SocketAddr, raw_req: &[u8]) -> String {
        let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).expect("connect");
        s.set_read_timeout(Some(Duration::from_secs(2))).ok();
        s.write_all(raw_req).expect("write");
        s.flush().ok();
        let mut resp = String::new();
        let _ = s.read_to_string(&mut resp);
        resp
    }

    #[test]
    fn meta_json_has_camel_case_schema_and_64_hex_token() {
        let tmp = make_temp_dir("meta");
        let hub = LiveEventHub::new();
        let mut handle = LiveBridgeHandle::start(&tmp, hub).expect("start LiveBridgeHandle");

        let meta_raw = fs::read_to_string(tmp.join(QUERY_META_FILE)).expect("read ale-query.json");
        let parsed: serde_json::Value = serde_json::from_str(&meta_raw).expect("valid json");
        assert!(parsed["port"].as_u64().unwrap_or(0) > 0);
        assert_eq!(parsed["port"].as_u64(), Some(u64::from(handle.port())));
        assert_eq!(parsed["pid"].as_u64(), Some(u64::from(handle.pid())));
        assert_eq!(
            parsed["dataDir"].as_str(),
            Some(tmp.to_string_lossy().as_ref())
        );
        let tok = parsed["token"].as_str().expect("token string");
        assert_eq!(tok.len(), 64);
        assert!(tok.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(!tmp.join("ale-query.json.tmp").exists());

        handle.shutdown();
        assert!(!tmp.join(QUERY_META_FILE).exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn http_routes_auth_methods_headers_and_sse_streaming() {
        let tmp = make_temp_dir("routes");
        let hub = LiveEventHub::new();
        let mut handle = LiveBridgeHandle::start(&tmp, hub.clone()).expect("start bridge");
        let meta: EndpointMeta = serde_json::from_slice(
            &fs::read(tmp.join(QUERY_META_FILE)).expect("read meta"),
        )
        .expect("parse meta");
        let addr: SocketAddr = ([127, 0, 0, 1], meta.port).into();

        // 1. Missing bearer -> 401
        let r_no_auth = send_raw_http(
            addr,
            b"GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        assert!(r_no_auth.starts_with("HTTP/1.1 401 Unauthorized"), "{r_no_auth}");

        // 2. Wrong bearer -> 401
        let r_bad_auth = send_raw_http(
            addr,
            b"GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer deadbeef\r\nConnection: close\r\n\r\n",
        );
        assert!(r_bad_auth.starts_with("HTTP/1.1 401 Unauthorized"), "{r_bad_auth}");

        // 3. Wrong method -> 405
        let r_post = send_raw_http(
            addr,
            format!(
                "POST /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                meta.token
            )
            .as_bytes(),
        );
        assert!(r_post.starts_with("HTTP/1.1 405 Method Not Allowed"), "{r_post}");

        // 4. Unknown route -> 404
        let r_404 = send_raw_http(
            addr,
            format!(
                "GET /query HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
                meta.token
            )
            .as_bytes(),
        );
        assert!(r_404.starts_with("HTTP/1.1 404 Not Found"), "{r_404}");

        // 5. Oversized headers -> 431
        let big_hdr = "X-Pad: ".to_string() + &"a".repeat(MAX_HEADER_BYTES + 128);
        let r_431 = send_raw_http(
            addr,
            format!(
                "GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\n{big_hdr}\r\n\r\n"
            )
            .as_bytes(),
        );
        assert!(r_431.starts_with("HTTP/1.1 431 Headers Too Large"), "{r_431}");

        // 6. Valid bearer -> 200 SSE stream delivers published JSON payload verbatim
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

            std::thread::sleep(Duration::from_millis(50));
            let payload = json!({
                "relPath": "src/main.rs",
                "action": "read",
                "agentId": "a1",
                "provider": "claude-code",
                "ts": 1734500000000i64
            })
            .to_string();
            hub.publish(payload.clone());

            let mut data_line = String::new();
            reader.read_line(&mut data_line).expect("sse data line");
            assert_eq!(data_line.trim(), format!("data: {payload}"));
        }

        handle.shutdown();
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn slow_header_times_out_with_408() {
        let tmp = make_temp_dir("timeout");
        let hub = LiveEventHub::new();
        let mut handle = LiveBridgeHandle::start_with_timeout(&tmp, hub, Duration::from_millis(80))
            .expect("start bridge");
        let addr: SocketAddr = ([127, 0, 0, 1], handle.port()).into();

        let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).expect("connect");
        s.set_read_timeout(Some(Duration::from_secs(2))).ok();
        s.write_all(b"GET /v1/live-events HTTP/1.1\r\n").expect("partial write");
        s.flush().ok();

        let mut resp = String::new();
        let _ = s.read_to_string(&mut resp);
        assert!(resp.starts_with("HTTP/1.1 408 Request Timeout"), "{resp}");

        handle.shutdown();
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn enforces_max_concurrent_connections_503() {
        let tmp = make_temp_dir("cap");
        let hub = LiveEventHub::new();
        let mut handle = LiveBridgeHandle::start(&tmp, hub).expect("start bridge");
        let meta: EndpointMeta = serde_json::from_slice(
            &fs::read(tmp.join(QUERY_META_FILE)).expect("read meta"),
        )
        .expect("parse meta");
        let addr: SocketAddr = ([127, 0, 0, 1], meta.port).into();

        let mut conns = Vec::with_capacity(MAX_CONCURRENT_CONNS);
        for _ in 0..MAX_CONCURRENT_CONNS {
            let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).expect("connect");
            let req = format!(
                "GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\n\r\n",
                meta.token
            );
            s.write_all(req.as_bytes()).expect("write");
            s.flush().ok();
            conns.push(s);
        }

        // Wait until all MAX_CONCURRENT_CONNS are held active on the server
        let wait_deadline = Instant::now() + Duration::from_secs(2);
        while handle.active_conns.load(Ordering::Acquire) < MAX_CONCURRENT_CONNS
            && Instant::now() < wait_deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(handle.active_conns.load(Ordering::Acquire), MAX_CONCURRENT_CONNS);

        let r_503 = send_raw_http(
            addr,
            b"GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        assert!(r_503.starts_with("HTTP/1.1 503 Service Unavailable"), "{r_503}");

        drop(conns);
        handle.shutdown();
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn hub_backpressure_and_disconnect_pruning() {
        let hub = LiveEventHub::new();
        let rx_keep = hub.subscribe();
        let rx_drop = hub.subscribe();
        drop(rx_drop);

        // Publish > 256 messages; must never block even when rx_keep isn't drained
        for i in 0..300 {
            hub.publish(format!("{{\"seq\":{i}}}"));
        }

        let guard = hub.subs.lock().expect("lock subs");
        assert_eq!(guard.len(), 1, "disconnected subscriber should be pruned");
        drop(guard);

        let first = rx_keep.try_recv().expect("first buffered message");
        assert_eq!(first, "{\"seq\":0}");
    }

    #[test]
    fn shutdown_does_not_unlink_newer_owner_meta_file() {
        let tmp = make_temp_dir("shutdown_guard");
        let hub = LiveEventHub::new();
        let mut handle = LiveBridgeHandle::start(&tmp, hub).expect("start bridge");

        let newer_meta = EndpointMeta {
            port: handle.port().saturating_add(1),
            token: "a".repeat(64),
            pid: handle.pid().saturating_add(1),
            data_dir: tmp.to_string_lossy().into_owned(),
        };
        write_meta_file(&tmp.join(QUERY_META_FILE), &newer_meta).expect("overwrite meta");

        handle.shutdown();
        assert!(
            tmp.join(QUERY_META_FILE).exists(),
            "shutdown must not remove ale-query.json owned by another pid/port"
        );
        let _ = fs::remove_dir_all(&tmp);
    }
}

mod git;
mod legacy_cleanup;
mod live_bridge;
mod protocol;
mod redact;
mod state;
mod tailers;
mod tree;
mod watch;

use std::io::{self, BufRead};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use crossbeam_channel::{bounded, tick, unbounded, TrySendError};
use serde_json::json;

use live_bridge::{LiveBridgeHandle, LiveEventHub};
use protocol::{send_response, spawn_writer, Event, Outgoing, Request, Response};
use state::file_state::NormalizedToolEvent;
use state::{PluginSettings, StateEngine};
use tailers::TailerHandle;
use watch::WatchHandle;

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Slow commands (git / diff) run on a dedicated thread so they never block the stdin
/// RPC loop that serves read_dir / get_snapshot / ping.
fn handle_heavy(req: Request) -> Response {
    match req.cmd.as_str() {
        "read_dir" => {
            let root = req.args["root"].as_str().unwrap_or("");
            let rel = req.args["rel"].as_str().unwrap_or("");
            match tree::read_dir_one_level(&PathBuf::from(root), rel) {
                Ok(nodes) => Response::ok(req.id, json!({ "nodes": nodes })),
                Err(e) => Response::err(req.id, e),
            }
        }
        "read_dirs" => {
            let root = req.args["root"].as_str().unwrap_or("");
            let dirs: Vec<String> = req.args["dirs"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
                .unwrap_or_default();
            match tree::read_dirs(&PathBuf::from(root), &dirs) {
                Ok(map) => Response::ok(req.id, json!({ "dirs": map })),
                Err(e) => Response::err(req.id, e),
            }
        }
        "git_status" => {
            let root = req.args["root"].as_str().unwrap_or("");
            match git::git_status(&PathBuf::from(root)) {
                Ok(changes) => Response::ok(req.id, json!({ "changes": changes })),
                Err(e) => Response::err(req.id, e),
            }
        }
        "revert_file" => {
            let root = req.args["workspaceRoot"].as_str().unwrap_or("");
            let rel = req.args["relPath"].as_str().unwrap_or("");
            if root.is_empty() || rel.is_empty() {
                return Response::ok(req.id, json!({ "reverted": false, "error": "Missing workspaceRoot or relPath" }));
            }
            match git::revert_file(&PathBuf::from(root), rel) {
                Ok(()) => Response::ok(req.id, json!({ "reverted": true })),
                Err(e) => Response::ok(req.id, json!({ "reverted": false, "error": e })),
            }
        }
        other => Response::err(req.id, format!("Unknown heavy command: {other}")),
    }
}

/// Git lane: serialised on one thread so a slow `git status` never blocks disk reads.
fn is_git_cmd(cmd: &str) -> bool {
    matches!(cmd, "git_status" | "revert_file")
}

/// IO/diff pool: read-only disk work that never touches StateEngine.
fn is_io_cmd(cmd: &str) -> bool {
    matches!(cmd, "read_dir" | "read_dirs")
}

fn run_lane_request(req: Request) -> Response {
    let id = req.id;
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle_heavy(req)))
        .unwrap_or_else(|_| Response::err(id, "internal error (panic)"))
}

fn dispatch_lane(
    tx: &crossbeam_channel::Sender<Request>,
    out_tx: &crossbeam_channel::Sender<Outgoing>,
    req: Request,
) {
    let id = req.id;
    match tx.try_send(req) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) => send_response(out_tx, Response::err(id, "busy")),
        Err(TrySendError::Disconnected(_)) => {
            send_response(out_tx, Response::err(id, "worker stopped"))
        }
    }
}

fn handle_request(
    req: Request,
    out_tx: &crossbeam_channel::Sender<Outgoing>,
    watcher: &mut Option<WatchHandle>,
    bridge_handle: &mut Option<LiveBridgeHandle>,
    state: &Arc<Mutex<StateEngine>>,
    tailer: &TailerHandle,
) -> Response {
    match req.cmd.as_str() {
        "ping" => Response::ok(req.id, json!({ "version": env!("CARGO_PKG_VERSION") })),
        "watch" => {
            let root = req.args["root"].as_str().unwrap_or("");
            *watcher = None;
            match watch::start_watch(&PathBuf::from(root), out_tx.clone(), Arc::clone(state)) {
                Ok(h) => {
                    *watcher = Some(h);
                    Response::ok(req.id, json!({ "watching": true }))
                }
                Err(e) => Response::err(req.id, e),
            }
        }
        "bridge_init" => {
            let dir = req.args["dataDir"].as_str().unwrap_or("");
            if dir.is_empty() {
                return Response::err(req.id, "Missing dataDir");
            }
            let target = PathBuf::from(dir);
            if let Some(ref existing) = *bridge_handle {
                let canon_existing = std::fs::canonicalize(existing.data_dir())
                    .unwrap_or_else(|_| existing.data_dir().to_path_buf());
                let canon_target =
                    std::fs::canonicalize(&target).unwrap_or_else(|_| target.clone());
                if canon_existing == canon_target {
                    return Response::ok(
                        req.id,
                        json!({ "dataDir": dir, "port": existing.port(), "reused": true }),
                    );
                }
            }
            if let Some(mut old) = bridge_handle.take() {
                old.shutdown();
            }
            let _ = legacy_cleanup::cleanup_legacy_data(&target, false);
            let hub = LiveEventHub::new();
            match LiveBridgeHandle::start(&target, hub.clone()) {
                Ok(h) => {
                    let port = h.port();
                    *bridge_handle = Some(h);
                    if let Ok(mut st) = state.lock() {
                        st.set_live_hub(Some(hub));
                    }
                    Response::ok(req.id, json!({ "dataDir": dir, "port": port }))
                }
                Err(e) => Response::err(req.id, e),
            }
        }
        "set_workspace" => {
            let workspace_root = req.args["workspaceRoot"].as_str().map(|s| s.to_string());
            let workspace_name = req.args["workspaceName"].as_str().map(|s| s.to_string());
            let project_key = req.args["projectKey"].as_str().unwrap_or("").to_string();
            let Ok(mut st) = state.lock() else {
                return Response::err(req.id, "State lock poisoned");
            };
            st.set_workspace(workspace_root, workspace_name, project_key);
            let epoch = st.epoch;
            let seq = st.seq;
            let cache_hit = st.last_workspace_cache_hit;
            drop(st);
            if cache_hit {
                tailer.hydrate();
            } else {
                tailer.hydrate_and_wait(Duration::from_millis(150));
            }
            Response::ok(
                req.id,
                json!({
                    "epoch": epoch,
                    "seq": seq,
                    "cacheHit": cache_hit,
                }),
            )
        }
        "update_settings" => {
            let val = if req.args.get("settings").is_some() {
                req.args["settings"].clone()
            } else {
                req.args
            };
            match serde_json::from_value::<PluginSettings>(val) {
                Ok(settings) => {
                    let Ok(mut st) = state.lock() else {
                        return Response::err(req.id, "State lock poisoned");
                    };
                    st.update_settings(settings);
                    let seq = st.seq;
                    Response::ok(req.id, json!({ "seq": seq }))
                }
                Err(e) => Response::err(req.id, format!("Invalid settings payload: {e}")),
            }
        }
        "get_snapshot" => {
            let Ok(mut st) = state.lock() else {
                return Response::err(req.id, "State lock poisoned");
            };
            Response::ok(req.id, st.build_snapshot())
        }
        "ingest_event" => {
            let val = if req.args.get("event").is_some() {
                req.args["event"].clone()
            } else {
                req.args
            };
            match serde_json::from_value::<NormalizedToolEvent>(val) {
                Ok(ev) => {
                    let Ok(mut st) = state.lock() else {
                        return Response::err(req.id, "State lock poisoned");
                    };
                    st.ingest_event(&ev);
                    Response::ok(req.id, json!({ "seq": st.seq }))
                }
                Err(e) => Response::err(req.id, format!("Invalid event payload: {e}")),
            }
        }
        "clear_completed_commands" => {
            let Ok(mut st) = state.lock() else {
                return Response::err(req.id, "State lock poisoned");
            };
            if st.commands.clear_completed() {
                st.dirty.commands = true;
            }
            Response::ok(req.id, json!({ "ok": true }))
        }
        other if is_git_cmd(other) || is_io_cmd(other) => handle_heavy(req),
        other => Response::err(req.id, format!("Unknown command: {other}")),
    }
}

fn run_clean_legacy_cli(args: &[String]) -> i32 {
    let mut dry_run = false;
    let mut data_dir = legacy_cleanup::default_orca_data_dir();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--dry-run" {
            dry_run = true;
            i += 1;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--data-dir=") {
            data_dir = PathBuf::from(val);
            i += 1;
            continue;
        }
        if arg == "--data-dir" {
            if i + 1 >= args.len() {
                eprintln!("{}", json!({ "ok": false, "error": "Missing value for --data-dir" }));
                return 2;
            }
            data_dir = PathBuf::from(&args[i + 1]);
            i += 2;
            continue;
        }
        eprintln!("{}", json!({ "ok": false, "error": format!("Unknown flag: {arg}") }));
        return 2;
    }

    match legacy_cleanup::cleanup_legacy_data(&data_dir, dry_run) {
        Ok(summary) => {
            println!("{}", json!({ "ok": true, "summary": summary }));
            0
        }
        Err(e) => {
            eprintln!("{}", json!({ "ok": false, "error": e }));
            2
        }
    }
}

fn main() {
    let cli_args: Vec<String> = std::env::args().collect();
    if cli_args.get(1).map(|s| s.as_str()) == Some("--clean-legacy-data") {
        std::process::exit(run_clean_legacy_cli(&cli_args[2..]));
    }

    let (out_tx, out_rx) = unbounded::<Outgoing>();
    let writer = spawn_writer(out_rx);
    let (git_tx, git_rx) = bounded::<Request>(4);
    let (io_tx, io_rx) = bounded::<Request>(32);
    let mut lane_workers = Vec::new();
    {
        let git_out = out_tx.clone();
        lane_workers.push(std::thread::spawn(move || {
            while let Ok(req) = git_rx.recv() {
                send_response(&git_out, run_lane_request(req));
            }
        }));
    }
    let io_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 4))
        .unwrap_or(3);
    for _ in 0..io_threads {
        let rx = io_rx.clone();
        let io_out = out_tx.clone();
        lane_workers.push(std::thread::spawn(move || {
            while let Ok(req) = rx.recv() {
                send_response(&io_out, run_lane_request(req));
            }
        }));
    }
    let mut watcher: Option<WatchHandle> = None;
    let mut bridge_handle: Option<LiveBridgeHandle> = None;
    let state = Arc::new(Mutex::new(StateEngine::default()));
    let mut tailer = TailerHandle::start(Arc::clone(&state));

    let (stop_tx, stop_rx) = unbounded::<()>();
    let delta_state = Arc::clone(&state);
    let delta_tx = out_tx.clone();
    let delta_thread = std::thread::spawn(move || {
        let ticker = tick(Duration::from_millis(100));
        loop {
            crossbeam_channel::select! {
                recv(stop_rx) -> _ => break,
                recv(ticker) -> _ => {
                    if let Ok(mut st) = delta_state.lock() {
                        st.tick(now_epoch_ms());
                        if let Some(delta) = st.drain_delta() {
                            if delta_tx.send(Outgoing::Event(Event {
                                event: "state_delta".to_string(),
                                data: delta,
                            })).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        }
    });

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<Request>(trimmed) {
            Ok(req) => {
                if is_git_cmd(&req.cmd) {
                    dispatch_lane(&git_tx, &out_tx, req);
                    continue;
                }
                if is_io_cmd(&req.cmd) {
                    dispatch_lane(&io_tx, &out_tx, req);
                    continue;
                }
                let resp = handle_request(req, &out_tx, &mut watcher, &mut bridge_handle, &state, &tailer);
                send_response(&out_tx, resp);
            }
            Err(e) => {
                eprintln!("[ale-core] invalid request JSON: {e}");
            }
        }
    }

    tailer.shutdown();
    drop(git_tx);
    drop(io_tx);
    for w in lane_workers {
        let _ = w.join();
    }
    let _ = stop_tx.send(());
    let _ = delta_thread.join();
    drop(watcher);
    if let Some(mut bridge) = bridge_handle.take() {
        bridge.shutdown();
    }
    drop(out_tx);
    let _ = writer.join();
    std::process::exit(0);
}

#[cfg(test)]
mod lane_tests {
    use super::*;

    #[test]
    fn dispatch_lane_returns_busy_when_bounded_queue_is_full() {
        let (tx, _rx) = bounded::<Request>(1);
        let (out_tx, out_rx) = unbounded::<Outgoing>();
        let mk = |id| Request { id, cmd: "read_dir".into(), args: json!({}) };
        dispatch_lane(&tx, &out_tx, mk(1));
        dispatch_lane(&tx, &out_tx, mk(2));
        let Outgoing::Response(resp) = out_rx.try_recv().expect("expected busy response") else {
            panic!("expected response");
        };
        assert_eq!(resp.id, 2);
        assert!(!resp.ok);
        assert_eq!(resp.error.as_deref(), Some("busy"));
    }

    #[test]
    fn run_lane_request_recovers_safely_and_handles_unknown_cmds() {
        let resp = run_lane_request(Request { id: 7, cmd: "unknown_lane_cmd".into(), args: json!({}) });
        assert_eq!(resp.id, 7);
        assert!(!resp.ok);
    }
}

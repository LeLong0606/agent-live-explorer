mod db;
mod diff;
mod git;
mod pricing;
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

use db::{
    query_cli_opts, reset_all_data, switch_data_dir, AgentInput, CliQueryOpts, CommandInput,
    DbHandle, LogInput, UsageInput,
};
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
        "file_diff" => {
            let root = req.args["root"].as_str().unwrap_or("");
            let rel = req.args["rel"].as_str().unwrap_or("");
            let new_text = req.args["newText"].as_str().map(|s| s.to_string());
            match diff::compute_file_diff(&PathBuf::from(root), rel, new_text) {
                Ok(res) => Response::ok(req.id, serde_json::to_value(res).unwrap_or_default()),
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
    matches!(cmd, "read_dir" | "read_dirs" | "file_diff")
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
    db_arc: &Arc<Mutex<Option<DbHandle>>>,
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
        "db_init" => {
            let dir = req.args["dataDir"].as_str().unwrap_or("");
            if dir.is_empty() {
                return Response::err(req.id, "Missing dataDir");
            }
            let target = PathBuf::from(dir);
            let Ok(mut db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            if let Some(ref existing) = *db_guard {
                let canon_existing = std::fs::canonicalize(existing.data_dir())
                    .unwrap_or_else(|_| existing.data_dir().to_path_buf());
                let canon_target =
                    std::fs::canonicalize(&target).unwrap_or_else(|_| target.clone());
                if canon_existing == canon_target {
                    return Response::ok(req.id, json!({ "dataDir": dir, "reused": true }));
                }
            }
            if let Some(mut old) = db_guard.take() {
                old.shutdown();
            }
            match DbHandle::open(&target) {
                Ok(h) => {
                    let hub = h.live_hub();
                    *db_guard = Some(h);
                    if let Ok(mut st) = state.lock() {
                        st.set_live_hub(Some(hub));
                    }
                    Response::ok(req.id, json!({ "dataDir": dir }))
                }
                Err(e) => Response::err(req.id, e),
            }
        }
        "switch_data_dir" => {
            let dir = req.args["dataDir"].as_str().unwrap_or("");
            let migrate = req.args["migrate"].as_bool().unwrap_or(true);
            if dir.is_empty() {
                return Response::err(req.id, "Missing dataDir");
            }
            let Ok(mut db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            match switch_data_dir(&mut db_guard, &PathBuf::from(dir), migrate) {
                Ok(()) => {
                    let hub = db_guard.as_ref().map(|h| h.live_hub());
                    if let Ok(mut st) = state.lock() {
                        st.set_live_hub(hub);
                    }
                    Response::ok(req.id, json!({ "dataDir": dir }))
                }
                Err(e) => Response::err(req.id, e),
            }
        }
        "record_usage" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            match serde_json::from_value::<UsageInput>(req.args) {
                Ok(u) => match db.record_usage(u) {
                    Ok(()) => Response::ok(req.id, json!({ "queued": true })),
                    Err(e) => Response::err(req.id, e),
                },
                Err(e) => Response::err(req.id, format!("Invalid usage payload: {e}")),
            }
        }
        "record_log" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            match serde_json::from_value::<LogInput>(req.args) {
                Ok(l) => match db.record_log(l) {
                    Ok(()) => Response::ok(req.id, json!({ "queued": true })),
                    Err(e) => Response::err(req.id, e),
                },
                Err(e) => Response::err(req.id, format!("Invalid log payload: {e}")),
            }
        }
        "query_summary" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            let today = req.args["today"].as_str();
            let summary = db.query_summary_for_day(today);
            Response::ok(req.id, serde_json::to_value(summary).unwrap_or_default())
        }
        "query_logs" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            let project = req.args["project"].as_str();
            let session = req.args["sessionId"].as_str();
            let query = req.args["query"].as_str();
            let limit = req.args["limit"].as_u64().unwrap_or(50) as usize;
            let cursor = match (req.args["cursorTs"].as_i64(), req.args["cursorId"].as_i64()) {
                (Some(ts), Some(id)) => Some((ts, id)),
                _ => None,
            };
            match db.query_logs(project, session, query, cursor, limit) {
                Ok(page) => Response::ok(req.id, serde_json::to_value(page).unwrap_or_default()),
                Err(e) => Response::err(req.id, e),
            }
        }
        "upsert_agent" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            match serde_json::from_value::<AgentInput>(req.args) {
                Ok(a) => match db.upsert_agent(a) {
                    Ok(()) => Response::ok(req.id, json!({ "queued": true })),
                    Err(e) => Response::err(req.id, e),
                },
                Err(e) => Response::err(req.id, format!("Invalid agent payload: {e}")),
            }
        }
        "upsert_command" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            match serde_json::from_value::<CommandInput>(req.args) {
                Ok(c) => match db.upsert_command(c) {
                    Ok(()) => Response::ok(req.id, json!({ "queued": true })),
                    Err(e) => Response::err(req.id, e),
                },
                Err(e) => Response::err(req.id, format!("Invalid command payload: {e}")),
            }
        }
        "query_latest_session" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            let project = req.args["project"].as_str().unwrap_or("");
            match db.query_latest_session(project) {
                Ok(session) => Response::ok(req.id, json!({ "sessionId": session })),
                Err(e) => Response::err(req.id, e),
            }
        }
        "query_agents" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            let project = req.args["project"].as_str();
            let session = req.args["sessionId"].as_str();
            let limit = req.args["limit"].as_u64().unwrap_or(50) as usize;
            match db.query_agents(project, session, limit) {
                Ok(rows) => Response::ok(req.id, json!({ "rows": rows })),
                Err(e) => Response::err(req.id, e),
            }
        }
        "query_commands" => {
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            let project = req.args["project"].as_str();
            let session = req.args["sessionId"].as_str();
            let limit = req.args["limit"].as_u64().unwrap_or(30) as usize;
            match db.query_commands(project, session, limit) {
                Ok(rows) => Response::ok(req.id, json!({ "rows": rows })),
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
            let db_guard = db_arc.lock().ok();
            let session_id = st.set_workspace(
                workspace_root,
                workspace_name,
                project_key,
                db_guard.as_deref().and_then(|o| o.as_ref()),
            );
            drop(db_guard);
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
                    "sessionId": session_id,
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
                    let sub_providers = settings.subscription_providers.clone();
                    let Ok(mut st) = state.lock() else {
                        return Response::err(req.id, "State lock poisoned");
                    };
                    st.update_settings(settings);
                    let seq = st.seq;
                    drop(st);
                    if !sub_providers.is_empty() {
                        if let Ok(db_guard) = db_arc.lock() {
                            if let Some(ref db) = *db_guard {
                                let _ = db.zero_subscription_costs(sub_providers);
                            }
                        }
                    }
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
        "clear_workspace_cache" => {
            let Ok(mut st) = state.lock() else {
                return Response::err(req.id, "State lock poisoned");
            };
            st.clear_workspace_cache();
            Response::ok(req.id, json!({ "ok": true, "epoch": st.epoch }))
        }
        "clear_project_data" => {
            let project = req.args["project"].as_str().unwrap_or("").trim();
            if project.is_empty() {
                return Response::err(req.id, "Missing project");
            }
            let Ok(db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            let Some(ref db) = *db_guard else {
                return Response::err(req.id, "DB not initialized");
            };
            if let Err(e) = db.clear_project_data(project) {
                return Response::err(req.id, e);
            }
            drop(db_guard);
            if let Ok(mut st) = state.lock() {
                st.evict_project_state(project);
            }
            Response::ok(req.id, json!({ "ok": true }))
        }
        "reset_all_data" => {
            let Ok(mut db_guard) = db_arc.lock() else {
                return Response::err(req.id, "DB lock poisoned");
            };
            match reset_all_data(&mut db_guard) {
                Ok(dir) => {
                    let hub = db_guard.as_ref().map(|h| h.live_hub());
                    drop(db_guard);
                    if let Ok(mut st) = state.lock() {
                        st.set_live_hub(hub);
                        st.clear_workspace_cache();
                    }
                    Response::ok(
                        req.id,
                        json!({ "ok": true, "dataDir": dir.to_string_lossy() }),
                    )
                }
                Err(e) => Response::err(req.id, e),
            }
        }
        other if is_git_cmd(other) || is_io_cmd(other) => handle_heavy(req),
        other => Response::err(req.id, format!("Unknown command: {other}")),
    }
}

fn default_orca_data_dir() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".orca").join("plugin-data").join("agent-live-explorer")
}

fn parse_since_ms(raw: &str) -> Result<i64, String> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    if let Some(h) = raw.strip_suffix('h') {
        let hours: i64 = h.parse().map_err(|_| format!("Invalid --since: {raw}"))?;
        return Ok(now_ms - hours * 3_600_000);
    }
    if let Some(d) = raw.strip_suffix('d') {
        let days: i64 = d.parse().map_err(|_| format!("Invalid --since: {raw}"))?;
        return Ok(now_ms - days * 86_400_000);
    }
    raw.parse::<i64>().map_err(|_| format!("Invalid --since: {raw}"))
}

fn run_cli_query(args: &[String]) -> i32 {
    let mut kind = "summary".to_string();
    let mut project: Option<String> = None;
    let mut session: Option<String> = None;
    let mut limit_opt: Option<usize> = None;
    let mut since_ms: Option<i64> = None;
    let mut mode: Option<String> = None;
    let mut kinds: Option<Vec<String>> = None;
    let mut provider: Option<String> = None;
    let mut cursor_ts: Option<i64> = None;
    let mut cursor_id: Option<i64> = None;
    let mut file: Option<String> = None;
    let mut q: Option<String> = None;
    let mut data_dir = default_orca_data_dir();

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let (flag, val_opt) = if let Some((f, v)) = arg.split_once('=') {
            (f, Some(v.to_string()))
        } else {
            (arg.as_str(), None)
        };

        let next_val = |idx: &mut usize, inline: Option<String>| -> Result<String, String> {
            if let Some(v) = inline {
                return Ok(v);
            }
            if *idx + 1 < args.len() {
                *idx += 1;
                return Ok(args[*idx].clone());
            }
            Err(format!("Missing value for {flag}"))
        };

        let res: Result<(), String> = match flag {
            "--kind" => next_val(&mut i, val_opt).map(|v| kind = v),
            "--project" => next_val(&mut i, val_opt).map(|v| project = Some(v)),
            "--session" => next_val(&mut i, val_opt).map(|v| session = Some(v)),
            "--mode" => next_val(&mut i, val_opt).map(|v| mode = Some(v)),
            "--provider" => next_val(&mut i, val_opt).map(|v| provider = Some(v)),
            "--kinds" => next_val(&mut i, val_opt).map(|v| {
                kinds = Some(
                    v.split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect(),
                );
            }),
            "--limit" => next_val(&mut i, val_opt).and_then(|v| {
                let parsed: usize = v.parse().map_err(|_| format!("Invalid --limit: {v}"))?;
                limit_opt = Some(parsed);
                Ok(())
            }),
            "--cursor-ts" => next_val(&mut i, val_opt).and_then(|v| {
                cursor_ts = Some(v.parse().map_err(|_| format!("Invalid --cursor-ts: {v}"))?);
                Ok(())
            }),
            "--cursor-id" => next_val(&mut i, val_opt).and_then(|v| {
                cursor_id = Some(v.parse().map_err(|_| format!("Invalid --cursor-id: {v}"))?);
                Ok(())
            }),
            "--since" => next_val(&mut i, val_opt).and_then(|v| {
                since_ms = Some(parse_since_ms(&v)?);
                Ok(())
            }),
            "--file" => next_val(&mut i, val_opt).map(|v| file = Some(v)),
            "--q" => next_val(&mut i, val_opt).map(|v| q = Some(v)),
            "--data-dir" => next_val(&mut i, val_opt).map(|v| data_dir = PathBuf::from(v)),
            other => Err(format!("Unknown flag: {other}")),
        };
        if let Err(e) = res {
            eprintln!("{}", json!({ "ok": false, "error": e }));
            return 2;
        }
        i += 1;
    }

    let limit = limit_opt.unwrap_or(if kind == "skill" { 500 } else { 20 });
    let cursor = match (cursor_ts, cursor_id) {
        (Some(ts), Some(id)) => Some((ts, id)),
        (Some(ts), None) => Some((ts, 0)),
        _ => None,
    };

    match query_cli_opts(
        &data_dir,
        &kind,
        CliQueryOpts {
            project: project.as_deref(),
            session: session.as_deref(),
            since_ms,
            limit,
            mode: mode.as_deref(),
            kinds: kinds.as_deref(),
            provider: provider.as_deref(),
            cursor,
            file: file.as_deref(),
            q: q.as_deref(),
        },
    ) {
        Ok(val) => {
            println!("{val}");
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
    if cli_args.get(1).map(|s| s.as_str()) == Some("query") {
        let code = run_cli_query(&cli_args[2..]);
        std::process::exit(code);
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
    let db_handle: Arc<Mutex<Option<DbHandle>>> = Arc::new(Mutex::new(None));
    let state = Arc::new(Mutex::new(StateEngine::default()));
    let mut tailer = TailerHandle::start(Arc::clone(&state), Arc::clone(&db_handle));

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
                let resp = handle_request(req, &out_tx, &mut watcher, &db_handle, &state, &tailer);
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
    if let Ok(mut guard) = db_handle.lock() {
        if let Some(mut db) = guard.take() {
            db.shutdown();
        }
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

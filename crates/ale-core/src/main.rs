mod diff;
mod git;
mod protocol;
mod tree;
mod watch;

use std::io::{self, BufRead};
use std::path::PathBuf;
use crossbeam_channel::unbounded;
use serde_json::json;

use protocol::{send_response, spawn_writer, Outgoing, Request, Response};
use watch::WatchHandle;

fn handle_request(
    req: Request,
    out_tx: &crossbeam_channel::Sender<Outgoing>,
    watcher: &mut Option<WatchHandle>,
) -> Response {
    match req.cmd.as_str() {
        "ping" => Response::ok(req.id, json!({ "version": env!("CARGO_PKG_VERSION") })),
        "read_dir" => {
            let root = req.args["root"].as_str().unwrap_or("");
            let rel = req.args["rel"].as_str().unwrap_or("");
            match tree::read_dir_one_level(&PathBuf::from(root), rel) {
                Ok(nodes) => Response::ok(req.id, json!({ "nodes": nodes })),
                Err(e) => Response::err(req.id, e),
            }
        }
        "watch" => {
            let root = req.args["root"].as_str().unwrap_or("");
            *watcher = None;
            match watch::start_watch(&PathBuf::from(root), out_tx.clone()) {
                Ok(h) => {
                    *watcher = Some(h);
                    Response::ok(req.id, json!({ "watching": true }))
                }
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
        other => Response::err(req.id, format!("Unknown command: {other}")),
    }
}

fn main() {
    let (out_tx, out_rx) = unbounded::<Outgoing>();
    let _writer = spawn_writer(out_rx);
    let mut watcher: Option<WatchHandle> = None;

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<Request>(trimmed) {
            Ok(req) => {
                let resp = handle_request(req, &out_tx, &mut watcher);
                send_response(&out_tx, resp);
            }
            Err(e) => {
                eprintln!("[ale-core] invalid request JSON: {e}");
            }
        }
    }

    drop(watcher);
    drop(out_tx);
    std::process::exit(0);
}

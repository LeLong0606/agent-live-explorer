use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use crossbeam_channel::{bounded, Sender, TrySendError};
use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use notify::RecommendedWatcher;
use serde_json::json;

use crate::protocol::{Event, Outgoing};
use crate::state::file_state::NormalizedToolEvent;
use crate::state::path_utils::is_ignored_user_path;
use crate::state::StateEngine;
use crate::tree::{
    build_workspace_gitignores, is_ignored_rel_path, is_noisy_runtime_file, is_path_gitignored,
};

pub struct WatchHandle {
    _debouncer: Debouncer<RecommendedWatcher>,
}

pub fn start_watch(
    root: &Path,
    out_tx: Sender<Outgoing>,
    state: Arc<Mutex<StateEngine>>,
) -> Result<WatchHandle, String> {
    let root_buf: PathBuf = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let (ev_tx, ev_rx) = bounded::<Event>(1024);

    // Forward bounded watcher events to stdout writer, collapsing bursts into a single rescan
    let writer_tx = out_tx;
    std::thread::spawn(move || {
        while let Ok(ev) = ev_rx.recv() {
            if writer_tx.send(Outgoing::Event(ev)).is_err() {
                break;
            }
        }
    });

    let root_for_cb = root_buf.clone();
    let mut gi_matchers = build_workspace_gitignores(&root_buf);
    let mut pending_rescan = false;
    let mut debouncer = new_debouncer(
        Duration::from_millis(50),
        move |res: DebounceEventResult| {
            let events = match res {
                Ok(evs) => evs,
                Err(_) => return,
            };
            if pending_rescan
                && ev_tx
                    .try_send(Event { event: "rescan".to_string(), data: json!({}) })
                    .is_ok()
            {
                pending_rescan = false;
            }
            let user_ignored_paths: Vec<String> = state
                .lock()
                .map(|st| st.settings.ignored_paths.clone())
                .unwrap_or_default();
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            let mut batch_tool_events: Vec<NormalizedToolEvent> = Vec::new();
            let mut batch_fs_msgs: Vec<Event> = Vec::new();
            let mut saw_dir_change = false;

            for ev in events {
                let Ok(rel) = ev.path.strip_prefix(&root_for_cb) else {
                    continue;
                };
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if rel_str.is_empty() {
                    continue;
                }
                if rel_str == ".gitignore" || rel_str.ends_with("/.gitignore") {
                    gi_matchers = build_workspace_gitignores(&root_for_cb);
                }
                if is_ignored_rel_path(&rel_str) || is_noisy_runtime_file(&rel_str) {
                    continue;
                }
                if !user_ignored_paths.is_empty()
                    && is_ignored_user_path(&rel_str, &user_ignored_paths)
                {
                    continue;
                }
                let is_dir = ev.path.is_dir();
                if !gi_matchers.is_empty() && is_path_gitignored(&gi_matchers, &ev.path, is_dir) {
                    continue;
                }
                if is_dir {
                    saw_dir_change = true;
                    continue;
                }
                let kind = if ev.path.exists() { "change" } else { "unlink" };
                let action = if kind == "unlink" { "deleting" } else { "writing" };
                batch_tool_events.push(NormalizedToolEvent {
                    kind: "fs_change".to_string(),
                    tool_name: "ale_core_watch".to_string(),
                    file_path: ev.path.to_string_lossy().into_owned(),
                    rel_path: rel_str.clone(),
                    action: action.to_string(),
                    timestamp: ts,
                    source: "fs-watch".to_string(),
                    agent_id: None,
                    agent_role: None,
                    agent_model: None,
                    agent_color: None,
                    provider: None,
                    root_conv_id: None,
                });
                batch_fs_msgs.push(Event {
                    event: "fs".to_string(),
                    data: json!({ "kind": kind, "relPath": rel_str }),
                });
            }

            if !batch_tool_events.is_empty() {
                if let Ok(mut st) = state.lock() {
                    for tev in &batch_tool_events {
                        st.ingest_event(tev);
                    }
                }
            }
            if saw_dir_change {
                let _ = ev_tx.try_send(Event { event: "rescan".to_string(), data: json!({}) });
            }
            for msg in batch_fs_msgs {
                if let Err(TrySendError::Full(_)) = ev_tx.try_send(msg) {
                    pending_rescan = true;
                    break;
                }
            }
        },
    )
    .map_err(|e| e.to_string())?;

    debouncer
        .watcher()
        .watch(&root_buf, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    Ok(WatchHandle { _debouncer: debouncer })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn watcher_emits_fs_event_for_non_ignored_file() {
        let dir = std::env::temp_dir().join(format!("ale-core-watch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();

        let (tx, rx) = bounded(64);
        let state = Arc::new(Mutex::new(StateEngine::default()));
        let _handle = start_watch(&dir, tx, Arc::clone(&state)).unwrap();
        std::thread::sleep(Duration::from_millis(150));
        fs::write(dir.join("src/hello.ts"), "export const a = 1;").unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut got_hello = false;
        while std::time::Instant::now() < deadline {
            if let Ok(Outgoing::Event(ev)) = rx.recv_timeout(Duration::from_millis(100)) {
                if ev.event == "fs" && ev.data["relPath"] == "src/hello.ts" {
                    got_hello = true;
                    break;
                }
            }
        }
        assert!(got_hello, "expected fs event for src/hello.ts");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn watcher_ignores_docker_data_runtime_files_gitignore_and_user_ignored_paths() {
        let dir = std::env::temp_dir().join(format!("ale-core-watch-ign-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/.docker-data/pg")).unwrap();
        fs::create_dir_all(dir.join("ignored_dir")).unwrap();
        fs::create_dir_all(dir.join("custom/noisy")).unwrap();
        fs::write(dir.join(".gitignore"), "ignored_dir/\n").unwrap();

        let (tx, rx) = bounded(64);
        let state = Arc::new(Mutex::new(StateEngine::default()));
        {
            let mut st = state.lock().unwrap();
            st.settings.ignored_paths = vec!["custom/noisy/**".into()];
        }
        let _handle = start_watch(&dir, tx, Arc::clone(&state)).unwrap();
        std::thread::sleep(Duration::from_millis(150));

        // Write noisy/ignored files first, then one normal source file
        fs::write(dir.join("src/.docker-data/pg/base.dat"), "wal-bytes").unwrap();
        fs::write(dir.join("src/app.db-wal"), "sqlite-wal").unwrap();
        fs::write(dir.join("ignored_dir/cache.txt"), "gitignored").unwrap();
        fs::write(dir.join("custom/noisy/out.txt"), "user-ignored").unwrap();
        fs::write(dir.join("src/real.ts"), "export const ok = true;").unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut fs_paths = Vec::new();
        let mut got_real = false;
        while std::time::Instant::now() < deadline {
            if let Ok(Outgoing::Event(ev)) = rx.recv_timeout(Duration::from_millis(150)) {
                if ev.event == "fs" {
                    if let Some(rp) = ev.data["relPath"].as_str() {
                        fs_paths.push(rp.to_string());
                        if rp == "src/real.ts" {
                            got_real = true;
                        }
                    }
                }
            } else if got_real {
                break;
            }
        }
        assert!(got_real, "expected fs event for src/real.ts, got: {fs_paths:?}");
        assert!(
            fs_paths.iter().all(|p| p == "src/real.ts"),
            "unexpected fs events for ignored paths: {fs_paths:?}"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}

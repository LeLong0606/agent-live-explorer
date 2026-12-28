use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

#[test]
fn ping_and_eof_exit() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ale-core");

    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, r#"{{"id":1,"cmd":"ping","args":{{}}}}"#).unwrap();
        stdin.flush().unwrap();
    }

    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(v["id"], 1);
    assert_eq!(v["ok"], true);
    assert!(v["data"]["version"].as_str().is_some());

    drop(child.stdin.take());
    let status = child.wait().unwrap();
    assert!(status.success());
}

#[test]
fn removed_db_commands_return_unknown_error() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ale-core");

    let cmds = [
        r#"{"id":1,"cmd":"db_init","args":{"dataDir":"."}}"#,
        r#"{"id":2,"cmd":"query_logs","args":{}}"#,
        r#"{"id":3,"cmd":"query_summary","args":{}}"#,
        r#"{"id":4,"cmd":"switch_data_dir","args":{"dataDir":"."}}"#,
        r#"{"id":5,"cmd":"clear_project_data","args":{"project":"p"}}"#,
        r#"{"id":6,"cmd":"reset_all_data","args":{}}"#,
    ];
    {
        let stdin = child.stdin.as_mut().unwrap();
        for c in cmds {
            writeln!(stdin, "{c}").unwrap();
        }
        stdin.flush().unwrap();
    }

    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut seen = 0usize;
    for _ in 0..16 {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap() == 0 {
            break;
        }
        let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        if let Some(id) = v.get("id").and_then(|x| x.as_u64()) {
            assert_eq!(v["ok"], false, "expected cmd id {id} to fail: {v}");
            assert!(
                v["error"].as_str().unwrap_or("").contains("Unknown command"),
                "unexpected error for id {id}: {v}"
            );
            seen += 1;
            if seen == cmds.len() {
                break;
            }
        }
    }
    assert_eq!(seen, cmds.len());
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}

#[test]
fn set_workspace_ingest_event_and_get_snapshot_roundtrip() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let fake_home = std::env::temp_dir().join(format!("ale-proto-home-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&fake_home);
    std::fs::create_dir_all(&fake_home).unwrap();
    let mut child = Command::new(bin)
        .env("HOME", &fake_home)
        .env("USERPROFILE", &fake_home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ale-core");

    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            r#"{{"id":1,"cmd":"set_workspace","args":{{"workspaceRoot":"C:/repo","workspaceName":"repo","projectKey":"C:/repo"}}}}"#
        )
        .unwrap();
        writeln!(
            stdin,
            r#"{{"id":2,"cmd":"ingest_event","args":{{"kind":"tool_start","toolName":"read_file","filePath":"C:/repo/src/lib.rs","relPath":"src/lib.rs","action":"reading","timestamp":1700000000000,"source":"transcript","agentId":"ag-1","provider":"codex"}}}}"#
        )
        .unwrap();
        writeln!(stdin, r#"{{"id":3,"cmd":"get_snapshot","args":{{}}}}"#).unwrap();
        stdin.flush().unwrap();
    }

    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut saw_snap = false;
    for _ in 0..8 {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap() == 0 {
            break;
        }
        let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        if v.get("id").and_then(|x| x.as_u64()) == Some(3) {
            assert_eq!(v["ok"], true);
            assert_eq!(v["data"]["epoch"], 1);
            assert!(v["data"]["statuses"]["src/lib.rs"].is_object());
            assert_eq!(v["data"]["agents"].as_array().unwrap().len(), 1);
            saw_snap = true;
            break;
        }
    }
    assert!(saw_snap);

    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
    let _ = std::fs::remove_dir_all(&fake_home);
}

#[test]
fn bridge_init_starts_sse_bridge_reuses_handle_and_streams_events() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let dir = std::env::temp_dir().join(format!("ale-proto-bridge-init-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let dir_json = serde_json::to_string(&dir.to_string_lossy().as_ref()).unwrap();

    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ale-core");

    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, r#"{{"id":1,"cmd":"bridge_init","args":{{"dataDir":{dir_json}}}}}"#).unwrap();
        writeln!(stdin, r#"{{"id":2,"cmd":"bridge_init","args":{{"dataDir":{dir_json}}}}}"#).unwrap();
        writeln!(
            stdin,
            r#"{{"id":3,"cmd":"set_workspace","args":{{"workspaceRoot":"C:/repo","workspaceName":"repo","projectKey":"projA"}}}}"#
        )
        .unwrap();
        stdin.flush().unwrap();
    }

    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut saw_init = false;
    let mut saw_reused = false;
    let mut saw_ws = false;
    for _ in 0..16 {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap() == 0 {
            break;
        }
        let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        match v.get("id").and_then(|x| x.as_u64()) {
            Some(1) => {
                assert_eq!(v["ok"], true);
                saw_init = true;
            }
            Some(2) => {
                assert_eq!(v["ok"], true);
                assert_eq!(v["data"]["reused"], true);
                saw_reused = true;
            }
            Some(3) => {
                assert_eq!(v["ok"], true);
                saw_ws = true;
                break;
            }
            _ => {}
        }
    }
    assert!(saw_init && saw_reused && saw_ws);

    let meta_bytes = std::fs::read(dir.join("ale-query.json")).expect("read ale-query.json");
    let meta: serde_json::Value = serde_json::from_slice(&meta_bytes).expect("parse meta");
    let port = meta["port"].as_u64().expect("port") as u16;
    let token = meta["token"].as_str().expect("token");

    let addr: std::net::SocketAddr = ([127, 0, 0, 1], port).into();
    let mut sse = std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(2))
        .expect("connect SSE");
    sse.set_read_timeout(Some(std::time::Duration::from_secs(3))).ok();
    write!(
        sse,
        "GET /v1/live-events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\n\r\n"
    )
    .unwrap();
    sse.flush().unwrap();

    let mut sse_reader = BufReader::new(sse);
    let mut status = String::new();
    sse_reader.read_line(&mut status).unwrap();
    assert!(status.starts_with("HTTP/1.1 200 OK"), "got: {status}");
    loop {
        let mut hdr = String::new();
        sse_reader.read_line(&mut hdr).unwrap();
        if hdr.trim().is_empty() {
            break;
        }
    }

    std::thread::sleep(std::time::Duration::from_millis(40));
    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            r#"{{"id":4,"cmd":"ingest_event","args":{{"kind":"tool_start","toolName":"read_file","filePath":"C:/repo/src/lib.rs","relPath":"src/lib.rs","action":"reading","timestamp":1700000000001,"source":"transcript","agentId":"ag-1","provider":"codex"}}}}"#
        )
        .unwrap();
        stdin.flush().unwrap();
    }

    let mut data_line = String::new();
    sse_reader.read_line(&mut data_line).unwrap();
    assert!(data_line.starts_with("data: "), "got SSE line: {data_line}");
    let ev: serde_json::Value =
        serde_json::from_str(data_line.trim_start_matches("data: ").trim()).unwrap();
    assert_eq!(ev["relPath"], "src/lib.rs");
    assert_eq!(ev["action"], "read");

    drop(sse_reader);
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cli_clean_legacy_data_and_bridge_init_cleanup_preserve_live_bridge() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let dir = std::env::temp_dir().join(format!("ale-proto-clean-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("ale.graph")).unwrap();
    std::fs::write(dir.join("ale.graph").join("graph.redb"), b"legacy").unwrap();
    std::fs::write(dir.join("ale.db"), b"legacy-db").unwrap();
    std::fs::write(dir.join("access-key.json"), b"{}").unwrap();
    std::fs::write(dir.join("last-update.log"), b"log").unwrap();
    std::fs::write(dir.join("keep.txt"), b"preserve-me").unwrap();

    // 1. CLI --clean-legacy-data --dry-run preserves legacy artifacts on disk
    let dry = Command::new(bin)
        .args(["--clean-legacy-data", "--dry-run", "--data-dir"])
        .arg(&dir)
        .output()
        .expect("run --clean-legacy-data --dry-run");
    assert!(dry.status.success());
    let dry_json: serde_json::Value = serde_json::from_slice(&dry.stdout).unwrap();
    assert_eq!(dry_json["ok"], true);
    assert_eq!(dry_json["summary"]["dryRun"], true);
    assert!(dir.join("ale.graph").exists());

    // 2. Startup bridge_init cleans legacy data non-fatally and serves SSE live bridge
    let dir_json = serde_json::to_string(&dir.to_string_lossy().as_ref()).unwrap();
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ale-core");
    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, r#"{{"id":1,"cmd":"bridge_init","args":{{"dataDir":{dir_json}}}}}"#).unwrap();
        stdin.flush().unwrap();
    }
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(v["ok"], true);
    assert!(!dir.join("ale.graph").exists());
    assert!(!dir.join("ale.db").exists());
    assert!(!dir.join("access-key.json").exists());
    assert!(!dir.join("last-update.log").exists());
    assert!(dir.join("ale-query.json").exists());
    assert!(dir.join("keep.txt").exists());

    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
    let _ = std::fs::remove_dir_all(&dir);
}

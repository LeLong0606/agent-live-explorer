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
fn cli_query_on_missing_db_returns_empty_json() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let dir = std::env::temp_dir().join(format!("ale-core-cli-test-{}", std::process::id()));
    let out = Command::new(bin)
        .args(["query", "--kind", "commands", "--data-dir"])
        .arg(&dir)
        .output()
        .expect("run ale-core query");
    assert!(out.status.success());
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["ok"], true);
    assert_eq!(v["rows"], serde_json::json!([]));
}

#[test]
fn set_workspace_ingest_event_and_get_snapshot_roundtrip() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let mut child = Command::new(bin)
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
}

#[test]
fn repeated_db_init_reuses_handle_and_switches_workspaces_cleanly() {
    let bin = env!("CARGO_BIN_EXE_ale-core");
    let dir = std::env::temp_dir().join(format!("ale-proto-db-init-{}", std::process::id()));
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
        writeln!(stdin, r#"{{"id":1,"cmd":"db_init","args":{{"dataDir":{dir_json}}}}}"#).unwrap();
        writeln!(
            stdin,
            r#"{{"id":2,"cmd":"set_workspace","args":{{"workspaceRoot":"C:/repoA","workspaceName":"repoA","projectKey":"projA"}}}}"#
        )
        .unwrap();
        writeln!(stdin, r#"{{"id":3,"cmd":"db_init","args":{{"dataDir":{dir_json}}}}}"#).unwrap();
        writeln!(
            stdin,
            r#"{{"id":4,"cmd":"set_workspace","args":{{"workspaceRoot":"C:/repoB","workspaceName":"repoB","projectKey":"projB"}}}}"#
        )
        .unwrap();
        writeln!(stdin, r#"{{"id":5,"cmd":"query_logs","args":{{"project":"projB","limit":10}}}}"#)
            .unwrap();
        stdin.flush().unwrap();
    }

    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut saw_reused = false;
    let mut saw_logs = false;
    for _ in 0..16 {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap() == 0 {
            break;
        }
        let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        match v.get("id").and_then(|x| x.as_u64()) {
            Some(3) => {
                assert_eq!(v["ok"], true);
                assert_eq!(v["data"]["reused"], true);
                saw_reused = true;
            }
            Some(5) => {
                assert_eq!(v["ok"], true);
                assert_eq!(v["data"]["rows"], serde_json::json!([]));
                saw_logs = true;
                break;
            }
            _ => {}
        }
    }
    assert!(saw_reused);
    assert!(saw_logs);

    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
    let _ = std::fs::remove_dir_all(&dir);
}

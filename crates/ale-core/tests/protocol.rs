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

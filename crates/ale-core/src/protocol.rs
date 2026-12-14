use std::io::{self, BufWriter, Write};
use crossbeam_channel::{Receiver, Sender};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Deserialize)]
pub struct Request {
    pub id: u64,
    pub cmd: String,
    #[serde(default)]
    pub args: Value,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Event {
    pub event: String,
    pub data: Value,
}

#[derive(Debug)]
pub enum Outgoing {
    Response(Response),
    Event(Event),
}

impl Response {
    pub fn ok(id: u64, data: Value) -> Self {
        Self { id, ok: true, data: Some(data), error: None }
    }

    pub fn err(id: u64, msg: impl Into<String>) -> Self {
        Self { id, ok: false, data: None, error: Some(msg.into()) }
    }
}

pub fn spawn_writer(rx: Receiver<Outgoing>) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        while let Ok(msg) = rx.recv() {
            let line = match msg {
                Outgoing::Response(r) => serde_json::to_string(&r),
                Outgoing::Event(e) => serde_json::to_string(&e),
            };
            if let Ok(json) = line {
                if writeln!(out, "{json}").is_err() || out.flush().is_err() {
                    break;
                }
            }
        }
    })
}

pub fn send_response(tx: &Sender<Outgoing>, resp: Response) {
    let _ = tx.send(Outgoing::Response(resp));
}

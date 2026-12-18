pub mod endpoint;
pub mod queries;
pub mod schema;
pub mod writer;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crossbeam_channel::{bounded, Sender};
use redb::Database;
use serde_json::json;
use tantivy::ReloadPolicy;

use endpoint::{try_query_loopback, EndpointHandle, LiveEventHub, LoopbackQueryReq};
use queries::{
    query_agents_on_db, query_cli_on_handles, query_commands_on_db, query_latest_session_on_db,
    query_logs_on_db,
};
use schema::{
    ensure_tables, graph_dir, open_or_create_search_index, open_search_index_readonly, redb_path,
    search_dir,
};
use writer::{load_cache_from_db_for_day, spawn_writer, sweep_old_data, RollupCache, WriteCmd, DB_QUEUE_CAP};

pub use schema::{
    ActivityLogRow, ActivityLogsPage, AgentInput, AgentRow, CliQueryOpts, CommandInput,
    CommandRow, LogInput, UsageInput, UsageSummary,
};
#[cfg(test)]
pub use schema::today_utc_strings;

pub(crate) fn day_from_ms(ts_ms: i64) -> String {
    let secs = ts_ms.div_euclid(1000);
    let z = secs.div_euclid(86_400) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}")
}

pub struct DbHandle {
    data_dir: PathBuf,
    db: Arc<Database>,
    tx: Sender<WriteCmd>,
    cache: Arc<Mutex<RollupCache>>,
    worker: Option<std::thread::JoinHandle<()>>,
    endpoint: Option<EndpointHandle>,
    live_hub: LiveEventHub,
    dropped_writes: AtomicU64,
}

impl DbHandle {
    pub fn open(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|e| format!("create_dir_all failed: {e}"))?;
        let probe = data_dir.join(".ale-write-probe");
        fs::write(&probe, b"ok").map_err(|e| format!("Directory not writable: {e}"))?;
        let _ = fs::remove_file(&probe);

        let gdir = graph_dir(data_dir);
        fs::create_dir_all(&gdir).map_err(|e| format!("create ale.graph failed: {e}"))?;

        let rpath = redb_path(data_dir);
        let db = Arc::new(
            Database::create(&rpath).map_err(|e| format!("redb open failed: {e}"))?,
        );
        ensure_tables(&db)?;

        let (search_index, search_fields) = open_or_create_search_index(&search_dir(data_dir))?;
        let mut search_writer = search_index
            .writer_with_num_threads(1, 15_000_000)
            .map_err(|e| format!("tantivy writer failed: {e}"))?;
        sweep_old_data(&db, &mut search_writer, &search_fields);
        let search_reader = search_index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()
            .map_err(|e| format!("tantivy reader failed: {e}"))?;

        let initial_cache = load_cache_from_db_for_day(&db, None);
        let cache = Arc::new(Mutex::new(initial_cache));
        let (tx, rx) = bounded::<WriteCmd>(DB_QUEUE_CAP);

        let search_idx_arc = Arc::new(search_index);
        let search_reader_arc = Arc::new(search_reader);

        let live_hub = LiveEventHub::new();
        let endpoint = EndpointHandle::start(
            data_dir,
            Arc::clone(&db),
            Arc::clone(&search_idx_arc),
            Arc::clone(&search_reader_arc),
            search_fields,
            tx.clone(),
            live_hub.clone(),
        )
        .map_err(|e| {
            eprintln!("[ale-core] loopback endpoint disabled: {e}");
            e
        })
        .ok();

        let worker = spawn_writer(
            Arc::clone(&db),
            search_writer,
            (*search_reader_arc).clone(),
            search_fields,
            rx,
            Arc::clone(&cache),
        );

        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            db,
            tx,
            cache,
            worker: Some(worker),
            endpoint,
            live_hub,
            dropped_writes: AtomicU64::new(0),
        })
    }

    pub fn live_hub(&self) -> LiveEventHub {
        self.live_hub.clone()
    }

    fn send_cmd(&self, cmd: WriteCmd) -> Result<(), String> {
        self.tx.try_send(cmd).map_err(|e| {
            let n = self.dropped_writes.fetch_add(1, Ordering::Relaxed) + 1;
            if n == 1 || n % 100 == 0 {
                eprintln!("[ale-core] DB write queue full ({n} drops so far): {e}");
            }
            format!("DB queue full: {e}")
        })
    }

    pub fn record_usage(&self, input: UsageInput) -> Result<(), String> {
        self.send_cmd(WriteCmd::Usage(input))
    }

    pub fn record_log(&self, input: LogInput) -> Result<(), String> {
        self.send_cmd(WriteCmd::Log(input))
    }

    pub fn upsert_agent(&self, input: AgentInput) -> Result<(), String> {
        self.send_cmd(WriteCmd::Agent(input))
    }

    pub fn upsert_command(&self, input: CommandInput) -> Result<(), String> {
        self.send_cmd(WriteCmd::Command(input))
    }

    pub fn zero_subscription_costs(
        &self,
        providers: std::collections::HashSet<String>,
    ) -> Result<(), String> {
        self.send_cmd(WriteCmd::ZeroSubscriptionCosts(providers))
    }

    pub fn clear_project_data(&self, project: &str) -> Result<(), String> {
        if project.is_empty() {
            return Err("Missing project".to_string());
        }
        let (ack_tx, ack_rx) = bounded(1);
        self.tx
            .send(WriteCmd::ClearProject(project.to_string(), ack_tx))
            .map_err(|e| format!("DB writer disconnected: {e}"))?;
        ack_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|e| format!("DB clear project timed out: {e}"))?
    }

    pub fn flush(&self) {
        let (ack_tx, ack_rx) = bounded(1);
        if self.tx.send(WriteCmd::Flush(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_secs(5));
        }
    }

    #[allow(dead_code)]
    pub fn query_summary(&self) -> UsageSummary {
        self.query_summary_for_day(None)
    }

    pub fn query_summary_for_day(&self, today_day: Option<&str>) -> UsageSummary {
        self.flush();
        let target_day = today_day.filter(|d| d.len() == 10 && d.is_ascii());
        if let Some(td) = target_day {
            let needs_reload = {
                let c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
                c.today_day != td
            };
            if needs_reload {
                let fresh = load_cache_from_db_for_day(&self.db, Some(td));
                let mut c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
                *c = fresh;
            }
        }
        let c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        UsageSummary {
            data_dir: self.data_dir.to_string_lossy().into_owned(),
            today_day: c.today_day.clone(),
            month_prefix: c.month_prefix.clone(),
            today: c.today.clone(),
            month: c.month.clone(),
            by_project: c.by_project.clone(),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn query_workspace_restore(
        &self,
        project: &str,
    ) -> Option<(String, Vec<AgentRow>, Vec<CommandRow>, Vec<ActivityLogRow>)> {
        if project.is_empty() {
            return None;
        }
        self.flush();
        let sid = query_latest_session_on_db(&self.db, project).ok().flatten()?;
        let agents = query_agents_on_db(&self.db, Some(project), Some(&sid), 50).unwrap_or_default();
        let cmds =
            query_commands_on_db(&self.db, Some(project), Some(&sid), None, false, 30)
                .unwrap_or_default();
        let logs = query_logs_on_db(
            &self.db,
            Some(project),
            Some(&sid),
            None,
            None,
            None,
            50,
            None,
            None,
            false,
        )
        .map(|p| p.rows)
        .unwrap_or_default();
        Some((sid, agents, cmds, logs))
    }

    pub fn query_logs(
        &self,
        project: Option<&str>,
        session: Option<&str>,
        query: Option<&str>,
        cursor: Option<(i64, i64)>,
        limit: usize,
    ) -> Result<ActivityLogsPage, String> {
        self.flush();
        query_logs_on_db(&self.db, project, session, query, None, cursor, limit, None, None, false)
    }

    pub fn query_latest_session(&self, project: &str) -> Result<Option<String>, String> {
        self.flush();
        query_latest_session_on_db(&self.db, project)
    }

    pub fn query_agents(
        &self,
        project: Option<&str>,
        session: Option<&str>,
        limit: usize,
    ) -> Result<Vec<AgentRow>, String> {
        self.flush();
        query_agents_on_db(&self.db, project, session, limit)
    }

    pub fn query_commands(
        &self,
        project: Option<&str>,
        session: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CommandRow>, String> {
        self.flush();
        query_commands_on_db(&self.db, project, session, None, false, limit)
    }

    pub fn shutdown(&mut self) {
        if let Some(mut ep) = self.endpoint.take() {
            ep.shutdown();
        }
        let (ack_tx, ack_rx) = bounded(1);
        if self.tx.send(WriteCmd::Shutdown(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_secs(5));
        }
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}

impl Drop for DbHandle {
    fn drop(&mut self) {
        if self.endpoint.is_some() || self.worker.is_some() {
            self.shutdown();
        }
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let sp = entry.path();
        let dp = dst.join(entry.file_name());
        if sp.is_dir() {
            copy_dir_recursive(&sp, &dp)?;
        } else {
            fs::copy(&sp, &dp)?;
        }
    }
    Ok(())
}

pub fn switch_data_dir(
    current: &mut Option<DbHandle>,
    new_dir: &Path,
    migrate: bool,
) -> Result<(), String> {
    fs::create_dir_all(new_dir).map_err(|e| format!("Cannot create target directory: {e}"))?;
    let probe = new_dir.join(".ale-write-probe");
    fs::write(&probe, b"ok").map_err(|e| format!("Target directory not writable: {e}"))?;
    let _ = fs::remove_file(&probe);

    let old_dir = current.as_ref().map(|h| h.data_dir.clone());
    if let Some(mut handle) = current.take() {
        handle.shutdown();
    }

    if migrate {
        if let Some(ref src_dir) = old_dir {
            let src_graph = graph_dir(src_dir);
            let dst_graph = graph_dir(new_dir);
            let canon_src = fs::canonicalize(&src_dir).unwrap_or_else(|_| src_dir.clone());
            let canon_dst = fs::canonicalize(new_dir).unwrap_or_else(|_| new_dir.to_path_buf());
            if src_graph.exists() && canon_src != canon_dst {
                if canon_dst.starts_with(&canon_src) {
                    *current = DbHandle::open(src_dir).ok();
                    return Err("Target dataDir cannot be inside source dataDir".to_string());
                }
                if dst_graph.exists() {
                    let _ = fs::remove_dir_all(&dst_graph);
                }
                if let Err(e) = copy_dir_recursive(&src_graph, &dst_graph) {
                    *current = DbHandle::open(src_dir).ok();
                    return Err(format!("Failed to migrate DB (rolled back): {e}"));
                }
            }
        }
    }

    match DbHandle::open(new_dir) {
        Ok(next) => {
            *current = Some(next);
            Ok(())
        }
        Err(e) => {
            if let Some(ref src_dir) = old_dir {
                *current = DbHandle::open(src_dir).ok();
            }
            Err(format!("Failed to open new DB (rolled back): {e}"))
        }
    }
}

pub fn reset_all_data(current: &mut Option<DbHandle>) -> Result<PathBuf, String> {
    let data_dir = current
        .as_ref()
        .ok_or_else(|| "DB not initialized".to_string())?
        .data_dir
        .clone();

    if let Some(mut handle) = current.take() {
        handle.shutdown();
    }

    let gdir = graph_dir(&data_dir);
    if gdir.exists() {
        fs::remove_dir_all(&gdir).map_err(|e| format!("Failed to remove ale.graph: {e}"))?;
    }

    let next = DbHandle::open(&data_dir)?;
    *current = Some(next);
    Ok(data_dir)
}

#[allow(dead_code)]
pub fn query_cli(
    data_dir: &Path,
    kind: &str,
    project: Option<&str>,
    session: Option<&str>,
    since_ms: Option<i64>,
    limit: usize,
) -> Result<serde_json::Value, String> {
    query_cli_opts(
        data_dir,
        kind,
        CliQueryOpts {
            project,
            session,
            since_ms,
            limit,
            ..Default::default()
        },
    )
}

pub fn query_cli_opts(
    data_dir: &Path,
    kind: &str,
    opts: CliQueryOpts<'_>,
) -> Result<serde_json::Value, String> {
    let lim = opts.limit.clamp(1, 500);
    let req = LoopbackQueryReq {
        kind: kind.to_string(),
        project: opts.project.map(|s| s.to_string()),
        session: opts.session.map(|s| s.to_string()),
        since_ms: opts.since_ms,
        limit: lim,
        mode: opts.mode.map(|s| s.to_string()),
        kinds: opts.kinds.map(|k| k.to_vec()),
        provider: opts.provider.map(|s| s.to_string()),
        cursor: opts.cursor,
        file: opts.file.map(|s| s.to_string()),
        q: opts.q.map(|s| s.to_string()),
    };

    if let Some(res) = try_query_loopback(data_dir, &req) {
        return res;
    }

    let rpath = redb_path(data_dir);
    if !rpath.exists() {
        return Ok(json!({ "ok": true, "kind": kind, "rows": [], "truncated": false }));
    }

    let db = Database::open(&rpath)
        .map_err(|e| format!("Failed to open ale.graph/graph.redb: {e}"))?;
    let sdir = search_dir(data_dir);
    if sdir.exists() {
        if let Ok((idx, fields)) = open_search_index_readonly(&sdir) {
            if let Ok(reader) = idx.reader_builder().reload_policy(ReloadPolicy::Manual).try_into() {
                return query_cli_on_handles(&db, Some((&idx, &reader, &fields)), kind, &opts);
            }
        }
    }
    query_cli_on_handles(&db, None, kind, &opts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn idempotent_usage_and_cursor_pagination_and_switch() {
        let base = std::env::temp_dir().join(format!("ale-redb-switch-{}", std::process::id()));
        let dir1 = base.join("d1");
        let dir2 = base.join("d2");
        let _ = fs::remove_dir_all(&base);

        let (today, _) = today_utc_strings();
        let mut db = Some(DbHandle::open(&dir1).unwrap());
        let usage = UsageInput {
            session_id: "s1".into(),
            request_id: "r1".into(),
            message_id: "m1".into(),
            project: "projA".into(),
            model: "claude-sonnet-4".into(),
            day: today.clone(),
            ts: 1000,
            tokens_in: 100_000,
            tokens_out: 0,
            cache_write_5m: 0,
            cache_write_1h: 0,
            cache_read: 0,
            custom_rates: None,
            cost_usd_override: None,
        };
        db.as_ref().unwrap().record_usage(usage.clone()).unwrap();
        db.as_ref().unwrap().record_usage(usage).unwrap();

        let sum = db.as_ref().unwrap().query_summary();
        assert_eq!(sum.today.tokens_in, 100_000);
        assert!((sum.today.cost_usd - 0.3).abs() < 1e-6);

        for i in 1..=5 {
            db.as_ref()
                .unwrap()
                .record_log(LogInput {
                    session_id: "s1".into(),
                    project: "projA".into(),
                    kind: "tool".into(),
                    day: today.clone(),
                    ts: 1000 + i,
                    payload: format!("secret sk-1234567890abcdef #{i}"),
                    agent_id: "ag1".into(),
                    agent_role: "Coder".into(),
                    agent_color: "#fff".into(),
                    title: format!("Tool {i}"),
                    detail: String::new(),
                    provider: "claude-code".into(),
                    rel_path: String::new(),
                    action: String::new(),
                    step_key: String::new(),
                })
                .unwrap();
        }

        db.as_ref()
            .unwrap()
            .upsert_agent(AgentInput {
                id: "ag1".into(),
                project: "projA".into(),
                session_id: "root-1".into(),
                parent_agent_id: None,
                role: "Coder".into(),
                type_name: "self".into(),
                provider: "claude-code".into(),
                model: "claude-sonnet".into(),
                color: "#fff".into(),
                is_main: true,
                status: "idle".into(),
                started_at: 1000,
                updated_at: 1005,
                turns: 2,
                files_touched: 1,
                input_tokens: 100,
                output_tokens: 50,
                cache_read_tokens: 0,
                cache_write_5m_tokens: 0,
                cache_write_1h_tokens: 0,
                cost_usd: 0.0,
                last_thinking: "thinking...".into(),
            })
            .unwrap();

        db.as_ref()
            .unwrap()
            .upsert_command(CommandInput {
                id: "cmd1".into(),
                session_id: "s1".into(),
                agent_id: "ag1".into(),
                project: "projA".into(),
                provider: "claude-code".into(),
                command_line: "cargo test --token secret12345".into(),
                tool_summary: "Run tests API_KEY=sk-1234567890abcdef".into(),
                status: "done".into(),
                exit_code: Some(0),
                output_preview: "ok".into(),
                started_at: 1001,
                finished_at: Some(1002),
            })
            .unwrap();

        let p1 = db.as_ref().unwrap().query_logs(Some("projA"), None, None, None, 3).unwrap();
        assert_eq!(p1.rows.len(), 3);
        assert!(!p1.rows[0].payload.contains("sk-1234567890abcdef"));
        let p2 = db.as_ref().unwrap().query_logs(Some("projA"), None, None, p1.next_cursor, 3).unwrap();
        assert_eq!(p2.rows.len(), 2);

        let agents = db.as_ref().unwrap().query_agents(Some("projA"), None, 10).unwrap();
        assert_eq!(agents.len(), 1);
        let cmds = db.as_ref().unwrap().query_commands(Some("projA"), None, 10).unwrap();
        assert_eq!(cmds.len(), 1);
        assert!(!cmds[0].command_line.contains("secret12345"));
        assert!(!cmds[0].tool_summary.contains("sk-1234567890abcdef"));

        // Live loopback CLI queries while DbHandle is open!
        let cli_res = query_cli(&dir1, "commands", Some("projA"), None, None, 10).unwrap();
        assert_eq!(cli_res["rows"].as_array().unwrap().len(), 1);
        let by_sess = query_cli(&dir1, "commands", None, Some("s1"), None, 10).unwrap();
        assert_eq!(by_sess["rows"].as_array().unwrap().len(), 1);
        let other_sess = query_cli(&dir1, "commands", None, Some("nope"), None, 10).unwrap();
        assert_eq!(other_sess["rows"].as_array().unwrap().len(), 0);
        let ag_sess = query_cli(&dir1, "agents", None, Some("root-1"), None, 10).unwrap();
        assert_eq!(ag_sess["rows"].as_array().unwrap().len(), 1);
        let sum_sess = query_cli(&dir1, "summary", None, Some("s1"), None, 10).unwrap();
        assert_eq!(sum_sess["total"]["tokensIn"].as_u64().unwrap(), 100_000);

        switch_data_dir(&mut db, &dir2, true).unwrap();
        let sum2 = db.as_ref().unwrap().query_summary();
        assert_eq!(sum2.today.tokens_in, 100_000);
        drop(db);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn latest_session_and_literal_filter() {
        let base = std::env::temp_dir().join(format!("ale-redb-latest-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).unwrap();
        let (today, _) = today_utc_strings();

        let agent = |id: &str, project: &str, sess: &str, upd: i64| AgentInput {
            id: id.into(),
            project: project.into(),
            session_id: sess.into(),
            parent_agent_id: None,
            role: "Coder".into(),
            type_name: "main".into(),
            provider: "claude-code".into(),
            model: "m".into(),
            color: "#fff".into(),
            is_main: true,
            status: "idle".into(),
            started_at: 1,
            updated_at: upd,
            turns: 1,
            files_touched: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cost_usd: 0.0,
            last_thinking: String::new(),
        };
        db.upsert_agent(agent("a-old", "projA", "s-old", 100)).unwrap();
        db.upsert_agent(agent("a-new", "projA", "s-new", 200)).unwrap();
        db.upsert_agent(agent("a-legacy", "projA", "", 999)).unwrap();
        db.upsert_agent(agent("b-1", "projB", "s-b", 300)).unwrap();

        assert_eq!(db.query_latest_session("projA").unwrap().as_deref(), Some("s-new"));
        assert_eq!(db.query_latest_session("projB").unwrap().as_deref(), Some("s-b"));
        assert_eq!(db.query_latest_session("nope").unwrap(), None);
        let only_new = db.query_agents(Some("projA"), Some("s-new"), 10).unwrap();
        assert_eq!(only_new.len(), 1);
        assert_eq!(only_new[0].id, "a-new");

        let log = |title: &str, sess: &str, ts: i64| LogInput {
            session_id: sess.into(),
            project: "projA".into(),
            kind: "tool".into(),
            day: today.clone(),
            ts,
            payload: title.into(),
            agent_id: "a-new".into(),
            agent_role: "Coder".into(),
            agent_color: "#fff".into(),
            title: title.into(),
            detail: String::new(),
            provider: "claude-code".into(),
            rel_path: String::new(),
            action: String::new(),
            step_key: String::new(),
        };
        db.record_log(log("plain text", "s-new", 1000)).unwrap();
        db.record_log(log("progress 100%_done", "s-new", 1001)).unwrap();
        db.record_log(log("progressX100Ydone", "s-old", 1002)).unwrap();

        let all = db.query_logs(Some("projA"), None, None, None, 10).unwrap();
        assert_eq!(all.rows.len(), 3);
        let literal = db.query_logs(Some("projA"), None, Some("100%_done"), None, 10).unwrap();
        assert_eq!(literal.rows.len(), 1);
        assert_eq!(literal.rows[0].title, "progress 100%_done");
        let percent_only = db.query_logs(Some("projA"), None, Some("%"), None, 10).unwrap();
        assert_eq!(percent_only.rows.len(), 1);
        let upper = db.query_logs(Some("projA"), None, Some("PLAIN"), None, 10).unwrap();
        assert_eq!(upper.rows.len(), 1);

        drop(db);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn storage_caps_and_graph_bm25_and_loopback_auth_and_fallback() {
        let base = std::env::temp_dir().join(format!("ale-redb-graph-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (today, _) = today_utc_strings();
        let mut db = DbHandle::open(&base).unwrap();

        // 1. Endpoint metadata created + 401 on missing/wrong token
        let meta_bytes = fs::read(base.join("ale-query.json")).expect("ale-query.json missing");
        let meta: endpoint::EndpointMeta = serde_json::from_slice(&meta_bytes).unwrap();
        assert!(meta.port > 0);
        assert_eq!(meta.token.len(), 64);

        let mut stream = TcpStream::connect(("127.0.0.1", meta.port)).unwrap();
        let req_bad = format!(
            "POST /query HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer wrongtoken\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
            meta.port
        );
        stream.write_all(req_bad.as_bytes()).unwrap();
        let mut resp_bad = String::new();
        stream.read_to_string(&mut resp_bad).unwrap();
        assert!(resp_bad.starts_with("HTTP/1.1 401"), "got: {resp_bad}");

        // 2. Write graph: root agent -> spawned -> child agent -> thought -> turn (3000-char thinking + Vietnamese) -> touched -> file + command
        db.upsert_agent(AgentInput {
            id: "main-1".into(),
            project: "projG".into(),
            session_id: "main-1".into(),
            parent_agent_id: None,
            role: "Coordinator".into(),
            type_name: "antigravity".into(),
            provider: "antigravity".into(),
            model: "gemini-4".into(),
            color: "#6366f1".into(),
            is_main: true,
            status: "working".into(),
            started_at: 1000,
            updated_at: 2000,
            turns: 1,
            files_touched: 1,
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cost_usd: 0.0,
            last_thinking: "spawning...".into(),
        })
        .unwrap();

        db.upsert_agent(AgentInput {
            id: "sub-1".into(),
            project: "projG".into(),
            session_id: "main-1".into(),
            parent_agent_id: Some("main-1".into()),
            role: "Graph Debugger".into(),
            type_name: "research".into(),
            provider: "antigravity".into(),
            model: "flash".into(),
            color: "#10b981".into(),
            is_main: false,
            status: "working".into(),
            started_at: 1100,
            updated_at: 2100,
            turns: 1,
            files_touched: 1,
            input_tokens: 200,
            output_tokens: 100,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cost_usd: 0.0,
            last_thinking: "tracing file".into(),
        })
        .unwrap();

        let long_thought = format!(
            "Analyzing causal graph memory (do thi nhan qua, truy van ngu nghia & Tiếng Việt có dấu) {} END_MARKER",
            "Z".repeat(2500)
        );
        db.record_log(LogInput {
            session_id: "main-1".into(),
            project: "projG".into(),
            kind: "thinking".into(),
            day: today.clone(),
            ts: 1200,
            payload: long_thought,
            agent_id: "sub-1".into(),
            agent_role: "Graph Debugger".into(),
            agent_color: "#10b981".into(),
            title: "Analyzing causal graph...".into(),
            detail: String::new(),
            provider: "antigravity".into(),
            rel_path: String::new(),
            action: String::new(),
            step_key: "step-42".into(),
        })
        .unwrap();

        db.record_log(LogInput {
            session_id: "main-1".into(),
            project: "projG".into(),
            kind: "file".into(),
            day: today.clone(),
            ts: 1300,
            payload: "Modified src/graph.rs".into(),
            agent_id: "sub-1".into(),
            agent_role: "Graph Debugger".into(),
            agent_color: "#10b981".into(),
            title: "Modified src/graph.rs".into(),
            detail: String::new(),
            provider: "antigravity".into(),
            rel_path: "src/graph.rs".into(),
            action: "writing".into(),
            step_key: "step-42".into(),
        })
        .unwrap();

        db.upsert_command(CommandInput {
            id: "cmd-g1".into(),
            session_id: "main-1".into(),
            agent_id: "sub-1".into(),
            project: "projG".into(),
            provider: "antigravity".into(),
            command_line: "cargo test --graph".into(),
            tool_summary: "Verify graph".into(),
            status: "done".into(),
            exit_code: Some(0),
            output_preview: "all green".into(),
            started_at: 1350,
            finished_at: Some(1400),
        })
        .unwrap();

        // 3. Query graph & search LIVE via loopback endpoint while DbHandle is active!
        let graph_file = query_cli_opts(
            &base,
            "graph",
            CliQueryOpts {
                project: Some("projG"),
                file: Some("src/graph.rs"),
                limit: 50,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(graph_file["ok"], true);
        let turns = graph_file["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 1);
        assert!(turns[0]["thinking"].as_str().unwrap().contains("END_MARKER"));
        assert_eq!(graph_file["commands"].as_array().unwrap().len(), 1);

        let search_en = query_cli_opts(
            &base,
            "search",
            CliQueryOpts {
                project: Some("projG"),
                q: Some("causal END_MARKER"),
                limit: 20,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!search_en["rows"].as_array().unwrap().is_empty());

        let search_vn = query_cli_opts(
            &base,
            "search",
            CliQueryOpts {
                project: Some("projG"),
                q: Some("tieng viet"),
                limit: 20,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!search_vn["rows"].as_array().unwrap().is_empty());

        // 4. Shutdown DB, confirm ale-query.json removed, and verify direct fallback works!
        db.shutdown();
        drop(db);
        assert!(!base.join("ale-query.json").exists());

        let fallback_graph = query_cli_opts(
            &base,
            "graph",
            CliQueryOpts {
                project: Some("projG"),
                session: Some("main-1"),
                limit: 50,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(fallback_graph["ok"], true);
        assert_eq!(fallback_graph["agents"].as_array().unwrap().len(), 2);
        assert_eq!(fallback_graph["files"].as_array().unwrap().len(), 1);

        let fallback_search = query_cli_opts(
            &base,
            "search",
            CliQueryOpts {
                q: Some("cargo"),
                limit: 10,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!fallback_search["rows"].as_array().unwrap().is_empty());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn concurrent_writer_and_live_loopback_queries_succeed() {
        let base = std::env::temp_dir().join(format!("ale-redb-conc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (today, _) = today_utc_strings();
        let db = Arc::new(DbHandle::open(&base).unwrap());

        let writer_db = Arc::clone(&db);
        let t_day = today.clone();
        let writer_handle = std::thread::spawn(move || {
            for i in 0..200i64 {
                writer_db
                    .record_log(LogInput {
                        session_id: "sess-conc".into(),
                        project: "projC".into(),
                        kind: "thinking".into(),
                        day: t_day.clone(),
                        ts: 50_000 + i,
                        payload: format!("concurrent thought #{i} debugging concurrent keyword"),
                        agent_id: "ag-c".into(),
                        agent_role: "Worker".into(),
                        agent_color: "#6366f1".into(),
                        title: format!("concurrent #{i}"),
                        detail: String::new(),
                        provider: "codex".into(),
                        rel_path: String::new(),
                        action: String::new(),
                        step_key: format!("s-{i}"),
                    })
                    .unwrap();
            }
        });

        for _ in 0..10 {
            let g = query_cli_opts(
                &base,
                "graph",
                CliQueryOpts {
                    project: Some("projC"),
                    session: Some("sess-conc"),
                    limit: 50,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(g["ok"], true);
            let s = query_cli_opts(
                &base,
                "search",
                CliQueryOpts {
                    project: Some("projC"),
                    q: Some("concurrent"),
                    limit: 20,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(s["ok"], true);
        }

        writer_handle.join().unwrap();
        let final_g = query_cli_opts(
            &base,
            "graph",
            CliQueryOpts {
                project: Some("projC"),
                session: Some("sess-conc"),
                limit: 300,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(final_g["turns"].as_array().unwrap().len(), 200);

        drop(db);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn skill_reader_fast_ultra_and_provider_filter() {
        let base = std::env::temp_dir().join(format!("ale-redb-skill-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let mut db = DbHandle::open(&base).unwrap();
        let (today, _) = today_utc_strings();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;

        let mk_log = |kind: &str, title: &str, ts: i64, prov: &str| LogInput {
            session_id: "sess-1".into(),
            project: "projS".into(),
            kind: kind.into(),
            day: today.clone(),
            ts,
            payload: title.into(),
            agent_id: format!("{prov}-1"),
            agent_role: prov.into(),
            agent_color: "#fff".into(),
            title: title.into(),
            detail: String::new(),
            provider: prov.into(),
            rel_path: String::new(),
            action: String::new(),
            step_key: String::new(),
        };

        db.record_log(mk_log("thinking", "old thought", now - 5 * 86_400_000, "codex")).unwrap();
        db.record_log(mk_log("thinking", "step 1 thought", now - 3000, "antigravity")).unwrap();
        db.record_log(mk_log("file", "read a.rs", now - 2000, "codex")).unwrap();
        db.record_log(mk_log("thinking", "legacy no provider", now - 1500, "")).unwrap();
        db.upsert_command(CommandInput {
            id: "cmd-s1".into(),
            session_id: "sess-1".into(),
            agent_id: "antigravity-1".into(),
            project: "projS".into(),
            provider: "antigravity".into(),
            command_line: "cargo check".into(),
            tool_summary: "Check".into(),
            status: "done".into(),
            exit_code: Some(0),
            output_preview: "ok".into(),
            started_at: now - 2500,
            finished_at: Some(now - 2400),
        })
        .unwrap();
        db.flush();
        db.shutdown();
        drop(db);

        let fast = query_cli_opts(
            &base,
            "skill",
            CliQueryOpts {
                session: Some("sess-1"),
                limit: 500,
                mode: Some("fast"),
                ..Default::default()
            },
        )
        .unwrap();
        let rows = fast["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["title"], "step 1 thought");
        assert_eq!(rows[1]["rowType"], "command");
        assert_eq!(rows[2]["title"], "read a.rs");

        let p1 = query_cli_opts(
            &base,
            "skill",
            CliQueryOpts {
                session: Some("sess-1"),
                limit: 2,
                mode: Some("ultra"),
                ..Default::default()
            },
        )
        .unwrap();
        let p1_rows = p1["rows"].as_array().unwrap();
        assert_eq!(p1_rows[0]["title"], "old thought");
        let next = p1["nextCursor"].as_array().unwrap();
        let c_ts = next[0].as_i64().unwrap();
        let c_id = next[1].as_i64().unwrap();
        let p2 = query_cli_opts(
            &base,
            "skill",
            CliQueryOpts {
                session: Some("sess-1"),
                limit: 2,
                mode: Some("ultra"),
                cursor: Some((c_ts, c_id)),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!p2["rows"].as_array().unwrap().is_empty());

        let codex_tl = query_cli_opts(
            &base,
            "timeline",
            CliQueryOpts {
                session: Some("sess-1"),
                limit: 50,
                provider: Some("codex"),
                ..Default::default()
            },
        )
        .unwrap();
        let codex_rows = codex_tl["rows"].as_array().unwrap();
        assert_eq!(codex_rows.len(), 2);
        assert!(codex_rows.iter().all(|r| r["provider"] == "codex"));

        let agy_tl = query_cli_opts(
            &base,
            "timeline",
            CliQueryOpts {
                session: Some("sess-1"),
                limit: 50,
                provider: Some("agy"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(agy_tl["rows"].as_array().unwrap().len(), 1);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn regression_fixes_billing_cursor_search_and_graph_newest_turns() {
        let base = std::env::temp_dir().join(format!("ale-redb-reg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (today, _) = today_utc_strings();
        let mut db = DbHandle::open(&base).unwrap();

        // 1. Live-cum relinking parent_id does NOT double-count and eviction reset does NOT subtract cost
        let u1 = UsageInput {
            session_id: "child-1".into(),
            request_id: "child-1".into(),
            message_id: "live-cum".into(),
            project: "projR".into(),
            model: "claude-sonnet-4".into(),
            day: today.clone(),
            ts: 1000,
            tokens_in: 100_000,
            tokens_out: 0,
            cache_write_5m: 0,
            cache_write_1h: 0,
            cache_read: 0,
            custom_rates: None,
            cost_usd_override: Some(0.3),
        };
        db.record_usage(u1.clone()).unwrap();
        let mut u2 = u1.clone();
        u2.session_id = "root-1".into(); // Late register_parent changed root_conv_id
        db.record_usage(u2).unwrap();
        let mut u3 = u1;
        u3.session_id = "root-1".into();
        u3.tokens_in = 10_000; // Counter dropped after eviction/recreate
        u3.cost_usd_override = Some(0.03);
        db.record_usage(u3).unwrap();

        let sum = db.query_summary();
        assert_eq!(sum.today.tokens_in, 100_000);
        assert!((sum.today.cost_usd - 0.3).abs() < 1e-6);

        // 2. query_logs_on_db descending with cursor < min_ts never panics
        let empty = query_logs_on_db(&db.db, Some("projR"), None, None, Some(5000), Some((1000, 1)), 10, None, None, false).unwrap();
        assert!(empty.rows.is_empty());

        // 3. Structured Tantivy search finds target project/provider even under >25 higher-scoring other-project docs
        for i in 0..30i64 {
            db.record_log(LogInput {
                session_id: "other-s".into(),
                project: "projNoise".into(),
                kind: "thinking".into(),
                day: today.clone(),
                ts: 2000 + i,
                payload: "alpha alpha alpha targethit".into(),
                agent_id: "a-noise".into(),
                agent_role: "Other".into(),
                agent_color: "#fff".into(),
                title: "alpha".into(),
                detail: String::new(),
                provider: "codex".into(),
                rel_path: String::new(),
                action: String::new(),
                step_key: format!("n-{i}"),
            })
            .unwrap();
        }
        db.upsert_command(CommandInput {
            id: "cmd-r1".into(),
            session_id: "sessR".into(),
            agent_id: "agR".into(),
            project: "projR".into(),
            provider: "claude-code".into(),
            command_line: "echo targethit".into(),
            tool_summary: "targethit command".into(),
            status: "done".into(),
            exit_code: Some(0),
            output_preview: "ok".into(),
            started_at: 3000,
            finished_at: Some(3010),
        })
        .unwrap();
        db.flush();

        let srch = query_cli_opts(
            &base,
            "search",
            CliQueryOpts {
                project: Some("projR"),
                provider: Some("claude"),
                q: Some("targethit"),
                limit: 5,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(srch["rows"].as_array().unwrap().len(), 1);
        assert_eq!(srch["rows"][0]["docKind"], "command");

        // 4. Graph keeps newest `lim` turns chronologically
        for i in 0..5i64 {
            db.record_log(LogInput {
                session_id: "sessG2".into(),
                project: "projG2".into(),
                kind: "thinking".into(),
                day: today.clone(),
                ts: 10_000 + i,
                payload: format!("turn-body-{i}"),
                agent_id: "agG2".into(),
                agent_role: "Agent".into(),
                agent_color: "#fff".into(),
                title: format!("turn-{i}"),
                detail: String::new(),
                provider: "antigravity".into(),
                rel_path: String::new(),
                action: String::new(),
                step_key: format!("k-{i}"),
            })
            .unwrap();
        }
        db.flush();

        let g_lim = query_cli_opts(
            &base,
            "graph",
            CliQueryOpts {
                project: Some("projG2"),
                session: Some("sessG2"),
                limit: 2,
                ..Default::default()
            },
        )
        .unwrap();
        let g_turns = g_lim["turns"].as_array().unwrap();
        assert_eq!(g_turns.len(), 2);
        assert_eq!(g_turns[0]["title"], "turn-3");
        assert_eq!(g_turns[1]["title"], "turn-4");

        db.shutdown();
        drop(db);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn workspace_restore_and_fast_shutdown() {
        let base = std::env::temp_dir().join(format!(
            "ale-restore-shutdown-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).expect("open");
        db.upsert_agent(AgentInput {
            id: "ag-rest-1".into(),
            project: "projR".into(),
            session_id: "sessR".into(),
            parent_agent_id: None,
            role: "Main".into(),
            type_name: String::new(),
            provider: "codex".into(),
            model: "gpt-5".into(),
            color: "#111".into(),
            is_main: true,
            status: "idle".into(),
            started_at: 1000,
            updated_at: 2000,
            turns: 1,
            files_touched: 1,
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cost_usd: 0.0,
            last_thinking: "plan".into(),
        })
        .unwrap();
        db.record_log(LogInput {
            session_id: "sessR".into(),
            project: "projR".into(),
            kind: "thinking".into(),
            day: "2026-12-17".into(),
            ts: 2001,
            payload: "restored thought".into(),
            agent_id: "ag-rest-1".into(),
            agent_role: "Main".into(),
            agent_color: "#111".into(),
            title: "thought".into(),
            detail: String::new(),
            provider: "codex".into(),
            rel_path: String::new(),
            action: String::new(),
            step_key: "sk-1".into(),
        })
        .unwrap();

        let restored = db.query_workspace_restore("projR").expect("restored session");
        assert_eq!(restored.0, "sessR");
        assert_eq!(restored.1.len(), 1);
        assert_eq!(restored.3.len(), 1);
        assert_eq!(restored.3[0].provider, "codex");

        let t0 = std::time::Instant::now();
        drop(db);
        assert!(t0.elapsed() < Duration::from_millis(1200));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn db_query_kinds_tool_and_status() {
        let base = std::env::temp_dir().join(format!(
            "ale-tool-status-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).expect("open");
        let (today, _) = today_utc_strings();
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        db.record_log(LogInput {
            session_id: "sessTS".into(),
            project: "projTS".into(),
            kind: "tool".into(),
            day: today.clone(),
            ts: now_ms - 3000,
            payload: "PS> npm test (Exit 0)".into(),
            agent_id: "ag-1".into(),
            agent_role: "Antigravity".into(),
            agent_color: "#6366f1".into(),
            title: "PS> npm test".into(),
            detail: "Exit 0".into(),
            provider: "antigravity".into(),
            rel_path: String::new(),
            action: String::new(),
            step_key: String::new(),
        })
        .unwrap();
        db.record_log(LogInput {
            session_id: "sessTS".into(),
            project: "projTS".into(),
            kind: "status".into(),
            day: today.clone(),
            ts: now_ms - 2000,
            payload: "Subagent spawned: Reviewer".into(),
            agent_id: "ag-2".into(),
            agent_role: "Reviewer".into(),
            agent_color: "#10b981".into(),
            title: "Subagent spawned: Reviewer".into(),
            detail: "flash".into(),
            provider: "antigravity".into(),
            rel_path: String::new(),
            action: String::new(),
            step_key: String::new(),
        })
        .unwrap();
        db.record_log(LogInput {
            session_id: "sessTS".into(),
            project: "projTS".into(),
            kind: "file".into(),
            day: today,
            ts: now_ms - 1000,
            payload: "Read README.md".into(),
            agent_id: "ag-1".into(),
            agent_role: "Antigravity".into(),
            agent_color: "#6366f1".into(),
            title: "Read README.md".into(),
            detail: String::new(),
            provider: "antigravity".into(),
            rel_path: "README.md".into(),
            action: "reading".into(),
            step_key: String::new(),
        })
        .unwrap();
        db.flush();

        let kinds = vec!["tool".to_string(), "status".to_string()];
        let res = query_cli_opts(
            &base,
            "skill",
            CliQueryOpts {
                project: Some("projTS"),
                session: Some("sessTS"),
                kinds: Some(&kinds),
                limit: 20,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(res["ok"], true);
        let rows = res["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r["kind"] == "tool"));
        assert!(rows.iter().any(|r| r["kind"] == "status"));

        drop(db);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn zero_subscription_costs_clears_agent_usage_and_rollups_preserving_paid_providers() {
        let base = std::env::temp_dir().join(format!(
            "ale-zero-sub-cost-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).expect("open");
        let (today, _) = today_utc_strings();

        // Pre-existing subscription provider rows with historical API-billed costs
        db.upsert_agent(AgentInput {
            id: "ag-agy-1".into(),
            project: "projSub".into(),
            session_id: "sessSub".into(),
            parent_agent_id: None,
            role: "Main".into(),
            type_name: String::new(),
            provider: "antigravity".into(),
            model: "gemini-2.5-pro".into(),
            color: "#111".into(),
            is_main: true,
            status: "idle".into(),
            started_at: 1000,
            updated_at: 2000,
            turns: 1,
            files_touched: 0,
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cost_usd: 12.50,
            last_thinking: String::new(),
        })
        .unwrap();
        db.record_usage(UsageInput {
            session_id: "sessSub".into(),
            request_id: "ag-agy-1".into(),
            message_id: "live-cum".into(),
            project: "projSub".into(),
            model: "gemini-2.5-pro".into(),
            day: today.clone(),
            ts: 2000,
            tokens_in: 1000,
            tokens_out: 500,
            cache_write_5m: 0,
            cache_write_1h: 0,
            cache_read: 0,
            custom_rates: None,
            cost_usd_override: Some(12.50),
        })
        .unwrap();

        // Paid provider row that must remain billed
        db.upsert_agent(AgentInput {
            id: "ag-claude-1".into(),
            project: "projSub".into(),
            session_id: "sessSub".into(),
            parent_agent_id: None,
            role: "Claude".into(),
            type_name: String::new(),
            provider: "claude-code".into(),
            model: "claude-sonnet-4".into(),
            color: "#222".into(),
            is_main: false,
            status: "idle".into(),
            started_at: 1000,
            updated_at: 2100,
            turns: 1,
            files_touched: 0,
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cost_usd: 8.89,
            last_thinking: String::new(),
        })
        .unwrap();
        db.record_usage(UsageInput {
            session_id: "sessSub".into(),
            request_id: "ag-claude-1".into(),
            message_id: "live-cum".into(),
            project: "projSub".into(),
            model: "claude-sonnet-4".into(),
            day: today.clone(),
            ts: 2100,
            tokens_in: 1000,
            tokens_out: 500,
            cache_write_5m: 0,
            cache_write_1h: 0,
            cache_read: 0,
            custom_rates: None,
            cost_usd_override: Some(8.89),
        })
        .unwrap();

        let before = db.query_summary_for_day(Some(&today));
        assert!((before.today.cost_usd - 21.39).abs() < 1e-6);

        let subs = std::collections::HashSet::from(["antigravity".to_string(), "codex".to_string()]);
        db.zero_subscription_costs(subs).unwrap();

        let after = db.query_summary_for_day(Some(&today));
        assert!((after.today.cost_usd - 8.89).abs() < 1e-6, "today cost={}", after.today.cost_usd);
        assert!((after.month.cost_usd - 8.89).abs() < 1e-6, "month cost={}", after.month.cost_usd);

        let rows = db.query_agents(Some("projSub"), None, 10).unwrap();
        let agy = rows.iter().find(|r| r.id == "ag-agy-1").unwrap();
        let cld = rows.iter().find(|r| r.id == "ag-claude-1").unwrap();
        assert_eq!(agy.cost_usd, 0.0);
        assert!((cld.cost_usd - 8.89).abs() < 1e-6);

        drop(db);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn clear_project_data_removes_only_target_project() {
        let base = std::env::temp_dir().join(format!("ale-redb-clear-proj-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).unwrap();
        let (today, _) = today_utc_strings();

        for (proj, sid, aid) in [("proj-a", "sa", "ag-a"), ("proj-b", "sb", "ag-b")] {
            db.record_usage(UsageInput {
                session_id: sid.into(),
                request_id: aid.into(),
                message_id: "live-cum".into(),
                project: proj.into(),
                model: "claude-sonnet-4".into(),
                day: today.clone(),
                ts: 1000,
                tokens_in: 50_000,
                tokens_out: 5_000,
                cache_write_5m: 0,
                cache_write_1h: 0,
                cache_read: 0,
                custom_rates: None,
                cost_usd_override: Some(1.25),
            })
            .unwrap();
            db.upsert_agent(AgentInput {
                id: aid.into(),
                project: proj.into(),
                session_id: sid.into(),
                parent_agent_id: None,
                role: "Coder".into(),
                type_name: "main".into(),
                provider: "claude-code".into(),
                model: "claude-sonnet-4".into(),
                color: "#fff".into(),
                is_main: true,
                status: "idle".into(),
                started_at: 1000,
                updated_at: 2000,
                turns: 1,
                files_touched: 1,
                input_tokens: 50_000,
                output_tokens: 5_000,
                cache_read_tokens: 0,
                cache_write_5m_tokens: 0,
                cache_write_1h_tokens: 0,
                cost_usd: 1.25,
                last_thinking: "done".into(),
            })
            .unwrap();
            db.record_log(LogInput {
                session_id: sid.into(),
                project: proj.into(),
                kind: "file".into(),
                day: today.clone(),
                ts: 1500,
                payload: "edited".into(),
                agent_id: aid.into(),
                agent_role: "Coder".into(),
                agent_color: "#fff".into(),
                title: "Edited main.rs".into(),
                detail: String::new(),
                provider: "claude-code".into(),
                rel_path: "src/main.rs".into(),
                action: "writing".into(),
                step_key: "step-1".into(),
            })
            .unwrap();
        }

        let before = db.query_summary_for_day(Some(&today));
        assert!(before.by_project.contains_key("proj-a"));
        assert!(before.by_project.contains_key("proj-b"));

        db.clear_project_data("proj-a").unwrap();

        let after = db.query_summary_for_day(Some(&today));
        assert!(!after.by_project.contains_key("proj-a"));
        assert!(after.by_project.contains_key("proj-b"));
        assert_eq!(db.query_logs(Some("proj-a"), None, None, None, 10).unwrap().rows.len(), 0);
        assert_eq!(db.query_logs(Some("proj-b"), None, None, None, 10).unwrap().rows.len(), 1);
        assert_eq!(db.query_agents(Some("proj-a"), None, 10).unwrap().len(), 0);
        assert_eq!(db.query_agents(Some("proj-b"), None, 10).unwrap().len(), 1);

        drop(db);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn reset_all_data_recreates_clean_db_without_lock_errors() {
        let base = std::env::temp_dir().join(format!("ale-redb-reset-all-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let mut slot = Some(DbHandle::open(&base).unwrap());
        let (today, _) = today_utc_strings();

        slot.as_ref()
            .unwrap()
            .record_usage(UsageInput {
                session_id: "s1".into(),
                request_id: "r1".into(),
                message_id: "m1".into(),
                project: "proj-x".into(),
                model: "claude-sonnet-4".into(),
                day: today.clone(),
                ts: 1000,
                tokens_in: 10_000,
                tokens_out: 1_000,
                cache_write_5m: 0,
                cache_write_1h: 0,
                cache_read: 0,
                custom_rates: None,
                cost_usd_override: Some(0.5),
            })
            .unwrap();
        assert_eq!(slot.as_ref().unwrap().query_summary_for_day(Some(&today)).today.tokens_in, 10_000);

        reset_all_data(&mut slot).unwrap();
        assert!(slot.is_some());
        let empty = slot.as_ref().unwrap().query_summary_for_day(Some(&today));
        assert_eq!(empty.today.tokens_in, 0);
        assert!(empty.by_project.is_empty());

        // Subsequent writes into recreated DB must succeed cleanly.
        slot.as_ref()
            .unwrap()
            .record_log(LogInput {
                session_id: "s2".into(),
                project: "proj-y".into(),
                kind: "status".into(),
                day: today.clone(),
                ts: 2000,
                payload: "fresh".into(),
                agent_id: "ag2".into(),
                agent_role: "Agent".into(),
                agent_color: "#fff".into(),
                title: "Fresh".into(),
                detail: String::new(),
                provider: "antigravity".into(),
                rel_path: String::new(),
                action: String::new(),
                step_key: String::new(),
            })
            .unwrap();
        assert_eq!(slot.as_ref().unwrap().query_logs(Some("proj-y"), None, None, None, 10).unwrap().rows.len(), 1);

        drop(slot);
        let _ = fs::remove_dir_all(&base);
    }
}

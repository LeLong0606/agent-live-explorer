use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crossbeam_channel::{bounded, select, tick, Receiver, Sender};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::pricing::{calculate_cost, CustomRateOverride};
use crate::redact::{redact_payload, redact_preview};

const RETENTION_DAYS: i64 = 90;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageInput {
    pub session_id: String,
    pub request_id: String,
    pub message_id: String,
    pub project: String,
    pub model: String,
    pub day: String,
    pub ts: i64,
    pub tokens_in: u64,
    pub tokens_out: u64,
    #[serde(default)]
    pub cache_write_5m: u64,
    #[serde(default)]
    pub cache_write_1h: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub custom_rates: Option<HashMap<String, CustomRateOverride>>,
    /// When set, overrides the cost computed from the token totals (per-turn billing).
    #[serde(default)]
    pub cost_usd_override: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogInput {
    pub session_id: String,
    pub project: String,
    pub kind: String,
    pub day: String,
    pub ts: i64,
    pub payload: String,
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub agent_role: String,
    #[serde(default)]
    pub agent_color: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub provider: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInput {
    pub id: String,
    pub project: String,
    #[serde(default)]
    pub session_id: String,
    pub role: String,
    #[serde(default)]
    pub type_name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub is_main: bool,
    #[serde(default)]
    pub status: String,
    pub started_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub turns: u64,
    #[serde(default)]
    pub files_touched: u64,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub last_thinking: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRow {
    pub id: String,
    pub project: String,
    pub session_id: String,
    pub role: String,
    pub type_name: String,
    pub provider: String,
    pub model: String,
    pub color: String,
    pub is_main: bool,
    pub status: String,
    pub started_at: i64,
    pub updated_at: i64,
    pub turns: u64,
    pub files_touched: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub last_thinking: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInput {
    pub id: String,
    pub session_id: String,
    pub agent_id: String,
    pub project: String,
    pub command_line: String,
    #[serde(default)]
    pub tool_summary: String,
    pub status: String,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub output_preview: String,
    pub started_at: i64,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRow {
    pub id: String,
    pub session_id: String,
    pub agent_id: String,
    pub project: String,
    pub command_line: String,
    pub tool_summary: String,
    pub status: String,
    pub exit_code: Option<i64>,
    pub output_preview: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RollupBucket {
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub data_dir: String,
    pub today_day: String,
    pub month_prefix: String,
    pub today: RollupBucket,
    pub month: RollupBucket,
    pub by_project: HashMap<String, RollupBucket>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityLogRow {
    pub id: i64,
    pub session_id: String,
    pub project: String,
    pub kind: String,
    pub day: String,
    pub ts: i64,
    pub payload: String,
    pub agent_id: String,
    pub agent_role: String,
    pub agent_color: String,
    pub title: String,
    pub detail: String,
    #[serde(default)]
    pub provider: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityLogsPage {
    pub rows: Vec<ActivityLogRow>,
    pub next_cursor: Option<(i64, i64)>,
}

#[derive(Debug, Default)]
struct RollupCache {
    today_day: String,
    month_prefix: String,
    today: RollupBucket,
    month: RollupBucket,
    by_project: HashMap<String, RollupBucket>,
}

enum WriteCmd {
    Usage(UsageInput),
    Log(LogInput),
    Agent(AgentInput),
    Command(CommandInput),
    Flush(Sender<()>),
    Shutdown(Sender<()>),
}

pub struct DbHandle {
    data_dir: PathBuf,
    tx: Sender<WriteCmd>,
    cache: Arc<Mutex<RollupCache>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

fn today_utc_strings() -> (String, String) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    // Civil date from Unix epoch seconds (Howard Hinnant's algorithm)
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
    let day = format!("{year:04}-{m:02}-{d:02}");
    let month = day[..7].to_string();
    (day, month)
}

fn has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    let found = rows.flatten().any(|n| n == column);
    found
}

fn open_connection(data_dir: &Path) -> Result<Connection, String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("create_dir_all failed: {e}"))?;
    let probe = data_dir.join(".ale-write-probe");
    fs::write(&probe, b"ok").map_err(|e| format!("Directory not writable: {e}"))?;
    let _ = fs::remove_file(&probe);

    let db_path = data_dir.join("ale.db");
    let mut conn = Connection::open(&db_path).map_err(|e| format!("SQLite open failed: {e}"))?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA busy_timeout=5000;
         PRAGMA cache_size=-4000;
         PRAGMA mmap_size=0;
         PRAGMA temp_store=FILE;
         PRAGMA auto_vacuum=INCREMENTAL;",
    )
    .map_err(|e| format!("SQLite pragmas failed: {e}"))?;

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions (
           id TEXT PRIMARY KEY,
           project TEXT NOT NULL,
           started_at INTEGER NOT NULL,
           ended_at INTEGER
         );
         CREATE TABLE IF NOT EXISTS usage_events (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           session_id TEXT NOT NULL,
           request_id TEXT NOT NULL,
           message_id TEXT NOT NULL,
           project TEXT NOT NULL,
           model TEXT NOT NULL,
           day TEXT NOT NULL,
           ts INTEGER NOT NULL,
           tokens_in INTEGER NOT NULL,
           tokens_out INTEGER NOT NULL,
           cache_write INTEGER NOT NULL,
           cache_read INTEGER NOT NULL,
           cost_usd REAL NOT NULL,
           pricing_version TEXT NOT NULL,
           UNIQUE(session_id, request_id, message_id)
         );
         CREATE INDEX IF NOT EXISTS idx_usage_day_proj ON usage_events(day, project, model);
         CREATE TABLE IF NOT EXISTS daily_rollups (
           day TEXT NOT NULL,
           project TEXT NOT NULL,
           model TEXT NOT NULL,
           tokens_in INTEGER NOT NULL,
           tokens_out INTEGER NOT NULL,
           cache_write INTEGER NOT NULL,
           cache_read INTEGER NOT NULL,
           cost_usd REAL NOT NULL,
           PRIMARY KEY(day, project, model)
         );
         CREATE TABLE IF NOT EXISTS activity_logs (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           session_id TEXT NOT NULL,
           project TEXT NOT NULL,
           kind TEXT NOT NULL,
           day TEXT NOT NULL,
           ts INTEGER NOT NULL,
           payload TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_logs_proj_ts ON activity_logs(project, ts DESC, id DESC);",
    )
    .map_err(|e| format!("SQLite schema init failed: {e}"))?;

    // Schema v2 migration (idempotent via user_version + table_info inspection)
    let user_ver: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap_or(0);
    if user_ver < 2 {
        let mut existing_cols = Vec::new();
        if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(activity_logs)") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) {
                for name in rows.flatten() {
                    existing_cols.push(name);
                }
            }
        }
        let mig_tx = conn.transaction().map_err(|e| format!("Migration tx failed: {e}"))?;
        for col in ["agent_id", "agent_role", "agent_color", "title", "detail"] {
            if !existing_cols.iter().any(|c| c == col) {
                let sql = format!("ALTER TABLE activity_logs ADD COLUMN {col} TEXT NOT NULL DEFAULT ''");
                mig_tx.execute_batch(&sql).map_err(|e| format!("Alter activity_logs failed: {e}"))?;
            }
        }
        mig_tx
            .execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_logs_ts ON activity_logs(ts DESC, id DESC);
                 CREATE INDEX IF NOT EXISTS idx_logs_agent_ts ON activity_logs(agent_id, ts DESC, id DESC);
                 CREATE TABLE IF NOT EXISTS agents (
                   id TEXT PRIMARY KEY,
                   project TEXT NOT NULL DEFAULT '',
                   role TEXT NOT NULL DEFAULT '',
                   type_name TEXT NOT NULL DEFAULT '',
                   provider TEXT NOT NULL DEFAULT '',
                   model TEXT NOT NULL DEFAULT '',
                   color TEXT NOT NULL DEFAULT '',
                   is_main INTEGER NOT NULL DEFAULT 0,
                   status TEXT NOT NULL DEFAULT 'idle',
                   started_at INTEGER NOT NULL DEFAULT 0,
                   updated_at INTEGER NOT NULL DEFAULT 0,
                   turns INTEGER NOT NULL DEFAULT 0,
                   files_touched INTEGER NOT NULL DEFAULT 0,
                   input_tokens INTEGER NOT NULL DEFAULT 0,
                   output_tokens INTEGER NOT NULL DEFAULT 0,
                   cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                   last_thinking TEXT NOT NULL DEFAULT ''
                 );
                 CREATE INDEX IF NOT EXISTS idx_agents_proj_upd ON agents(project, updated_at DESC, id);
                 CREATE TABLE IF NOT EXISTS commands (
                   id TEXT PRIMARY KEY,
                   session_id TEXT NOT NULL DEFAULT '',
                   agent_id TEXT NOT NULL DEFAULT '',
                   project TEXT NOT NULL DEFAULT '',
                   command_line TEXT NOT NULL DEFAULT '',
                   tool_summary TEXT NOT NULL DEFAULT '',
                   status TEXT NOT NULL DEFAULT 'done',
                   exit_code INTEGER,
                   output_preview TEXT NOT NULL DEFAULT '',
                   started_at INTEGER NOT NULL DEFAULT 0,
                   finished_at INTEGER
                 );
                 CREATE INDEX IF NOT EXISTS idx_cmds_proj_ts ON commands(project, started_at DESC, id);
                 PRAGMA user_version = 2;",
            )
            .map_err(|e| format!("Migration v2 DDL failed: {e}"))?;
        mig_tx.commit().map_err(|e| format!("Migration commit failed: {e}"))?;
    }

    // Schema v3 migration: clear inflated usage_events & daily_rollups from v0.8.0-v0.8.2
    let user_ver_v3: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap_or(0);
    if user_ver_v3 < 3 {
        let mig3_tx = conn.transaction().map_err(|e| format!("Migration v3 tx failed: {e}"))?;
        mig3_tx
            .execute_batch(
                "DELETE FROM usage_events;
                 DELETE FROM daily_rollups;
                 PRAGMA user_version = 3;",
            )
            .map_err(|e| format!("Migration v3 failed: {e}"))?;
        mig3_tx.commit().map_err(|e| format!("Migration v3 commit failed: {e}"))?;
    }

    // Schema v4 migration (non-destructive): bind agents to their conversation session id
    let user_ver_v4: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap_or(0);
    if user_ver_v4 < 4 {
        let has_session_col = has_column(&conn, "agents", "session_id");
        let mig4_tx = conn.transaction().map_err(|e| format!("Migration v4 tx failed: {e}"))?;
        if !has_session_col {
            mig4_tx
                .execute_batch("ALTER TABLE agents ADD COLUMN session_id TEXT NOT NULL DEFAULT ''")
                .map_err(|e| format!("Alter agents failed: {e}"))?;
        }
        mig4_tx
            .execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_agents_sess_upd ON agents(session_id, updated_at DESC, id);
                 CREATE INDEX IF NOT EXISTS idx_logs_sess_ts ON activity_logs(session_id, ts DESC, id DESC);
                 CREATE INDEX IF NOT EXISTS idx_cmds_sess_ts ON commands(session_id, started_at DESC, id DESC);
                 PRAGMA user_version = 4;",
            )
            .map_err(|e| format!("Migration v4 DDL failed: {e}"))?;
        mig4_tx.commit().map_err(|e| format!("Migration v4 commit failed: {e}"))?;
    }

    // Schema v5 migration: compound index for chronological skill reader queries
    let user_ver_v5: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap_or(0);
    if user_ver_v5 < 5 {
        let mig5_tx = conn.transaction().map_err(|e| format!("Migration v5 tx failed: {e}"))?;
        mig5_tx
            .execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_logs_sess_kind_ts
                   ON activity_logs(session_id, kind, ts ASC, id ASC);
                 PRAGMA user_version = 5;",
            )
            .map_err(|e| format!("Migration v5 DDL failed: {e}"))?;
        mig5_tx.commit().map_err(|e| format!("Migration v5 commit failed: {e}"))?;
    }

    // Schema v6 migration: per-agent provider column + partial index on activity_logs
    let user_ver_v6: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap_or(0);
    if user_ver_v6 < 6 {
        let has_prov = has_column(&conn, "activity_logs", "provider");
        let mig6_tx = conn.transaction().map_err(|e| format!("Migration v6 tx failed: {e}"))?;
        if !has_prov {
            mig6_tx
                .execute_batch("ALTER TABLE activity_logs ADD COLUMN provider TEXT NOT NULL DEFAULT '';")
                .map_err(|e| format!("Alter activity_logs provider failed: {e}"))?;
        }
        mig6_tx
            .execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_logs_provider_ts
                   ON activity_logs(provider, ts DESC, id DESC)
                   WHERE provider != '';
                 PRAGMA user_version = 6;",
            )
            .map_err(|e| format!("Migration v6 DDL failed: {e}"))?;
        mig6_tx.commit().map_err(|e| format!("Migration v6 commit failed: {e}"))?;
    }

    // Retention cleanup (90 days)
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let cutoff_ms = now_ms - RETENTION_DAYS * 86_400_000;
    let _ = conn.execute("DELETE FROM usage_events WHERE ts < ?1", params![cutoff_ms]);
    let _ = conn.execute("DELETE FROM activity_logs WHERE ts < ?1", params![cutoff_ms]);
    let _ = conn.execute("DELETE FROM commands WHERE started_at < ?1", params![cutoff_ms]);
    let av: i64 = conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0)).unwrap_or(0);
    if av != 2 {
        let _ = conn.execute_batch("PRAGMA auto_vacuum=INCREMENTAL; VACUUM;");
    }
    let _ = conn.execute_batch("PRAGMA incremental_vacuum(200);");

    Ok(conn)
}

fn load_cache_from_db(conn: &Connection) -> RollupCache {
    load_cache_from_db_for_day(conn, None)
}

fn load_cache_from_db_for_day(conn: &Connection, today_override: Option<&str>) -> RollupCache {
    let (utc_today, utc_month) = today_utc_strings();
    let (today_day, month_prefix) = match today_override.filter(|d| d.len() == 10 && d.is_ascii()) {
        Some(td) => (td.to_string(), td[..7].to_string()),
        None => (utc_today, utc_month),
    };
    let mut cache = RollupCache {
        today_day: today_day.clone(),
        month_prefix: month_prefix.clone(),
        ..Default::default()
    };

    if let Ok(mut stmt) = conn.prepare(
        "SELECT day, project, SUM(tokens_in), SUM(tokens_out), SUM(cache_write), SUM(cache_read), SUM(cost_usd)
         FROM daily_rollups
         WHERE substr(day, 1, 7) = ?1
         GROUP BY day, project",
    ) {
        if let Ok(rows) = stmt.query_map(params![month_prefix], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u64,
                r.get::<_, i64>(3)? as u64,
                r.get::<_, i64>(4)? as u64,
                r.get::<_, i64>(5)? as u64,
                r.get::<_, f64>(6)?,
            ))
        }) {
            for row in rows.flatten() {
                let (day, proj, ti, to, cw, cr, cost) = row;
                cache.month.tokens_in += ti;
                cache.month.tokens_out += to;
                cache.month.cache_write += cw;
                cache.month.cache_read += cr;
                cache.month.cost_usd += cost;
                if day == today_day {
                    cache.today.tokens_in += ti;
                    cache.today.tokens_out += to;
                    cache.today.cache_write += cw;
                    cache.today.cache_read += cr;
                    cache.today.cost_usd += cost;
                }
                let entry = cache.by_project.entry(proj).or_default();
                entry.tokens_in += ti;
                entry.tokens_out += to;
                entry.cache_write += cw;
                entry.cache_read += cr;
                entry.cost_usd += cost;
            }
        }
    }
    cache
}

fn flush_batch(
    conn: &mut Connection,
    batch: &mut Vec<WriteCmd>,
    cache_arc: &Arc<Mutex<RollupCache>>,
) {
    if batch.is_empty() {
        return;
    }
    let Ok(tx) = conn.transaction() else {
        batch.clear();
        return;
    };

    let mut needs_cache_reload = false;
    for cmd in batch.drain(..) {
        match cmd {
            WriteCmd::Usage(u) => {
                let cw_total = u.cache_write_5m + u.cache_write_1h;
                let cost_res = {
                    let mut c = calculate_cost(
                        &u.model,
                        u.tokens_in,
                        u.tokens_out,
                        u.cache_write_5m,
                        u.cache_write_1h,
                        u.cache_read,
                        u.custom_rates.as_ref(),
                    );
                    if let Some(ov) = u.cost_usd_override {
                        c.cost_usd = ov;
                    }
                    c
                };

                // Check previous row for idempotent delta on daily_rollups
                let prev: Option<(u64, u64, u64, u64, f64)> = tx
                    .query_row(
                        "SELECT tokens_in, tokens_out, cache_write, cache_read, cost_usd
                         FROM usage_events WHERE session_id=?1 AND request_id=?2 AND message_id=?3",
                        params![u.session_id, u.request_id, u.message_id],
                        |r| {
                            Ok((
                                r.get::<_, i64>(0)? as u64,
                                r.get::<_, i64>(1)? as u64,
                                r.get::<_, i64>(2)? as u64,
                                r.get::<_, i64>(3)? as u64,
                                r.get::<_, f64>(4)?,
                            ))
                        },
                    )
                    .ok();

                let _ = tx.execute(
                    "INSERT INTO sessions(id, project, started_at) VALUES(?1, ?2, ?3)
                     ON CONFLICT(id) DO NOTHING",
                    params![u.session_id, u.project, u.ts],
                );

                let _ = tx.execute(
                    "INSERT INTO usage_events(
                       session_id, request_id, message_id, project, model, day, ts,
                       tokens_in, tokens_out, cache_write, cache_read, cost_usd, pricing_version
                     ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
                     ON CONFLICT(session_id, request_id, message_id) DO UPDATE SET
                       tokens_in=excluded.tokens_in,
                       tokens_out=excluded.tokens_out,
                       cache_write=excluded.cache_write,
                       cache_read=excluded.cache_read,
                       cost_usd=excluded.cost_usd,
                       ts=excluded.ts",
                    params![
                        u.session_id,
                        u.request_id,
                        u.message_id,
                        u.project,
                        u.model,
                        u.day,
                        u.ts,
                        u.tokens_in as i64,
                        u.tokens_out as i64,
                        cw_total as i64,
                        u.cache_read as i64,
                        cost_res.cost_usd,
                        cost_res.pricing_version
                    ],
                );

                let (p_in, p_out, p_cw, p_cr, p_cost) = prev.unwrap_or((0, 0, 0, 0, 0.0));
                let d_in = (u.tokens_in as i64).saturating_sub(p_in as i64);
                let d_out = (u.tokens_out as i64).saturating_sub(p_out as i64);
                let d_cw = (cw_total as i64).saturating_sub(p_cw as i64);
                let d_cr = (u.cache_read as i64).saturating_sub(p_cr as i64);
                let d_cost = cost_res.cost_usd - p_cost;

                let _ = tx.execute(
                    "INSERT INTO daily_rollups(day, project, model, tokens_in, tokens_out, cache_write, cache_read, cost_usd)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
                     ON CONFLICT(day, project, model) DO UPDATE SET
                       tokens_in = MAX(0, tokens_in + ?4),
                       tokens_out = MAX(0, tokens_out + ?5),
                       cache_write = MAX(0, cache_write + ?6),
                       cache_read = MAX(0, cache_read + ?7),
                       cost_usd = MAX(0.0, cost_usd + ?8)",
                    params![u.day, u.project, u.model, d_in, d_out, d_cw, d_cr, d_cost],
                );
                needs_cache_reload = true;
            }
            WriteCmd::Log(l) => {
                let clean_payload = redact_payload(&l.payload);
                let clean_detail = redact_preview(&l.detail, 2048, false);
                let clean_title = redact_preview(&l.title, 256, false);
                let _ = tx.execute(
                    "INSERT INTO activity_logs(
                       session_id, project, kind, day, ts, payload,
                       agent_id, agent_role, agent_color, title, detail, provider
                     ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        l.session_id,
                        l.project,
                        l.kind,
                        l.day,
                        l.ts,
                        clean_payload,
                        l.agent_id,
                        l.agent_role,
                        l.agent_color,
                        clean_title,
                        clean_detail,
                        l.provider
                    ],
                );
            }
            WriteCmd::Agent(a) => {
                let clean_thinking = redact_preview(&a.last_thinking, 200, false);
                let _ = tx.execute(
                    "INSERT INTO agents(
                       id, project, role, type_name, provider, model, color, is_main, status,
                       started_at, updated_at, turns, files_touched, input_tokens, output_tokens,
                       cache_read_tokens, last_thinking, session_id
                     ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)
                     ON CONFLICT(id) DO UPDATE SET
                       session_id=CASE WHEN excluded.session_id != '' THEN excluded.session_id ELSE agents.session_id END,
                       project=excluded.project,
                       role=excluded.role,
                       type_name=excluded.type_name,
                       provider=excluded.provider,
                       model=excluded.model,
                       color=excluded.color,
                       status=excluded.status,
                       updated_at=excluded.updated_at,
                       turns=MAX(agents.turns, excluded.turns),
                       files_touched=MAX(agents.files_touched, excluded.files_touched),
                       input_tokens=MAX(agents.input_tokens, excluded.input_tokens),
                       output_tokens=MAX(agents.output_tokens, excluded.output_tokens),
                       cache_read_tokens=MAX(agents.cache_read_tokens, excluded.cache_read_tokens),
                       last_thinking=CASE WHEN excluded.last_thinking != '' THEN excluded.last_thinking ELSE agents.last_thinking END",
                    params![
                        a.id,
                        a.project,
                        a.role,
                        a.type_name,
                        a.provider,
                        a.model,
                        a.color,
                        if a.is_main { 1 } else { 0 },
                        a.status,
                        a.started_at,
                        a.updated_at,
                        a.turns as i64,
                        a.files_touched as i64,
                        a.input_tokens as i64,
                        a.output_tokens as i64,
                        a.cache_read_tokens as i64,
                        clean_thinking,
                        a.session_id
                    ],
                );
            }
            WriteCmd::Command(c) => {
                let clean_cmd = redact_preview(&c.command_line, 1024, false);
                let clean_out = redact_preview(&c.output_preview, 512, true);
                let _ = tx.execute(
                    "INSERT INTO commands(
                       id, session_id, agent_id, project, command_line, tool_summary,
                       status, exit_code, output_preview, started_at, finished_at
                     ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
                     ON CONFLICT(id) DO UPDATE SET
                       status=excluded.status,
                       exit_code=excluded.exit_code,
                       output_preview=CASE WHEN excluded.output_preview != '' THEN excluded.output_preview ELSE commands.output_preview END,
                       finished_at=COALESCE(excluded.finished_at, commands.finished_at)",
                    params![
                        c.id,
                        c.session_id,
                        c.agent_id,
                        c.project,
                        clean_cmd,
                        c.tool_summary,
                        c.status,
                        c.exit_code,
                        clean_out,
                        c.started_at,
                        c.finished_at
                    ],
                );
            }
            WriteCmd::Flush(_) | WriteCmd::Shutdown(_) => {}
        }
    }

    if tx.commit().is_ok() && needs_cache_reload {
        let fresh = load_cache_from_db(conn);
        if let Ok(mut c) = cache_arc.lock() {
            *c = fresh;
        }
    }
}

fn spawn_writer(mut conn: Connection, rx: Receiver<WriteCmd>, cache_arc: Arc<Mutex<RollupCache>>) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let ticker = tick(Duration::from_millis(500));
        let mut batch: Vec<WriteCmd> = Vec::with_capacity(50);
        let mut tick_count: u32 = 0;

        loop {
            select! {
                recv(rx) -> msg => {
                    match msg {
                        Ok(WriteCmd::Flush(ack)) => {
                            flush_batch(&mut conn, &mut batch, &cache_arc);
                            let _ = ack.send(());
                        }
                        Ok(WriteCmd::Shutdown(ack)) => {
                            flush_batch(&mut conn, &mut batch, &cache_arc);
                            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                            let _ = ack.send(());
                            break;
                        }
                        Ok(cmd) => {
                            batch.push(cmd);
                            if batch.len() >= 50 {
                                flush_batch(&mut conn, &mut batch, &cache_arc);
                            }
                        }
                        Err(_) => {
                            flush_batch(&mut conn, &mut batch, &cache_arc);
                            break;
                        }
                    }
                }
                recv(ticker) -> _ => {
                    if !batch.is_empty() {
                        flush_batch(&mut conn, &mut batch, &cache_arc);
                    }
                    tick_count += 1;
                    // PASSIVE WAL checkpoint every ~5 minutes (600 * 500ms)
                    if tick_count % 600 == 0 {
                        let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
                    }
                    // Incremental vacuum every ~30 minutes (3600 * 500ms)
                    if tick_count % 3600 == 0 {
                        let _ = conn.execute_batch("PRAGMA incremental_vacuum(500);");
                        tick_count = 0;
                    }
                }
            }
        }
    })
}

impl DbHandle {
    pub fn open(data_dir: &Path) -> Result<Self, String> {
        let conn = open_connection(data_dir)?;
        let initial_cache = load_cache_from_db(&conn);
        let cache = Arc::new(Mutex::new(initial_cache));
        let (tx, rx) = bounded::<WriteCmd>(2048);
        let worker = spawn_writer(conn, rx, Arc::clone(&cache));
        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            tx,
            cache,
            worker: Some(worker),
        })
    }

    pub fn record_usage(&self, input: UsageInput) -> Result<(), String> {
        self.tx.try_send(WriteCmd::Usage(input)).map_err(|e| format!("DB queue full: {e}"))
    }

    pub fn record_log(&self, input: LogInput) -> Result<(), String> {
        self.tx.try_send(WriteCmd::Log(input)).map_err(|e| format!("DB queue full: {e}"))
    }

    pub fn upsert_agent(&self, input: AgentInput) -> Result<(), String> {
        self.tx.try_send(WriteCmd::Agent(input)).map_err(|e| format!("DB queue full: {e}"))
    }

    pub fn upsert_command(&self, input: CommandInput) -> Result<(), String> {
        self.tx.try_send(WriteCmd::Command(input)).map_err(|e| format!("DB queue full: {e}"))
    }

    pub fn flush(&self) {
        let (ack_tx, ack_rx) = bounded(1);
        if self.tx.send(WriteCmd::Flush(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_secs(3));
        }
    }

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
                if let Ok(conn) = Connection::open(self.data_dir.join("ale.db")) {
                    let _ = conn.execute_batch("PRAGMA busy_timeout=5000;");
                    let fresh = load_cache_from_db_for_day(&conn, Some(td));
                    let mut c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
                    *c = fresh;
                }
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

    pub fn query_logs(
        &self,
        project: Option<&str>,
        session: Option<&str>,
        query: Option<&str>,
        cursor: Option<(i64, i64)>,
        limit: usize,
    ) -> Result<ActivityLogsPage, String> {
        self.flush();
        let conn = Connection::open(self.data_dir.join("ale.db")).map_err(|e| e.to_string())?;
        let _ = conn.execute_batch("PRAGMA busy_timeout=5000;");
        query_logs_on_conn(&conn, project, session, query, None, cursor, limit, None, None, false)
    }

    /// Most recently updated conversation (`session_id`) of a project, ignoring legacy rows without one.
    pub fn query_latest_session(&self, project: &str) -> Result<Option<String>, String> {
        self.flush();
        let conn = Connection::open(self.data_dir.join("ale.db")).map_err(|e| e.to_string())?;
        let _ = conn.execute_batch("PRAGMA busy_timeout=5000;");
        query_latest_session_on_conn(&conn, project)
    }

    pub fn query_agents(
        &self,
        project: Option<&str>,
        session: Option<&str>,
        limit: usize,
    ) -> Result<Vec<AgentRow>, String> {
        self.flush();
        let conn = Connection::open(self.data_dir.join("ale.db")).map_err(|e| e.to_string())?;
        let _ = conn.execute_batch("PRAGMA busy_timeout=5000;");
        query_agents_on_conn(&conn, project, session, limit)
    }

    pub fn query_commands(
        &self,
        project: Option<&str>,
        session: Option<&str>,
        limit: usize,
    ) -> Result<Vec<CommandRow>, String> {
        self.flush();
        let conn = Connection::open(self.data_dir.join("ale.db")).map_err(|e| e.to_string())?;
        let _ = conn.execute_batch("PRAGMA busy_timeout=5000;");
        query_commands_on_conn(&conn, project, session, None, false, limit)
    }
    pub fn shutdown(&mut self) {
        let (ack_tx, ack_rx) = bounded(1);
        if self.tx.send(WriteCmd::Shutdown(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_secs(3));
        }
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}

impl Drop for DbHandle {
    fn drop(&mut self) {
        if self.worker.is_some() {
            self.shutdown();
        }
    }
}

pub fn switch_data_dir(
    current: &mut Option<DbHandle>,
    new_dir: &Path,
    migrate: bool,
) -> Result<(), String> {
    // Pre-flight check on new_dir before touching current DB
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
            let src_db = src_dir.join("ale.db");
            let dst_db = new_dir.join("ale.db");
            if src_db.exists() && src_db != dst_db {
                if let Err(e) = fs::copy(&src_db, &dst_db) {
                    // Rollback to old_dir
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

/// Builds a lowercase `%term%` LIKE pattern with `\`, `%` and `_` escaped; empty when there is no term.
fn like_pattern(query: Option<&str>) -> String {
    let q = query.map(str::trim).unwrap_or("");
    if q.is_empty() {
        return String::new();
    }
    let escaped = q.to_lowercase().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    format!("%{escaped}%")
}

fn query_latest_session_on_conn(conn: &Connection, project: &str) -> Result<Option<String>, String> {
    if project.is_empty() || !has_column(conn, "agents", "session_id") {
        return Ok(None);
    }
    let mut stmt = conn
        .prepare(
            "SELECT session_id FROM agents
             WHERE project = ?1 AND session_id != ''
             ORDER BY updated_at DESC, id LIMIT 1",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![project]).map_err(|e| e.to_string())?;
    match rows.next().map_err(|e| e.to_string())? {
        Some(r) => Ok(Some(r.get::<_, String>(0).map_err(|e| e.to_string())?)),
        None => Ok(None),
    }
}

fn provider_sql_matches(raw: &str) -> Vec<String> {
    let norm = raw.trim().to_lowercase();
    match norm.as_str() {
        "agy" | "antigravity" => vec!["antigravity".to_string(), "agy".to_string()],
        "claude" | "claude-code" => vec!["claude-code".to_string(), "claude".to_string()],
        _ => vec![norm],
    }
}

/// Shared by the RPC (`query_logs`) and the CLI (`query --kind timeline|skill`).
#[allow(clippy::too_many_arguments)]
fn query_logs_on_conn(
    conn: &Connection,
    project: Option<&str>,
    session: Option<&str>,
    query: Option<&str>,
    since_ms: Option<i64>,
    cursor: Option<(i64, i64)>,
    limit: usize,
    kinds: Option<&[&str]>,
    provider: Option<&str>,
    asc: bool,
) -> Result<ActivityLogsPage, String> {
    let lim = limit.clamp(1, 500) as i64;
    let proj = project.filter(|p| !p.is_empty()).unwrap_or("");
    let sess = session.filter(|s| !s.is_empty()).unwrap_or("");
    let pattern = like_pattern(query);
    let min_ts = since_ms.unwrap_or(0);
    let (c_ts, c_id) = cursor.unwrap_or(if asc { (0, 0) } else { (i64::MAX, i64::MAX) });
    let has_prov_col = has_column(conn, "activity_logs", "provider");
    let prov = provider.map(str::trim).filter(|p| !p.is_empty());
    if prov.is_some() && !has_prov_col {
        return Ok(ActivityLogsPage { rows: Vec::new(), next_cursor: None });
    }

    let mut bind_vals: Vec<SqlValue> = vec![
        SqlValue::from(proj.to_string()),
        SqlValue::from(sess.to_string()),
        SqlValue::from(min_ts),
        SqlValue::from(c_ts),
        SqlValue::from(c_id),
        SqlValue::from(pattern),
    ];

    let cursor_cmp = if asc {
        "(ts > ?4 OR (ts = ?4 AND id > ?5))"
    } else {
        "(ts < ?4 OR (ts = ?4 AND id < ?5))"
    };
    let order_by = if asc { "ts ASC, id ASC" } else { "ts DESC, id DESC" };

    let mut extra_clauses = String::new();
    if let Some(ks) = kinds {
        let non_empty: Vec<&str> = ks.iter().copied().filter(|k| !k.trim().is_empty()).collect();
        if !non_empty.is_empty() {
            let mut placeholders = Vec::with_capacity(non_empty.len());
            for k in non_empty {
                bind_vals.push(SqlValue::from(k.trim().to_string()));
                placeholders.push(format!("?{}", bind_vals.len()));
            }
            extra_clauses.push_str(&format!(" AND kind IN ({})", placeholders.join(",")));
        }
    }
    if let Some(p_raw) = prov {
        let alts = provider_sql_matches(p_raw);
        let mut placeholders = Vec::with_capacity(alts.len());
        for alt in alts {
            bind_vals.push(SqlValue::from(alt));
            placeholders.push(format!("?{}", bind_vals.len()));
        }
        extra_clauses.push_str(&format!(" AND provider IN ({})", placeholders.join(",")));
    }

    bind_vals.push(SqlValue::from(lim));
    let lim_idx = bind_vals.len();
    let prov_expr = if has_prov_col { "provider" } else { "''" };

    let sql = format!(
        r#"SELECT id, session_id, project, kind, day, ts, payload, agent_id, agent_role, agent_color, title, detail, {prov_expr}
           FROM activity_logs
           WHERE (?1 = '' OR project = ?1)
             AND (?2 = '' OR session_id = ?2)
             AND ts >= ?3
             AND {cursor_cmp}
             AND (?6 = ''
                  OR LOWER(title) LIKE ?6 ESCAPE '\'
                  OR LOWER(detail) LIKE ?6 ESCAPE '\'
                  OR LOWER(payload) LIKE ?6 ESCAPE '\'
                  OR LOWER(agent_role) LIKE ?6 ESCAPE '\')
             {extra_clauses}
           ORDER BY {order_by}
           LIMIT ?{lim_idx}"#
    );

    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let iter = stmt
        .query_map(params_from_iter(bind_vals), |r| {
            Ok(ActivityLogRow {
                id: r.get(0)?,
                session_id: r.get(1)?,
                project: r.get(2)?,
                kind: r.get(3)?,
                day: r.get(4)?,
                ts: r.get(5)?,
                payload: r.get(6)?,
                agent_id: r.get(7)?,
                agent_role: r.get(8)?,
                agent_color: r.get(9)?,
                title: r.get(10)?,
                detail: r.get(11)?,
                provider: r.get(12)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let rows: Vec<ActivityLogRow> = iter.flatten().collect();
    let next_cursor = if rows.len() as i64 == lim {
        rows.last().map(|r| (r.ts, r.id))
    } else {
        None
    };
    Ok(ActivityLogsPage { rows, next_cursor })
}
fn query_agents_on_conn(
    conn: &Connection,
    project: Option<&str>,
    session: Option<&str>,
    limit: usize,
) -> Result<Vec<AgentRow>, String> {
    let lim = limit.clamp(1, 200) as i64;
    let proj = project.filter(|p| !p.is_empty()).unwrap_or("");
    let sess = session.filter(|s| !s.is_empty()).unwrap_or("");
    let has_session = has_column(conn, "agents", "session_id");
    if !sess.is_empty() && !has_session {
        return Ok(Vec::new());
    }
    let sess_expr = if has_session { "session_id" } else { "''" };
    let sql = format!(
        "SELECT id, project, {sess_expr}, role, type_name, provider, model, color, is_main, status,
                started_at, updated_at, turns, files_touched, input_tokens, output_tokens,
                cache_read_tokens, last_thinking
         FROM agents
         WHERE (?1 = '' OR project = ?1) AND (?2 = '' OR {sess_expr} = ?2)
         ORDER BY updated_at DESC, id LIMIT ?3"
    );
    let mut out = Vec::new();
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![proj, sess, lim], |r| {
            Ok(AgentRow {
                id: r.get(0)?,
                project: r.get(1)?,
                session_id: r.get(2)?,
                role: r.get(3)?,
                type_name: r.get(4)?,
                provider: r.get(5)?,
                model: r.get(6)?,
                color: r.get(7)?,
                is_main: r.get::<_, i64>(8)? != 0,
                status: r.get(9)?,
                started_at: r.get(10)?,
                updated_at: r.get(11)?,
                turns: r.get::<_, i64>(12)? as u64,
                files_touched: r.get::<_, i64>(13)? as u64,
                input_tokens: r.get::<_, i64>(14)? as u64,
                output_tokens: r.get::<_, i64>(15)? as u64,
                cache_read_tokens: r.get::<_, i64>(16)? as u64,
                last_thinking: r.get(17)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for r in rows.flatten() {
        out.push(r);
    }
    Ok(out)
}

fn query_commands_on_conn(
    conn: &Connection,
    project: Option<&str>,
    session: Option<&str>,
    since_ms: Option<i64>,
    asc: bool,
    limit: usize,
) -> Result<Vec<CommandRow>, String> {
    let lim = limit.clamp(1, 500) as i64;
    let min_ts = since_ms.unwrap_or(0);
    let proj = project.filter(|p| !p.is_empty()).unwrap_or("");
    let sess = session.filter(|s| !s.is_empty()).unwrap_or("");
    let order_by = if asc {
        "started_at ASC, id ASC"
    } else {
        "started_at DESC, id DESC"
    };
    let sql = format!(
        "SELECT id, session_id, agent_id, project, command_line, tool_summary,
                status, exit_code, output_preview, started_at, finished_at
         FROM commands
         WHERE (?1 = '' OR project = ?1) AND (?2 = '' OR session_id = ?2) AND started_at >= ?3
         ORDER BY {order_by} LIMIT ?4"
    );
    let mut out = Vec::new();
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![proj, sess, min_ts, lim], |r| {
            Ok(CommandRow {
                id: r.get(0)?,
                session_id: r.get(1)?,
                agent_id: r.get(2)?,
                project: r.get(3)?,
                command_line: r.get(4)?,
                tool_summary: r.get(5)?,
                status: r.get(6)?,
                exit_code: r.get(7)?,
                output_preview: r.get(8)?,
                started_at: r.get(9)?,
                finished_at: r.get(10)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for r in rows.flatten() {
        out.push(r);
    }
    Ok(out)
}

#[derive(Debug, Clone, Default)]
pub struct CliQueryOpts<'a> {
    pub project: Option<&'a str>,
    pub session: Option<&'a str>,
    pub since_ms: Option<i64>,
    pub limit: usize,
    pub mode: Option<&'a str>,
    pub kinds: Option<&'a [String]>,
    pub provider: Option<&'a str>,
    pub cursor: Option<(i64, i64)>,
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
    let db_path = data_dir.join("ale.db");
    if !db_path.exists() {
        return Ok(json!({ "ok": true, "kind": kind, "rows": [], "truncated": false }));
    }
    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("Failed to open ale.db read-only: {e}"))?;
    let _ = conn.execute_batch("PRAGMA busy_timeout=2000; PRAGMA query_only=ON;");
    let lim = opts.limit.clamp(1, 500);
    let project = opts.project;
    let session = opts.session;
    let since_ms = opts.since_ms;
    let provider = opts.provider;

    match kind {
        "commands" => {
            let rows = query_commands_on_conn(&conn, project, session, since_ms, false, lim)?;
            let truncated = rows.len() == lim;
            Ok(json!({ "ok": true, "kind": "commands", "rows": rows, "truncated": truncated }))
        }
        "agents" => {
            let rows = query_agents_on_conn(&conn, project, session, lim)?;
            let truncated = rows.len() == lim;
            Ok(json!({ "ok": true, "kind": "agents", "rows": rows, "truncated": truncated }))
        }
        "timeline" => {
            let kind_refs: Option<Vec<&str>> = opts
                .kinds
                .map(|ks| ks.iter().map(|s| s.as_str()).collect());
            let page = query_logs_on_conn(
                &conn,
                project,
                session,
                None,
                since_ms,
                opts.cursor,
                lim,
                kind_refs.as_deref(),
                provider,
                false,
            )?;
            let truncated = page.rows.len() == lim;
            Ok(json!({
                "ok": true,
                "kind": "timeline",
                "rows": page.rows,
                "nextCursor": page.next_cursor,
                "truncated": truncated
            }))
        }
        "skill" => {
            let mode = opts.mode.unwrap_or("fast");
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            let cutoff = if mode.eq_ignore_ascii_case("ultra") {
                since_ms
            } else {
                Some(since_ms.unwrap_or(now - 3 * 86_400_000))
            };
            let custom_kinds: Vec<&str> = opts
                .kinds
                .map(|ks| ks.iter().map(|s| s.as_str()).filter(|s| !s.trim().is_empty()).collect())
                .unwrap_or_default();
            let default_kinds = ["thinking", "file", "tool"];
            let active_kinds: &[&str] = if custom_kinds.is_empty() {
                &default_kinds
            } else {
                &custom_kinds
            };
            let log_page = query_logs_on_conn(
                &conn,
                project,
                session,
                None,
                cutoff,
                opts.cursor,
                lim,
                Some(active_kinds),
                provider,
                true,
            )?;
            let include_cmds = provider.map(str::trim).filter(|p| !p.is_empty()).is_none();
            let cmd_since = opts
                .cursor
                .map(|(c_ts, _)| c_ts.saturating_add(1))
                .or(cutoff);
            let cmd_rows = if include_cmds {
                query_commands_on_conn(&conn, project, session, cmd_since, true, lim)?
            } else {
                Vec::new()
            };
            let max_cmd_ts = if log_page.rows.len() == lim {
                log_page.rows.last().map(|r| r.ts)
            } else {
                None
            };

            let mut items: Vec<(i64, u8, i64, serde_json::Value)> =
                Vec::with_capacity(log_page.rows.len() + cmd_rows.len());
            for row in &log_page.rows {
                let mut val = serde_json::to_value(row).unwrap_or_default();
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("rowType".into(), json!("log"));
                }
                items.push((row.ts, 0, row.id, val));
            }
            let cmd_len = cmd_rows.len();
            for cmd in cmd_rows {
                if let Some(cap_ts) = max_cmd_ts {
                    if cmd.started_at > cap_ts {
                        continue;
                    }
                }
                let ts = cmd.started_at;
                let mut val = serde_json::to_value(&cmd).unwrap_or_default();
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("rowType".into(), json!("command"));
                }
                items.push((ts, 1, 0, val));
            }
            items.sort_by_key(|(ts, ord, id, _)| (*ts, *ord, *id));
            let merged: Vec<serde_json::Value> = items.into_iter().map(|(_, _, _, v)| v).collect();
            let truncated = log_page.rows.len() == lim || cmd_len == lim;
            Ok(json!({
                "ok": true,
                "kind": "skill",
                "mode": mode,
                "rows": merged,
                "nextCursor": log_page.next_cursor,
                "truncated": truncated
            }))
        }        "summary" => {
            if let Some(sess) = session.filter(|s| !s.is_empty()) {
                let mut stmt = conn
                    .prepare(
                        "SELECT day, SUM(tokens_in), SUM(tokens_out), SUM(cache_write), SUM(cache_read), SUM(cost_usd)
                         FROM usage_events WHERE session_id = ?1 GROUP BY day ORDER BY day DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let mut total = RollupBucket::default();
                let mut by_day: HashMap<String, RollupBucket> = HashMap::new();
                let rows = stmt
                    .query_map(params![sess], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)? as u64,
                            r.get::<_, i64>(2)? as u64,
                            r.get::<_, i64>(3)? as u64,
                            r.get::<_, i64>(4)? as u64,
                            r.get::<_, f64>(5)?,
                        ))
                    })
                    .map_err(|e| e.to_string())?;
                for (day, ti, to, cw, cr, cost) in rows.flatten() {
                    total.tokens_in += ti;
                    total.tokens_out += to;
                    total.cache_write += cw;
                    total.cache_read += cr;
                    total.cost_usd += cost;
                    by_day.insert(
                        day,
                        RollupBucket { tokens_in: ti, tokens_out: to, cache_write: cw, cache_read: cr, cost_usd: cost },
                    );
                }
                return Ok(json!({
                    "ok": true,
                    "kind": "summary",
                    "sessionId": sess,
                    "total": total,
                    "byDay": by_day
                }));
            }
            let cache = load_cache_from_db(&conn);
            Ok(json!({
                "ok": true,
                "kind": "summary",
                "todayDay": cache.today_day,
                "monthPrefix": cache.month_prefix,
                "today": cache.today,
                "month": cache.month,
                "byProject": cache.by_project
            }))
        }
        other => Err(format!("Unsupported --kind: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idempotent_usage_and_cursor_pagination_and_switch() {
        let base = std::env::temp_dir().join(format!("ale-core-db-{}", std::process::id()));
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
        db.as_ref().unwrap().record_usage(usage).unwrap(); // duplicate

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
                })
                .unwrap();
        }

        db.as_ref().unwrap().upsert_agent(AgentInput {
            id: "ag1".into(),
            project: "projA".into(),
            session_id: "root-1".into(),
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
            last_thinking: "thinking...".into(),
        }).unwrap();

        db.as_ref().unwrap().upsert_command(CommandInput {
            id: "cmd1".into(),
            session_id: "s1".into(),
            agent_id: "ag1".into(),
            project: "projA".into(),
            command_line: "cargo test --token secret12345".into(),
            tool_summary: "Run tests".into(),
            status: "done".into(),
            exit_code: Some(0),
            output_preview: "ok".into(),
            started_at: 1001,
            finished_at: Some(1002),
        }).unwrap();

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
    fn latest_session_and_escaped_search() {
        let base = std::env::temp_dir().join(format!("ale-core-search-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).unwrap();
        let (today, _) = today_utc_strings();

        let agent = |id: &str, project: &str, sess: &str, upd: i64| AgentInput {
            id: id.into(),
            project: project.into(),
            session_id: sess.into(),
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
        let scoped = db.query_logs(Some("projA"), Some("s-old"), None, None, 10).unwrap();
        assert_eq!(scoped.rows.len(), 1);
        let other_project = db.query_logs(Some("projB"), None, Some("plain"), None, 10).unwrap();
        assert_eq!(other_project.rows.len(), 0);

        drop(db);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn schema_v5_v6_migrations_and_storage_caps() {
        let base = std::env::temp_dir().join(format!("ale-core-v56-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).unwrap();

        let big_cmd = "x".repeat(1500);
        let big_out = "y".repeat(900);
        db.upsert_command(CommandInput {
            id: "c-cap".into(),
            session_id: "s-cap".into(),
            agent_id: "a1".into(),
            project: "p1".into(),
            command_line: big_cmd,
            tool_summary: "cap".into(),
            status: "done".into(),
            exit_code: Some(0),
            output_preview: big_out,
            started_at: 5000,
            finished_at: Some(5001),
        })
        .unwrap();

        let cmds = db.query_commands(Some("p1"), Some("s-cap"), 10).unwrap();
        assert_eq!(cmds.len(), 1);
        assert!(cmds[0].command_line.len() <= 1024);
        assert!(cmds[0].output_preview.len() <= 512);
        drop(db);

        let conn = Connection::open(base.join("ale.db")).unwrap();
        let ver: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert!(ver >= 6);
        assert!(has_column(&conn, "activity_logs", "provider"));
        let idx1: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_logs_sess_kind_ts'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let idx2: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_logs_provider_ts'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx1, 1);
        assert_eq!(idx2, 1);
        drop(conn);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn skill_reader_fast_ultra_and_provider_filter() {
        let base = std::env::temp_dir().join(format!("ale-core-skill-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let db = DbHandle::open(&base).unwrap();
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
}

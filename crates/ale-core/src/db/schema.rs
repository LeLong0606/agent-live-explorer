use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use redb::{Database, ReadableTable, TableDefinition};
use serde::{Deserialize, Serialize};
use tantivy::schema::{
    Field, IndexRecordOption, Schema, TextFieldIndexing, TextOptions, FAST, INDEXED, STORED, STRING,
};
use tantivy::tokenizer::{AsciiFoldingFilter, LowerCaser, RemoveLongFilter, SimpleTokenizer, TextAnalyzer};
use tantivy::Index;

pub const RETENTION_DAYS: i64 = 90;
pub const SCHEMA_VERSION: u64 = 1;
pub const ALE_ANALYZER_NAME: &str = "ale_text";

// Metadata & counters
pub const META_TABLE: TableDefinition<&str, u64> = TableDefinition::new("meta");

// Primary document tables
pub const SESSIONS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("sessions");
pub const AGENTS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("agents");
pub const TURNS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("turns");
pub const COMMANDS_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("commands");
pub const FILES_TABLE: TableDefinition<&str, &[u8]> = TableDefinition::new("file_nodes");
pub const LOGS_TABLE: TableDefinition<(i64, i64), &[u8]> = TableDefinition::new("activity_logs");
pub const AGENT_LATEST_TURN_TABLE: TableDefinition<&str, &str> =
    TableDefinition::new("agent_latest_turn");

// Usage & rollup tables
pub const USAGE_EVENTS_TABLE: TableDefinition<(&str, &str, &str), &[u8]> =
    TableDefinition::new("usage_events");
pub const DAILY_ROLLUPS_TABLE: TableDefinition<(&str, &str, &str), &[u8]> =
    TableDefinition::new("daily_rollups");

// Bidirectional graph edge adjacency tables: (from, edge_type, to) and (to, edge_type, from)
pub const EDGES_OUT_TABLE: TableDefinition<(&str, &str, &str), &[u8]> =
    TableDefinition::new("edges_out");
pub const EDGES_IN_TABLE: TableDefinition<(&str, &str, &str), &[u8]> =
    TableDefinition::new("edges_in");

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
    pub custom_rates: Option<HashMap<String, crate::pricing::CustomRateOverride>>,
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
    #[serde(default)]
    pub rel_path: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub step_key: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInput {
    pub id: String,
    pub project: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub parent_agent_id: Option<String>,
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
    pub cache_write_5m_tokens: u64,
    #[serde(default)]
    pub cache_write_1h_tokens: u64,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default)]
    pub last_thinking: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRow {
    pub id: String,
    pub project: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_agent_id: Option<String>,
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
    #[serde(default)]
    pub cache_write_5m_tokens: u64,
    #[serde(default)]
    pub cache_write_1h_tokens: u64,
    #[serde(default)]
    pub cost_usd: f64,
    pub last_thinking: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInput {
    pub id: String,
    pub session_id: String,
    pub agent_id: String,
    pub project: String,
    #[serde(default)]
    pub provider: String,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRow {
    pub id: String,
    pub session_id: String,
    pub agent_id: String,
    pub project: String,
    #[serde(default)]
    pub provider: String,
    pub command_line: String,
    pub tool_summary: String,
    pub status: String,
    pub exit_code: Option<i64>,
    pub output_preview: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollupBucket {
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub data_dir: String,
    pub today_day: String,
    pub month_prefix: String,
    pub today: RollupBucket,
    pub month: RollupBucket,
    pub by_project: HashMap<String, RollupBucket>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityLogsPage {
    pub rows: Vec<ActivityLogRow>,
    pub next_cursor: Option<(i64, i64)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDoc {
    pub id: String,
    pub project: String,
    pub started_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnDoc {
    pub node_id: String,
    pub agent_id: String,
    pub session_id: String,
    pub project: String,
    pub provider: String,
    pub thinking: String,
    pub title: String,
    pub day: String,
    pub ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNodeDoc {
    pub node_id: String,
    pub project: String,
    pub rel_path: String,
    pub last_action: String,
    pub last_ts: i64,
    pub touch_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEventDoc {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub day: String,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub cost_usd: f64,
    pub pricing_version: String,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdgeView {
    pub from: String,
    pub kind: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    pub ts: i64,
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
    pub file: Option<&'a str>,
    pub q: Option<&'a str>,
}

pub fn graph_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("ale.graph")
}

pub fn redb_path(data_dir: &Path) -> PathBuf {
    graph_dir(data_dir).join("graph.redb")
}

pub fn search_dir(data_dir: &Path) -> PathBuf {
    graph_dir(data_dir).join("search_idx")
}

pub fn session_node_id(session_id: &str) -> String {
    format!("session:{session_id}")
}

pub fn agent_node_id(agent_id: &str) -> String {
    format!("agent:{agent_id}")
}

pub fn turn_node_id(agent_id: &str, key: &str) -> String {
    format!("turn:{agent_id}:{key}")
}

pub fn file_node_id(project: &str, rel_path: &str) -> String {
    format!("file:{project}:{rel_path}")
}

pub fn cmd_node_id(cmd_id: &str) -> String {
    format!("cmd:{cmd_id}")
}

pub fn encode_json<T: Serialize>(v: &T) -> Vec<u8> {
    serde_json::to_vec(v).unwrap_or_default()
}

pub fn decode_json<T: for<'de> Deserialize<'de>>(bytes: &[u8]) -> Option<T> {
    serde_json::from_slice(bytes).ok()
}

pub fn today_utc_strings() -> (String, String) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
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

#[derive(Debug, Clone, Copy)]
pub struct SearchFields {
    pub doc_id: Field,
    pub doc_kind: Field,
    pub project: Field,
    pub session_id: Field,
    pub agent_id: Field,
    pub rel_path: Field,
    pub provider: Field,
    pub ts: Field,
    pub title: Field,
    pub body: Field,
}

pub fn build_tantivy_schema() -> (Schema, SearchFields) {
    let mut sb = Schema::builder();
    let text_indexing = TextFieldIndexing::default()
        .set_tokenizer(ALE_ANALYZER_NAME)
        .set_index_option(IndexRecordOption::WithFreqsAndPositions);
    let text_opts = TextOptions::default()
        .set_indexing_options(text_indexing)
        .set_stored();

    let doc_id = sb.add_text_field("doc_id", STRING | STORED);
    let doc_kind = sb.add_text_field("doc_kind", STRING | STORED);
    let project = sb.add_text_field("project", STRING | STORED);
    let session_id = sb.add_text_field("session_id", STRING | STORED);
    let agent_id = sb.add_text_field("agent_id", STRING | STORED);
    let rel_path = sb.add_text_field("rel_path", STRING | STORED);
    let provider = sb.add_text_field("provider", STRING | STORED);
    let ts = sb.add_i64_field("ts", INDEXED | FAST | STORED);
    let title = sb.add_text_field("title", text_opts.clone());
    let body = sb.add_text_field("body", text_opts);
    let schema = sb.build();
    let fields = SearchFields {
        doc_id,
        doc_kind,
        project,
        session_id,
        agent_id,
        rel_path,
        provider,
        ts,
        title,
        body,
    };
    (schema, fields)
}

pub fn register_ale_analyzer(index: &Index) {
    let analyzer = TextAnalyzer::builder(SimpleTokenizer::default())
        .filter(RemoveLongFilter::limit(128))
        .filter(AsciiFoldingFilter)
        .filter(LowerCaser)
        .build();
    index.tokenizers().register(ALE_ANALYZER_NAME, analyzer);
}

pub fn open_or_create_search_index(idx_dir: &Path) -> Result<(Index, SearchFields), String> {
    let (schema, fields) = build_tantivy_schema();
    fs::create_dir_all(idx_dir).map_err(|e| format!("create search_idx failed: {e}"))?;
    let index = match Index::open_in_dir(idx_dir) {
        Ok(idx) => {
            if idx.schema() == schema {
                idx
            } else {
                drop(idx);
                let _ = fs::remove_dir_all(idx_dir);
                fs::create_dir_all(idx_dir).map_err(|e| format!("recreate search_idx failed: {e}"))?;
                Index::create_in_dir(idx_dir, schema.clone())
                    .map_err(|e| format!("Index::create_in_dir failed: {e}"))?
            }
        }
        Err(_) => {
            let _ = fs::remove_dir_all(idx_dir);
            fs::create_dir_all(idx_dir).map_err(|e| format!("create search_idx failed: {e}"))?;
            Index::create_in_dir(idx_dir, schema.clone())
                .map_err(|e| format!("Index::create_in_dir failed: {e}"))?
        }
    };
    register_ale_analyzer(&index);
    Ok((index, fields))
}

pub fn open_search_index_readonly(idx_dir: &Path) -> Result<(Index, SearchFields), String> {
    let (_, fields) = build_tantivy_schema();
    let index = Index::open_in_dir(idx_dir).map_err(|e| format!("Index::open_in_dir failed: {e}"))?;
    register_ale_analyzer(&index);
    Ok((index, fields))
}

pub fn ensure_tables(db: &Database) -> Result<(), String> {
    let wx = db.begin_write().map_err(|e| format!("redb begin_write failed: {e}"))?;
    {
        let mut meta = wx.open_table(META_TABLE).map_err(|e| e.to_string())?;
        if meta.get("schema_version").map_err(|e| e.to_string())?.is_none() {
            meta.insert("schema_version", SCHEMA_VERSION).map_err(|e| e.to_string())?;
        }
        if meta.get("next_log_seq").map_err(|e| e.to_string())?.is_none() {
            meta.insert("next_log_seq", 1u64).map_err(|e| e.to_string())?;
        }
        let _ = wx.open_table(SESSIONS_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(AGENTS_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(TURNS_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(COMMANDS_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(FILES_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(LOGS_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(AGENT_LATEST_TURN_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(USAGE_EVENTS_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(DAILY_ROLLUPS_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(EDGES_OUT_TABLE).map_err(|e| e.to_string())?;
        let _ = wx.open_table(EDGES_IN_TABLE).map_err(|e| e.to_string())?;
    }
    wx.commit().map_err(|e| format!("redb schema commit failed: {e}"))?;
    Ok(())
}

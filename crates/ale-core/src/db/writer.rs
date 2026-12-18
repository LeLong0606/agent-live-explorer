use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crossbeam_channel::{select, tick, Receiver, Sender};
use redb::{Database, ReadableDatabase, ReadableTable, Table};
use tantivy::{doc, IndexReader, IndexWriter, Term};

use crate::pricing::calculate_cost;
use crate::redact::{redact_payload, redact_preview};

use super::schema::{
    agent_node_id, cmd_node_id, decode_json, encode_json, file_node_id, session_node_id,
    today_utc_strings, turn_node_id, ActivityLogRow, AgentInput, AgentRow, CommandInput,
    CommandRow, EdgeMeta, FileNodeDoc, LogInput, RollupBucket, SearchFields, SessionDoc, TurnDoc,
    UsageEventDoc, UsageInput, AGENTS_TABLE, AGENT_LATEST_TURN_TABLE, COMMANDS_TABLE,
    DAILY_ROLLUPS_TABLE, EDGES_IN_TABLE, EDGES_OUT_TABLE, FILES_TABLE, LOGS_TABLE, META_TABLE,
    RETENTION_DAYS, SESSIONS_TABLE, TURNS_TABLE, USAGE_EVENTS_TABLE,
};

pub const DB_QUEUE_CAP: usize = 16_384;
const BATCH_SIZE: usize = 200;
const BATCH_TICK_MS: u64 = 150;

#[derive(Debug, Default)]
pub struct RollupCache {
    pub today_day: String,
    pub month_prefix: String,
    pub today: RollupBucket,
    pub month: RollupBucket,
    pub by_project: std::collections::HashMap<String, RollupBucket>,
}

pub enum WriteCmd {
    Usage(UsageInput),
    Log(LogInput),
    Agent(AgentInput),
    Command(CommandInput),
    ZeroSubscriptionCosts(std::collections::HashSet<String>),
    ClearProject(String, Sender<Result<(), String>>),
    Flush(Sender<()>),
    Shutdown(Sender<()>),
}

pub fn load_cache_from_db_for_day(db: &Database, today_override: Option<&str>) -> RollupCache {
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

    if let Ok(rx) = db.begin_read() {
        if let Ok(tbl) = rx.open_table(DAILY_ROLLUPS_TABLE) {
            if let Ok(iter) = tbl.iter() {
                for item in iter.flatten() {
                    let (k, v) = item;
                    let (day, proj, _model) = k.value();
                    if !day.starts_with(&month_prefix) {
                        continue;
                    }
                    let Some(bucket) = decode_json::<RollupBucket>(v.value()) else {
                        continue;
                    };
                    cache.month.tokens_in += bucket.tokens_in;
                    cache.month.tokens_out += bucket.tokens_out;
                    cache.month.cache_write += bucket.cache_write;
                    cache.month.cache_read += bucket.cache_read;
                    cache.month.cost_usd += bucket.cost_usd;
                    if day == today_day {
                        cache.today.tokens_in += bucket.tokens_in;
                        cache.today.tokens_out += bucket.tokens_out;
                        cache.today.cache_write += bucket.cache_write;
                        cache.today.cache_read += bucket.cache_read;
                        cache.today.cost_usd += bucket.cost_usd;
                    }
                    let entry = cache.by_project.entry(proj.to_string()).or_default();
                    entry.tokens_in += bucket.tokens_in;
                    entry.tokens_out += bucket.tokens_out;
                    entry.cache_write += bucket.cache_write;
                    entry.cache_read += bucket.cache_read;
                    entry.cost_usd += bucket.cost_usd;
                }
            }
        }
    }
    cache
}

pub fn sweep_old_data(db: &Database, search_writer: &mut IndexWriter, fields: &SearchFields) {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let cutoff_ms = now_ms - RETENTION_DAYS * 86_400_000;
    let mut deleted_doc_ids: Vec<String> = Vec::new();
    let Ok(wx) = db.begin_write() else { return };
    {
        if let Ok(mut logs) = wx.open_table(LOGS_TABLE) {
            let mut stale: Vec<(i64, i64)> = Vec::new();
            if let Ok(iter) = logs.range(..(cutoff_ms, 0i64)) {
                for item in iter.flatten() {
                    stale.push(item.0.value());
                }
            }
            for k in stale {
                let _ = logs.remove(k);
                deleted_doc_ids.push(format!("log:{}", k.1));
            }
        }
        if let Ok(mut turns) = wx.open_table(TURNS_TABLE) {
            let mut stale_turns: Vec<String> = Vec::new();
            if let Ok(iter) = turns.iter() {
                for item in iter.flatten() {
                    if let Some(t) = decode_json::<TurnDoc>(item.1.value()) {
                        if t.ts < cutoff_ms {
                            stale_turns.push(item.0.value().to_string());
                        }
                    }
                }
            }
            for k in stale_turns {
                let _ = turns.remove(k.as_str());
                deleted_doc_ids.push(k);
            }
        }
        if let Ok(mut cmds) = wx.open_table(COMMANDS_TABLE) {
            let mut stale_cmds: Vec<String> = Vec::new();
            if let Ok(iter) = cmds.iter() {
                for item in iter.flatten() {
                    if let Some(c) = decode_json::<CommandRow>(item.1.value()) {
                        if c.started_at < cutoff_ms {
                            stale_cmds.push(item.0.value().to_string());
                        }
                    }
                }
            }
            for k in stale_cmds {
                let _ = cmds.remove(k.as_str());
                deleted_doc_ids.push(cmd_node_id(&k));
            }
        }
        if let Ok(mut edges_out) = wx.open_table(EDGES_OUT_TABLE) {
            let mut stale_out: Vec<(String, String, String)> = Vec::new();
            if let Ok(iter) = edges_out.iter() {
                for item in iter.flatten() {
                    if let Some(m) = decode_json::<EdgeMeta>(item.1.value()) {
                        if m.ts < cutoff_ms {
                            let (f, k, t) = item.0.value();
                            stale_out.push((f.to_string(), k.to_string(), t.to_string()));
                        }
                    }
                }
            }
            for (f, k, t) in &stale_out {
                let _ = edges_out.remove((f.as_str(), k.as_str(), t.as_str()));
            }
            if let Ok(mut edges_in) = wx.open_table(EDGES_IN_TABLE) {
                for (f, k, t) in &stale_out {
                    let _ = edges_in.remove((t.as_str(), k.as_str(), f.as_str()));
                }
            }
        }
    }
    if wx.commit().is_ok() && !deleted_doc_ids.is_empty() {
        for did in deleted_doc_ids {
            search_writer.delete_term(Term::from_field_text(fields.doc_id, &did));
        }
        let _ = search_writer.commit();
    }
}

fn add_edge<'a>(
    edges_out: &mut Table<'a, (&'static str, &'static str, &'static str), &'static [u8]>,
    edges_in: &mut Table<'a, (&'static str, &'static str, &'static str), &'static [u8]>,
    from: &str,
    kind: &str,
    to: &str,
    meta: &EdgeMeta,
) {
    if from.is_empty() || kind.is_empty() || to.is_empty() {
        return;
    }
    let bytes = encode_json(meta);
    let _ = edges_out.insert((from, kind, to), bytes.as_slice());
    let _ = edges_in.insert((to, kind, from), bytes.as_slice());
}

fn infer_file_rel_from_title(title: &str) -> Option<(String, String)> {
    let trimmed = title.trim();
    let (verb, rest) = trimmed.split_once(' ')?;
    let action = match verb {
        "Read" | "read" => "reading",
        "Created" | "Write" | "created" => "creating",
        "Deleted" | "deleted" => "deleting",
        "Modified" | "Edit" | "Edited" | "modified" => "writing",
        _ => return None,
    };
    let rel = rest.trim();
    if rel.is_empty() {
        None
    } else {
        Some((rel.to_string(), action.to_string()))
    }
}

fn index_search_doc(
    writer: &mut IndexWriter,
    fields: &SearchFields,
    doc_id: &str,
    doc_kind: &str,
    project: &str,
    session_id: &str,
    agent_id: &str,
    rel_path: &str,
    provider: &str,
    ts: i64,
    title: &str,
    body: &str,
) {
    writer.delete_term(Term::from_field_text(fields.doc_id, doc_id));
    let _ = writer.add_document(doc!(
        fields.doc_id => doc_id,
        fields.doc_kind => doc_kind,
        fields.project => project,
        fields.session_id => session_id,
        fields.agent_id => agent_id,
        fields.rel_path => rel_path,
        fields.provider => provider,
        fields.ts => ts,
        fields.title => title,
        fields.body => body,
    ));
}

#[allow(clippy::too_many_arguments)]
fn flush_batch(
    db: &Database,
    batch: &mut Vec<WriteCmd>,
    search_writer: &mut IndexWriter,
    search_reader: &IndexReader,
    fields: &SearchFields,
    cache_dirty_from_usage: &mut bool,
    force_cache_reload: bool,
    last_cache_reload: &mut Instant,
    cache_arc: &Arc<Mutex<RollupCache>>,
) {
    if batch.is_empty() && !(force_cache_reload && *cache_dirty_from_usage) {
        return;
    }

    let mut search_docs_written = false;
    if !batch.is_empty() {
        let Ok(wx) = db.begin_write() else {
            batch.clear();
            return;
        };
        {
            let mut meta = wx.open_table(META_TABLE).expect("meta table");
            let mut sessions = wx.open_table(SESSIONS_TABLE).expect("sessions table");
            let mut agents = wx.open_table(AGENTS_TABLE).expect("agents table");
            let mut turns = wx.open_table(TURNS_TABLE).expect("turns table");
            let mut commands = wx.open_table(COMMANDS_TABLE).expect("commands table");
            let mut files = wx.open_table(FILES_TABLE).expect("files table");
            let mut logs = wx.open_table(LOGS_TABLE).expect("logs table");
            let mut latest_turn = wx
                .open_table(AGENT_LATEST_TURN_TABLE)
                .expect("latest turn table");
            let mut usage_events = wx.open_table(USAGE_EVENTS_TABLE).expect("usage events table");
            let mut rollups = wx.open_table(DAILY_ROLLUPS_TABLE).expect("rollups table");
            let mut edges_out = wx.open_table(EDGES_OUT_TABLE).expect("edges_out table");
            let mut edges_in = wx.open_table(EDGES_IN_TABLE).expect("edges_in table");

            let mut next_id = meta
                .get("next_log_seq")
                .ok()
                .flatten()
                .map(|g| g.value())
                .unwrap_or(1);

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

                        let is_live_cum = u.message_id == "live-cum";
                        let key_session = if is_live_cum { "__agent__" } else { u.session_id.as_str() };
                        let key = (key_session, u.request_id.as_str(), u.message_id.as_str());
                        let prev = usage_events
                            .get(key)
                            .ok()
                            .flatten()
                            .and_then(|g| decode_json::<UsageEventDoc>(g.value()));

                        if !u.session_id.is_empty() && sessions.get(u.session_id.as_str()).ok().flatten().is_none() {
                            let sdoc = SessionDoc {
                                id: u.session_id.clone(),
                                project: u.project.clone(),
                                started_at: u.ts,
                                updated_at: u.ts,
                            };
                            let _ = sessions.insert(u.session_id.as_str(), encode_json(&sdoc).as_slice());
                        }

                        let (p_in, p_out, p_cw, p_cr, p_cost) = prev
                            .map(|p| (p.tokens_in, p.tokens_out, p.cache_write, p.cache_read, p.cost_usd))
                            .unwrap_or((0, 0, 0, 0, 0.0));

                        // Monotonic non-negative deltas prevent evicted-then-resumed agents or live-cum
                        // watermark changes from subtracting previously billed usage, unless cost
                        // was explicitly zeroed via subscription override.
                        let (d_in, d_out, d_cw, d_cr, d_cost, stored_in, stored_out, stored_cw, stored_cr, stored_cost) =
                            if is_live_cum {
                                let (dc, sc) = if u.cost_usd_override == Some(0.0) && p_cost > 0.0 {
                                    (-p_cost, 0.0)
                                } else {
                                    (
                                        (cost_res.cost_usd - p_cost).max(0.0),
                                        p_cost.max(cost_res.cost_usd),
                                    )
                                };
                                (
                                    u.tokens_in.saturating_sub(p_in) as i64,
                                    u.tokens_out.saturating_sub(p_out) as i64,
                                    cw_total.saturating_sub(p_cw) as i64,
                                    u.cache_read.saturating_sub(p_cr) as i64,
                                    dc,
                                    p_in.max(u.tokens_in),
                                    p_out.max(u.tokens_out),
                                    p_cw.max(cw_total),
                                    p_cr.max(u.cache_read),
                                    sc,
                                )
                            } else {
                                (
                                    (u.tokens_in as i64) - (p_in as i64),
                                    (u.tokens_out as i64) - (p_out as i64),
                                    (cw_total as i64) - (p_cw as i64),
                                    (u.cache_read as i64) - (p_cr as i64),
                                    cost_res.cost_usd - p_cost,
                                    u.tokens_in,
                                    u.tokens_out,
                                    cw_total,
                                    u.cache_read,
                                    cost_res.cost_usd,
                                )
                            };

                        let doc = UsageEventDoc {
                            session_id: u.session_id.clone(),
                            day: u.day.clone(),
                            tokens_in: stored_in,
                            tokens_out: stored_out,
                            cache_write: stored_cw,
                            cache_read: stored_cr,
                            cost_usd: stored_cost,
                            pricing_version: cost_res.pricing_version.to_string(),
                            ts: u.ts,
                        };
                        let _ = usage_events.insert(key, encode_json(&doc).as_slice());

                        if d_in != 0 || d_out != 0 || d_cw != 0 || d_cr != 0 || d_cost.abs() > 1e-12 {
                            let rkey = (u.day.as_str(), u.project.as_str(), u.model.as_str());
                            let mut bucket = rollups
                                .get(rkey)
                                .ok()
                                .flatten()
                                .and_then(|g| decode_json::<RollupBucket>(g.value()))
                                .unwrap_or_default();
                            bucket.tokens_in = (bucket.tokens_in as i64 + d_in).max(0) as u64;
                            bucket.tokens_out = (bucket.tokens_out as i64 + d_out).max(0) as u64;
                            bucket.cache_write = (bucket.cache_write as i64 + d_cw).max(0) as u64;
                            bucket.cache_read = (bucket.cache_read as i64 + d_cr).max(0) as u64;
                            bucket.cost_usd = (bucket.cost_usd + d_cost).max(0.0);
                            let _ = rollups.insert(rkey, encode_json(&bucket).as_slice());
                            *cache_dirty_from_usage = true;
                        }
                    }
                    WriteCmd::Agent(a) => {
                        let clean_thinking = redact_preview(&a.last_thinking, 200, false);
                        let existing = agents
                            .get(a.id.as_str())
                            .ok()
                            .flatten()
                            .and_then(|g| decode_json::<AgentRow>(g.value()));

                        let merged = match existing {
                            Some(prev) => AgentRow {
                                id: a.id.clone(),
                                project: a.project.clone(),
                                session_id: if a.session_id.is_empty() {
                                    prev.session_id
                                } else {
                                    a.session_id.clone()
                                },
                                parent_agent_id: a.parent_agent_id.clone().or(prev.parent_agent_id),
                                role: a.role.clone(),
                                type_name: a.type_name.clone(),
                                provider: a.provider.clone(),
                                model: if a.model.is_empty() { prev.model } else { a.model.clone() },
                                color: a.color.clone(),
                                is_main: prev.is_main && a.is_main,
                                status: a.status.clone(),
                                started_at: prev.started_at.min(a.started_at),
                                updated_at: prev.updated_at.max(a.updated_at),
                                turns: prev.turns.max(a.turns),
                                files_touched: prev.files_touched.max(a.files_touched),
                                input_tokens: prev.input_tokens.max(a.input_tokens),
                                output_tokens: prev.output_tokens.max(a.output_tokens),
                                cache_read_tokens: prev.cache_read_tokens.max(a.cache_read_tokens),
                                cache_write_5m_tokens: prev.cache_write_5m_tokens.max(a.cache_write_5m_tokens),
                                cache_write_1h_tokens: prev.cache_write_1h_tokens.max(a.cache_write_1h_tokens),
                                cost_usd: prev.cost_usd.max(a.cost_usd),
                                last_thinking: if clean_thinking.is_empty() {
                                    prev.last_thinking
                                } else {
                                    clean_thinking
                                },
                            },
                            None => AgentRow {
                                id: a.id.clone(),
                                project: a.project.clone(),
                                session_id: a.session_id.clone(),
                                parent_agent_id: a.parent_agent_id.clone(),
                                role: a.role.clone(),
                                type_name: a.type_name.clone(),
                                provider: a.provider.clone(),
                                model: a.model.clone(),
                                color: a.color.clone(),
                                is_main: a.is_main,
                                status: a.status.clone(),
                                started_at: a.started_at,
                                updated_at: a.updated_at,
                                turns: a.turns,
                                files_touched: a.files_touched,
                                input_tokens: a.input_tokens,
                                output_tokens: a.output_tokens,
                                cache_read_tokens: a.cache_read_tokens,
                                cache_write_5m_tokens: a.cache_write_5m_tokens,
                                cache_write_1h_tokens: a.cache_write_1h_tokens,
                                cost_usd: a.cost_usd,
                                last_thinking: clean_thinking,
                            },
                        };

                        let _ = agents.insert(merged.id.as_str(), encode_json(&merged).as_slice());

                        let ag_nid = agent_node_id(&merged.id);
                        if !merged.session_id.is_empty() {
                            let sdoc = sessions
                                .get(merged.session_id.as_str())
                                .ok()
                                .flatten()
                                .and_then(|g| decode_json::<SessionDoc>(g.value()))
                                .map(|mut s| {
                                    s.updated_at = s.updated_at.max(merged.updated_at);
                                    if s.project.is_empty() {
                                        s.project = merged.project.clone();
                                    }
                                    s
                                })
                                .unwrap_or(SessionDoc {
                                    id: merged.session_id.clone(),
                                    project: merged.project.clone(),
                                    started_at: merged.started_at,
                                    updated_at: merged.updated_at,
                                });
                            let _ = sessions.insert(merged.session_id.as_str(), encode_json(&sdoc).as_slice());
                            add_edge(
                                &mut edges_out,
                                &mut edges_in,
                                &session_node_id(&merged.session_id),
                                "contains",
                                &ag_nid,
                                &EdgeMeta {
                                    action: None,
                                    tool: None,
                                    ts: merged.updated_at,
                                },
                            );
                        }
                        if let Some(ref parent_id) = merged.parent_agent_id {
                            if !parent_id.is_empty() && parent_id != &merged.id {
                                add_edge(
                                    &mut edges_out,
                                    &mut edges_in,
                                    &agent_node_id(parent_id),
                                    "spawned",
                                    &ag_nid,
                                    &EdgeMeta {
                                        action: None,
                                        tool: None,
                                        ts: merged.started_at,
                                    },
                                );
                            }
                        }
                    }
                    WriteCmd::Log(l) => {
                        let id = next_id as i64;
                        next_id += 1;

                        let clean_payload = redact_payload(&l.payload);
                        let clean_detail = redact_preview(&l.detail, 2048, false);
                        let clean_title = redact_preview(&l.title, 256, false);

                        let row = ActivityLogRow {
                            id,
                            session_id: l.session_id.clone(),
                            project: l.project.clone(),
                            kind: l.kind.clone(),
                            day: l.day.clone(),
                            ts: l.ts,
                            payload: clean_payload.clone(),
                            agent_id: l.agent_id.clone(),
                            agent_role: l.agent_role.clone(),
                            agent_color: l.agent_color.clone(),
                            title: clean_title.clone(),
                            detail: clean_detail.clone(),
                            provider: l.provider.clone(),
                        };
                        let _ = logs.insert((l.ts, id), encode_json(&row).as_slice());

                        let ag_id = if l.agent_id.is_empty() {
                            l.session_id.clone()
                        } else {
                            l.agent_id.clone()
                        };
                        let ag_nid = agent_node_id(&ag_id);
                        if !l.session_id.is_empty() && !ag_id.is_empty() {
                            add_edge(
                                &mut edges_out,
                                &mut edges_in,
                                &session_node_id(&l.session_id),
                                "contains",
                                &ag_nid,
                                &EdgeMeta { action: None, tool: None, ts: l.ts },
                            );
                        }

                        if l.kind == "thinking" {
                            let tkey = if l.step_key.is_empty() {
                                format!("log-{id}")
                            } else {
                                format!("{}:{id}", l.step_key)
                            };
                            let tnid = turn_node_id(&ag_id, &tkey);
                            let tdoc = TurnDoc {
                                node_id: tnid.clone(),
                                agent_id: ag_id.clone(),
                                session_id: l.session_id.clone(),
                                project: l.project.clone(),
                                provider: l.provider.clone(),
                                thinking: clean_payload.clone(),
                                title: clean_title.clone(),
                                day: l.day.clone(),
                                ts: l.ts,
                                embedding: None,
                            };
                            let _ = turns.insert(tnid.as_str(), encode_json(&tdoc).as_slice());
                            let _ = latest_turn.insert(ag_id.as_str(), tnid.as_str());
                            add_edge(
                                &mut edges_out,
                                &mut edges_in,
                                &ag_nid,
                                "thought",
                                &tnid,
                                &EdgeMeta { action: None, tool: None, ts: l.ts },
                            );
                            index_search_doc(
                                search_writer,
                                fields,
                                &tnid,
                                "turn",
                                &l.project,
                                &l.session_id,
                                &ag_id,
                                "",
                                &l.provider,
                                l.ts,
                                &clean_title,
                                &clean_payload,
                            );
                            search_docs_written = true;
                        } else if l.kind == "file" {
                            let (rel, act) = if !l.rel_path.is_empty() {
                                (
                                    l.rel_path.clone(),
                                    if l.action.is_empty() {
                                        "writing".to_string()
                                    } else {
                                        l.action.clone()
                                    },
                                )
                            } else {
                                infer_file_rel_from_title(&clean_title)
                                    .unwrap_or_else(|| (clean_title.clone(), "writing".to_string()))
                            };
                            let fnid = file_node_id(&l.project, &rel);
                            let existing_touches = files
                                .get(fnid.as_str())
                                .ok()
                                .flatten()
                                .and_then(|g| decode_json::<FileNodeDoc>(g.value()))
                                .map(|f| f.touch_count)
                                .unwrap_or(0);
                            let fdoc = FileNodeDoc {
                                node_id: fnid.clone(),
                                project: l.project.clone(),
                                rel_path: rel.clone(),
                                last_action: act.clone(),
                                last_ts: l.ts,
                                touch_count: existing_touches + 1,
                            };
                            let _ = files.insert(fnid.as_str(), encode_json(&fdoc).as_slice());

                            let meta = EdgeMeta {
                                action: Some(act),
                                tool: Some("file".to_string()),
                                ts: l.ts,
                            };
                            let active_turn = latest_turn
                                .get(ag_id.as_str())
                                .ok()
                                .flatten()
                                .map(|g| g.value().to_string());
                            if let Some(ref tnid) = active_turn {
                                add_edge(&mut edges_out, &mut edges_in, tnid, "touched", &fnid, &meta);
                            }
                            add_edge(&mut edges_out, &mut edges_in, &ag_nid, "touched", &fnid, &meta);

                            index_search_doc(
                                search_writer,
                                fields,
                                &fnid,
                                "file",
                                &l.project,
                                &l.session_id,
                                &ag_id,
                                &rel,
                                &l.provider,
                                l.ts,
                                &clean_title,
                                &format!("{rel} {clean_payload}"),
                            );
                            search_docs_written = true;
                        } else {
                            let doc_id = format!("log:{id}");
                            index_search_doc(
                                search_writer,
                                fields,
                                &doc_id,
                                "log",
                                &l.project,
                                &l.session_id,
                                &ag_id,
                                "",
                                &l.provider,
                                l.ts,
                                &clean_title,
                                &format!("{clean_payload} {clean_detail}"),
                            );
                            search_docs_written = true;
                        }
                    }
                    WriteCmd::Command(c) => {
                        let clean_cmd = redact_preview(&c.command_line, 2048, false);
                        let clean_summary = redact_preview(&c.tool_summary, 256, false);
                        let clean_out = redact_preview(&c.output_preview, 2048, true);
                        let prev = commands
                            .get(c.id.as_str())
                            .ok()
                            .flatten()
                            .and_then(|g| decode_json::<CommandRow>(g.value()));

                        let merged = match prev {
                            Some(p) => CommandRow {
                                id: c.id.clone(),
                                session_id: if c.session_id.is_empty() { p.session_id } else { c.session_id.clone() },
                                agent_id: if c.agent_id.is_empty() { p.agent_id } else { c.agent_id.clone() },
                                project: if c.project.is_empty() { p.project } else { c.project.clone() },
                                provider: if c.provider.is_empty() { p.provider } else { c.provider.clone() },
                                command_line: if clean_cmd.is_empty() { p.command_line } else { clean_cmd },
                                tool_summary: if clean_summary.is_empty() { p.tool_summary } else { clean_summary },
                                status: c.status.clone(),
                                exit_code: c.exit_code.or(p.exit_code),
                                output_preview: if clean_out.is_empty() { p.output_preview } else { clean_out },
                                started_at: p.started_at.min(c.started_at),
                                finished_at: c.finished_at.or(p.finished_at),
                            },
                            None => CommandRow {
                                id: c.id.clone(),
                                session_id: c.session_id.clone(),
                                agent_id: c.agent_id.clone(),
                                project: c.project.clone(),
                                provider: c.provider.clone(),
                                command_line: clean_cmd,
                                tool_summary: clean_summary,
                                status: c.status.clone(),
                                exit_code: c.exit_code,
                                output_preview: clean_out,
                                started_at: c.started_at,
                                finished_at: c.finished_at,
                            },
                        };

                        let _ = commands.insert(merged.id.as_str(), encode_json(&merged).as_slice());

                        let cnid = cmd_node_id(&merged.id);
                        let meta = EdgeMeta {
                            action: Some(merged.status.clone()),
                            tool: Some("command".to_string()),
                            ts: merged.started_at,
                        };
                        if !merged.agent_id.is_empty() {
                            add_edge(
                                &mut edges_out,
                                &mut edges_in,
                                &agent_node_id(&merged.agent_id),
                                "ran",
                                &cnid,
                                &meta,
                            );
                            if let Some(tnid) = latest_turn
                                .get(merged.agent_id.as_str())
                                .ok()
                                .flatten()
                                .map(|g| g.value().to_string())
                            {
                                add_edge(&mut edges_out, &mut edges_in, &tnid, "ran", &cnid, &meta);
                            }
                        }

                        index_search_doc(
                            search_writer,
                            fields,
                            &cnid,
                            "command",
                            &merged.project,
                            &merged.session_id,
                            &merged.agent_id,
                            "",
                            &merged.provider,
                            merged.started_at,
                            &merged.tool_summary,
                            &format!("{} {} {}", merged.command_line, merged.tool_summary, merged.output_preview),
                        );
                        search_docs_written = true;
                    }
                    WriteCmd::ZeroSubscriptionCosts(providers) => {
                        if !providers.is_empty() {
                            let matched: Vec<(String, AgentRow)> = agents
                                .iter()
                                .ok()
                                .into_iter()
                                .flatten()
                                .flatten()
                                .filter_map(|(k, v)| {
                                    let row = decode_json::<AgentRow>(v.value())?;
                                    if !row.provider.is_empty() && providers.contains(&row.provider) {
                                        Some((k.value().to_string(), row))
                                    } else {
                                        None
                                    }
                                })
                                .collect();

                            for (id, mut row) in matched {
                                if row.cost_usd > 0.0 {
                                    row.cost_usd = 0.0;
                                    let _ = agents.insert(id.as_str(), encode_json(&row).as_slice());
                                }
                                let ukey = ("__agent__", id.as_str(), "live-cum");
                                let existing_usage = usage_events
                                    .get(ukey)
                                    .ok()
                                    .flatten()
                                    .and_then(|g| decode_json::<UsageEventDoc>(g.value()));
                                if let Some(mut doc) = existing_usage {
                                    if doc.cost_usd > 0.0 {
                                        let old_cost = doc.cost_usd;
                                        doc.cost_usd = 0.0;
                                        let _ = usage_events.insert(ukey, encode_json(&doc).as_slice());
                                        let rkey = (
                                            doc.day.as_str(),
                                            row.project.as_str(),
                                            row.model.as_str(),
                                        );
                                        if let Some(mut bucket) = rollups
                                            .get(rkey)
                                            .ok()
                                            .flatten()
                                            .and_then(|g| decode_json::<RollupBucket>(g.value()))
                                        {
                                            bucket.cost_usd = (bucket.cost_usd - old_cost).max(0.0);
                                            let _ = rollups.insert(rkey, encode_json(&bucket).as_slice());
                                            *cache_dirty_from_usage = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    WriteCmd::ClearProject(_, _) | WriteCmd::Flush(_) | WriteCmd::Shutdown(_) => {}
                }
            }

            let _ = meta.insert("next_log_seq", next_id);
        }

        if wx.commit().is_ok() {
            if search_docs_written {
                if let Err(e) = search_writer.commit() {
                    eprintln!("[ale-core] tantivy commit failed: {e}");
                } else {
                    let _ = search_reader.reload();
                }
            }
        }
    }

    if *cache_dirty_from_usage
        && (force_cache_reload || last_cache_reload.elapsed() >= Duration::from_secs(1))
    {
        let fresh = load_cache_from_db_for_day(db, None);
        if let Ok(mut c) = cache_arc.lock() {
            *c = fresh;
        }
        *cache_dirty_from_usage = false;
        *last_cache_reload = Instant::now();
    }
}

pub fn clear_project_on_db(
    db: &Database,
    project: &str,
    search_writer: &mut IndexWriter,
    search_reader: &IndexReader,
    fields: &SearchFields,
    cache_arc: &Arc<Mutex<RollupCache>>,
) -> Result<(), String> {
    use std::collections::HashSet;

    let mut removed_sessions: HashSet<String> = HashSet::new();
    let mut removed_agents: HashSet<String> = HashSet::new();
    let mut removed_nodes: HashSet<String> = HashSet::new();

    let wx = db.begin_write().map_err(|e| format!("redb begin_write failed: {e}"))?;
    {
        if let Ok(mut sessions) = wx.open_table(SESSIONS_TABLE) {
            let mut keys = Vec::new();
            if let Ok(iter) = sessions.iter() {
                for item in iter.flatten() {
                    if let Some(s) = decode_json::<SessionDoc>(item.1.value()) {
                        if s.project == project {
                            let sid = item.0.value().to_string();
                            removed_nodes.insert(session_node_id(&sid));
                            removed_sessions.insert(sid.clone());
                            keys.push(sid);
                        }
                    }
                }
            }
            for k in keys {
                let _ = sessions.remove(k.as_str());
            }
        }

        if let Ok(mut agents) = wx.open_table(AGENTS_TABLE) {
            let mut keys = Vec::new();
            if let Ok(iter) = agents.iter() {
                for item in iter.flatten() {
                    if let Some(a) = decode_json::<AgentRow>(item.1.value()) {
                        if a.project == project {
                            let aid = item.0.value().to_string();
                            removed_nodes.insert(agent_node_id(&aid));
                            removed_agents.insert(aid.clone());
                            if !a.session_id.is_empty() {
                                removed_nodes.insert(session_node_id(&a.session_id));
                                removed_sessions.insert(a.session_id);
                            }
                            keys.push(aid);
                        }
                    }
                }
            }
            for k in keys {
                let _ = agents.remove(k.as_str());
            }
        }

        if let Ok(mut turns) = wx.open_table(TURNS_TABLE) {
            let mut keys = Vec::new();
            if let Ok(iter) = turns.iter() {
                for item in iter.flatten() {
                    if let Some(t) = decode_json::<TurnDoc>(item.1.value()) {
                        if t.project == project {
                            let k = item.0.value().to_string();
                            removed_nodes.insert(k.clone());
                            keys.push(k);
                        }
                    }
                }
            }
            for k in keys {
                let _ = turns.remove(k.as_str());
            }
        }

        if let Ok(mut cmds) = wx.open_table(COMMANDS_TABLE) {
            let mut keys = Vec::new();
            if let Ok(iter) = cmds.iter() {
                for item in iter.flatten() {
                    if let Some(c) = decode_json::<CommandRow>(item.1.value()) {
                        if c.project == project {
                            let k = item.0.value().to_string();
                            removed_nodes.insert(cmd_node_id(&k));
                            keys.push(k);
                        }
                    }
                }
            }
            for k in keys {
                let _ = cmds.remove(k.as_str());
            }
        }

        if let Ok(mut files) = wx.open_table(FILES_TABLE) {
            let mut keys = Vec::new();
            if let Ok(iter) = files.iter() {
                for item in iter.flatten() {
                    if let Some(f) = decode_json::<FileNodeDoc>(item.1.value()) {
                        if f.project == project {
                            let k = item.0.value().to_string();
                            removed_nodes.insert(f.node_id);
                            keys.push(k);
                        }
                    }
                }
            }
            for k in keys {
                let _ = files.remove(k.as_str());
            }
        }

        if let Ok(mut logs) = wx.open_table(LOGS_TABLE) {
            let mut keys: Vec<(i64, i64)> = Vec::new();
            if let Ok(iter) = logs.iter() {
                for item in iter.flatten() {
                    if let Some(row) = decode_json::<ActivityLogRow>(item.1.value()) {
                        if row.project == project {
                            keys.push(item.0.value());
                        }
                    }
                }
            }
            for k in keys {
                let _ = logs.remove(k);
            }
        }

        if let Ok(mut latest_turn) = wx.open_table(AGENT_LATEST_TURN_TABLE) {
            for aid in &removed_agents {
                let _ = latest_turn.remove(aid.as_str());
            }
        }

        if let Ok(mut usage_events) = wx.open_table(USAGE_EVENTS_TABLE) {
            let mut keys: Vec<(String, String, String)> = Vec::new();
            if let Ok(iter) = usage_events.iter() {
                for item in iter.flatten() {
                    let (ks, kr, km) = item.0.value();
                    let matches_agent = ks == "__agent__" && removed_agents.contains(kr);
                    let matches_sess = removed_sessions.contains(ks)
                        || decode_json::<UsageEventDoc>(item.1.value())
                            .is_some_and(|d| !d.session_id.is_empty() && removed_sessions.contains(&d.session_id));
                    if matches_agent || matches_sess {
                        keys.push((ks.to_string(), kr.to_string(), km.to_string()));
                    }
                }
            }
            for (ks, kr, km) in keys {
                let _ = usage_events.remove((ks.as_str(), kr.as_str(), km.as_str()));
            }
        }

        if let Ok(mut rollups) = wx.open_table(DAILY_ROLLUPS_TABLE) {
            let mut keys: Vec<(String, String, String)> = Vec::new();
            if let Ok(iter) = rollups.iter() {
                for item in iter.flatten() {
                    let (day, proj, model) = item.0.value();
                    if proj == project {
                        keys.push((day.to_string(), proj.to_string(), model.to_string()));
                    }
                }
            }
            for (day, proj, model) in keys {
                let _ = rollups.remove((day.as_str(), proj.as_str(), model.as_str()));
            }
        }

        if !removed_nodes.is_empty() {
            let mut edges_to_del: Vec<(String, String, String)> = Vec::new();
            if let Ok(edges_out) = wx.open_table(EDGES_OUT_TABLE) {
                if let Ok(iter) = edges_out.iter() {
                    for item in iter.flatten() {
                        let (from, kind, to) = item.0.value();
                        if removed_nodes.contains(from) || removed_nodes.contains(to) {
                            edges_to_del.push((from.to_string(), kind.to_string(), to.to_string()));
                        }
                    }
                }
            }
            if !edges_to_del.is_empty() {
                if let Ok(mut edges_out) = wx.open_table(EDGES_OUT_TABLE) {
                    for (from, kind, to) in &edges_to_del {
                        let _ = edges_out.remove((from.as_str(), kind.as_str(), to.as_str()));
                    }
                }
                if let Ok(mut edges_in) = wx.open_table(EDGES_IN_TABLE) {
                    for (from, kind, to) in &edges_to_del {
                        let _ = edges_in.remove((to.as_str(), kind.as_str(), from.as_str()));
                    }
                }
            }
        }
    }
    wx.commit().map_err(|e| format!("redb commit failed: {e}"))?;

    search_writer.delete_term(Term::from_field_text(fields.project, project));
    if let Err(e) = search_writer.commit() {
        eprintln!("[ale-core] tantivy clear project commit failed: {e}");
    } else {
        let _ = search_reader.reload();
    }

    let fresh = load_cache_from_db_for_day(db, None);
    if let Ok(mut c) = cache_arc.lock() {
        *c = fresh;
    }
    Ok(())
}

pub fn spawn_writer(
    db: Arc<Database>,
    search_writer: IndexWriter,
    search_reader: IndexReader,
    fields: SearchFields,
    rx: Receiver<WriteCmd>,
    cache_arc: Arc<Mutex<RollupCache>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut sw = search_writer;
        let ticker = tick(Duration::from_millis(BATCH_TICK_MS));
        let mut batch: Vec<WriteCmd> = Vec::with_capacity(BATCH_SIZE);
        let mut cache_dirty_from_usage = false;
        let mut last_cache_reload = Instant::now() - Duration::from_secs(5);

        loop {
            select! {
                recv(rx) -> msg => match msg {
                    Ok(WriteCmd::Flush(ack)) => {
                        flush_batch(
                            &db,
                            &mut batch,
                            &mut sw,
                            &search_reader,
                            &fields,
                            &mut cache_dirty_from_usage,
                            true,
                            &mut last_cache_reload,
                            &cache_arc,
                        );
                        let _ = ack.send(());
                    }
                    Ok(WriteCmd::ClearProject(project, ack)) => {
                        flush_batch(
                            &db,
                            &mut batch,
                            &mut sw,
                            &search_reader,
                            &fields,
                            &mut cache_dirty_from_usage,
                            true,
                            &mut last_cache_reload,
                            &cache_arc,
                        );
                        let res = clear_project_on_db(
                            &db,
                            &project,
                            &mut sw,
                            &search_reader,
                            &fields,
                            &cache_arc,
                        );
                        let _ = ack.send(res);
                    }
                    Ok(WriteCmd::Shutdown(ack)) => {
                        flush_batch(
                            &db,
                            &mut batch,
                            &mut sw,
                            &search_reader,
                            &fields,
                            &mut cache_dirty_from_usage,
                            true,
                            &mut last_cache_reload,
                            &cache_arc,
                        );
                        let _ = ack.send(());
                        break;
                    }
                    Ok(cmd) => {
                        batch.push(cmd);
                        if batch.len() >= BATCH_SIZE {
                            flush_batch(
                                &db,
                                &mut batch,
                                &mut sw,
                                &search_reader,
                                &fields,
                                &mut cache_dirty_from_usage,
                                false,
                                &mut last_cache_reload,
                                &cache_arc,
                            );
                        }
                    }
                    Err(_) => {
                        flush_batch(
                            &db,
                            &mut batch,
                            &mut sw,
                            &search_reader,
                            &fields,
                            &mut cache_dirty_from_usage,
                            true,
                            &mut last_cache_reload,
                            &cache_arc,
                        );
                        break;
                    }
                },
                recv(ticker) -> _ => {
                    if !batch.is_empty() || (cache_dirty_from_usage && last_cache_reload.elapsed() >= Duration::from_secs(1)) {
                        flush_batch(
                            &db,
                            &mut batch,
                            &mut sw,
                            &search_reader,
                            &fields,
                            &mut cache_dirty_from_usage,
                            false,
                            &mut last_cache_reload,
                            &cache_arc,
                        );
                    }
                }
            }
        }
    })
}

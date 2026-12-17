use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::ops::Bound;
use std::time::{SystemTime, UNIX_EPOCH};

use redb::{Database, ReadableDatabase, ReadableTable};
use serde_json::json;
use tantivy::collector::TopDocs;
use tantivy::query::{BooleanQuery, Occur, Query, QueryParser, RangeQuery, TermQuery};
use tantivy::schema::{IndexRecordOption, Value as TantivyVal};
use tantivy::{DocAddress, Index, IndexReader, TantivyDocument, Term};

use super::schema::{
    agent_node_id, decode_json, file_node_id, session_node_id, ActivityLogRow, ActivityLogsPage,
    AgentRow, CliQueryOpts, CommandRow, EdgeMeta, FileNodeDoc, GraphEdgeView, RollupBucket,
    SearchFields, TurnDoc, UsageEventDoc, AGENTS_TABLE, COMMANDS_TABLE, EDGES_IN_TABLE,
    EDGES_OUT_TABLE, FILES_TABLE, LOGS_TABLE, TURNS_TABLE, USAGE_EVENTS_TABLE,
};
use super::writer::load_cache_from_db_for_day;

fn provider_matches(raw: &str, row_provider: &str) -> bool {
    let norm_filter = raw.trim().to_lowercase();
    if norm_filter.is_empty() {
        return true;
    }
    let rp = row_provider.trim().to_lowercase();
    match norm_filter.as_str() {
        "agy" | "antigravity" => rp == "antigravity" || rp == "agy",
        "claude" | "claude-code" => rp == "claude-code" || rp == "claude",
        other => rp == other,
    }
}

pub fn query_latest_session_on_db(db: &Database, project: &str) -> Result<Option<String>, String> {
    if project.is_empty() {
        return Ok(None);
    }
    let rx = db.begin_read().map_err(|e| e.to_string())?;
    let tbl = rx.open_table(AGENTS_TABLE).map_err(|e| e.to_string())?;
    let mut best: Option<(i64, String, String)> = None;
    for item in tbl.iter().map_err(|e| e.to_string())?.flatten() {
        let Some(row) = decode_json::<AgentRow>(item.1.value()) else {
            continue;
        };
        if row.project != project || row.session_id.is_empty() {
            continue;
        }
        let better = match best {
            None => true,
            Some((b_upd, ref b_id, _)) => {
                row.updated_at > b_upd || (row.updated_at == b_upd && row.id < *b_id)
            }
        };
        if better {
            best = Some((row.updated_at, row.id, row.session_id));
        }
    }
    Ok(best.map(|(_, _, sid)| sid))
}

#[allow(clippy::too_many_arguments)]
pub fn query_logs_on_db(
    db: &Database,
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
    let lim = limit.clamp(1, 500);
    let proj = project.filter(|p| !p.is_empty());
    let sess = session.filter(|s| !s.is_empty());
    let q_lower = query.map(str::trim).filter(|q| !q.is_empty()).map(|q| q.to_lowercase());
    let min_ts = since_ms.unwrap_or(0);
    let prov = provider.map(str::trim).filter(|p| !p.is_empty());
    let kind_set: Option<HashSet<&str>> = kinds.and_then(|ks| {
        let s: HashSet<&str> = ks.iter().copied().map(str::trim).filter(|k| !k.is_empty()).collect();
        if s.is_empty() { None } else { Some(s) }
    });

    let rx = db.begin_read().map_err(|e| e.to_string())?;
    let tbl = rx.open_table(LOGS_TABLE).map_err(|e| e.to_string())?;

    let mut rows = Vec::new();
    let collect_row = |row: ActivityLogRow, out: &mut Vec<ActivityLogRow>| -> bool {
        if let Some(p) = proj {
            if row.project != p {
                return false;
            }
        }
        if let Some(s) = sess {
            if row.session_id != s {
                return false;
            }
        }
        if row.ts < min_ts {
            return false;
        }
        if let Some(ref ks) = kind_set {
            if !ks.contains(row.kind.as_str()) {
                return false;
            }
        }
        if let Some(p) = prov {
            if !provider_matches(p, &row.provider) {
                return false;
            }
        }
        if let Some(ref needle) = q_lower {
            let matched = row.title.to_lowercase().contains(needle)
                || row.detail.to_lowercase().contains(needle)
                || row.payload.to_lowercase().contains(needle)
                || row.agent_role.to_lowercase().contains(needle);
            if !matched {
                return false;
            }
        }
        out.push(row);
        out.len() >= lim
    };

    if asc {
        let clamped_min = (min_ts, i64::MIN);
        let start = match cursor {
            Some(c) if c >= clamped_min => Bound::Excluded(c),
            _ => Bound::Included(clamped_min),
        };
        let iter = tbl.range((start, Bound::Unbounded)).map_err(|e| e.to_string())?;
        for item in iter.flatten() {
            let Some(row) = decode_json::<ActivityLogRow>(item.1.value()) else {
                continue;
            };
            if collect_row(row, &mut rows) {
                break;
            }
        }
    } else {
        let min_key = (min_ts, i64::MIN);
        if cursor.is_some_and(|c| c <= min_key) {
            return Ok(ActivityLogsPage {
                rows: Vec::new(),
                next_cursor: None,
            });
        }
        let end = match cursor {
            Some(c) => Bound::Excluded(c),
            None => Bound::Unbounded,
        };
        let start = Bound::Included(min_key);
        let iter = tbl.range((start, end)).map_err(|e| e.to_string())?.rev();
        for item in iter.flatten() {
            let Some(row) = decode_json::<ActivityLogRow>(item.1.value()) else {
                continue;
            };
            if collect_row(row, &mut rows) {
                break;
            }
        }
    }

    let next_cursor = if rows.len() == lim {
        rows.last().map(|r| (r.ts, r.id))
    } else {
        None
    };
    Ok(ActivityLogsPage { rows, next_cursor })
}

pub fn query_agents_on_db(
    db: &Database,
    project: Option<&str>,
    session: Option<&str>,
    limit: usize,
) -> Result<Vec<AgentRow>, String> {
    let lim = limit.clamp(1, 200);
    let proj = project.filter(|p| !p.is_empty());
    let sess = session.filter(|s| !s.is_empty());

    let rx = db.begin_read().map_err(|e| e.to_string())?;
    let tbl = rx.open_table(AGENTS_TABLE).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for item in tbl.iter().map_err(|e| e.to_string())?.flatten() {
        let Some(row) = decode_json::<AgentRow>(item.1.value()) else {
            continue;
        };
        if let Some(p) = proj {
            if row.project != p {
                continue;
            }
        }
        if let Some(s) = sess {
            if row.session_id != s {
                continue;
            }
        }
        out.push(row);
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.id.cmp(&b.id)));
    out.truncate(lim);
    Ok(out)
}

pub fn query_commands_on_db(
    db: &Database,
    project: Option<&str>,
    session: Option<&str>,
    since_ms: Option<i64>,
    asc: bool,
    limit: usize,
) -> Result<Vec<CommandRow>, String> {
    let lim = limit.clamp(1, 500);
    let min_ts = since_ms.unwrap_or(0);
    let proj = project.filter(|p| !p.is_empty());
    let sess = session.filter(|s| !s.is_empty());

    let rx = db.begin_read().map_err(|e| e.to_string())?;
    let tbl = rx.open_table(COMMANDS_TABLE).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for item in tbl.iter().map_err(|e| e.to_string())?.flatten() {
        let Some(row) = decode_json::<CommandRow>(item.1.value()) else {
            continue;
        };
        if let Some(p) = proj {
            if row.project != p {
                continue;
            }
        }
        if let Some(s) = sess {
            if row.session_id != s {
                continue;
            }
        }
        if row.started_at < min_ts {
            continue;
        }
        out.push(row);
    }
    if asc {
        out.sort_by(|a, b| a.started_at.cmp(&b.started_at).then_with(|| a.id.cmp(&b.id)));
    } else {
        out.sort_by(|a, b| b.started_at.cmp(&a.started_at).then_with(|| b.id.cmp(&a.id)));
    }
    out.truncate(lim);
    Ok(out)
}

pub fn query_graph_on_db(
    db: &Database,
    project: Option<&str>,
    session: Option<&str>,
    file: Option<&str>,
    limit: usize,
) -> Result<serde_json::Value, String> {
    let lim = limit.clamp(1, 500);
    let proj = project.filter(|p| !p.is_empty());
    let sess = session.filter(|s| !s.is_empty());
    let file_filter = file.map(|s| s.trim().replace('\\', "/")).filter(|s| !s.is_empty());

    let rx = db.begin_read().map_err(|e| e.to_string())?;
    let agents_tbl = rx.open_table(AGENTS_TABLE).map_err(|e| e.to_string())?;
    let turns_tbl = rx.open_table(TURNS_TABLE).map_err(|e| e.to_string())?;
    let files_tbl = rx.open_table(FILES_TABLE).map_err(|e| e.to_string())?;
    let cmds_tbl = rx.open_table(COMMANDS_TABLE).map_err(|e| e.to_string())?;
    let edges_out = rx.open_table(EDGES_OUT_TABLE).map_err(|e| e.to_string())?;
    let edges_in = rx.open_table(EDGES_IN_TABLE).map_err(|e| e.to_string())?;

    let mut agent_ids: BTreeSet<String> = BTreeSet::new();
    let mut turn_ids: BTreeSet<String> = BTreeSet::new();
    let mut file_ids: BTreeSet<String> = BTreeSet::new();
    let mut cmd_ids: BTreeSet<String> = BTreeSet::new();
    let mut edges: Vec<GraphEdgeView> = Vec::new();
    let mut seen_edges: HashSet<(String, String, String)> = HashSet::new();

    let mut push_edge = |from: &str, kind: &str, to: &str, meta_bytes: &[u8]| {
        if edges.len() >= lim * 4 {
            return;
        }
        let key = (from.to_string(), kind.to_string(), to.to_string());
        if seen_edges.insert(key) {
            let meta = decode_json::<EdgeMeta>(meta_bytes);
            edges.push(GraphEdgeView {
                from: from.to_string(),
                kind: kind.to_string(),
                to: to.to_string(),
                action: meta.as_ref().and_then(|m| m.action.clone()),
                ts: meta.map(|m| m.ts).unwrap_or(0),
            });
        }
    };

    let strip_prefix = |id: &str, pfx: &str| -> String {
        id.strip_prefix(pfx).unwrap_or(id).to_string()
    };

    if let Some(ref rel_q) = file_filter {
        // File-centric causal traversal: file <-touched<- (turn | agent) <-thought<- agent -> ran -> command
        let rel_q_lower = rel_q.to_lowercase();
        let mut target_fnids: Vec<String> = Vec::new();
        for item in files_tbl.iter().map_err(|e| e.to_string())?.flatten() {
            let Some(fdoc) = decode_json::<FileNodeDoc>(item.1.value()) else {
                continue;
            };
            if let Some(p) = proj {
                if fdoc.project != p {
                    continue;
                }
            }
            let norm_path = fdoc.rel_path.replace('\\', "/").to_lowercase();
            if norm_path == rel_q_lower || norm_path.ends_with(&format!("/{rel_q_lower}")) {
                target_fnids.push(fdoc.node_id.clone());
                file_ids.insert(fdoc.node_id);
            }
        }
        if target_fnids.is_empty() {
            if let Some(p) = proj {
                let candidate = file_node_id(p, rel_q);
                if files_tbl.get(candidate.as_str()).ok().flatten().is_some() {
                    target_fnids.push(candidate.clone());
                    file_ids.insert(candidate);
                }
            }
        }

        for fnid in target_fnids {
            let range = edges_in
                .range((fnid.as_str(), "", "")..=(fnid.as_str(), "\u{10ffff}", "\u{10ffff}"))
                .map_err(|e| e.to_string())?;
            for item in range.flatten() {
                let (k_g, meta_v) = item;
                let (to, ekind, from) = k_g.value();
                if ekind != "touched" {
                    continue;
                }
                push_edge(from, ekind, to, meta_v.value());
                if from.starts_with("turn:") {
                    turn_ids.insert(from.to_string());
                    // Trace turn <-thought<- agent
                    let t_in = edges_in
                        .range((from, "thought", "")..=(from, "thought", "\u{10ffff}"))
                        .map_err(|e| e.to_string())?;
                    for ti in t_in.flatten() {
                        let (tk_g, tm) = ti;
                        let (tto, tk, tfrom) = tk_g.value();
                        push_edge(tfrom, tk, tto, tm.value());
                        if tfrom.starts_with("agent:") {
                            agent_ids.insert(strip_prefix(tfrom, "agent:"));
                        }
                    }
                    // Also commands ran from this turn
                    let t_out = edges_out
                        .range((from, "ran", "")..=(from, "ran", "\u{10ffff}"))
                        .map_err(|e| e.to_string())?;
                    for to_it in t_out.flatten() {
                        let (ck_g, cm) = to_it;
                        let (cf, ck, ct) = ck_g.value();
                        push_edge(cf, ck, ct, cm.value());
                        if ct.starts_with("cmd:") {
                            cmd_ids.insert(strip_prefix(ct, "cmd:"));
                        }
                    }
                } else if from.starts_with("agent:") {
                    agent_ids.insert(strip_prefix(from, "agent:"));
                }
            }
        }
        // Also collect commands executed directly by agents touching this file (even before any thinking turn).
        let base_agents: Vec<String> = agent_ids.iter().cloned().collect();
        for aid in base_agents {
            let an = agent_node_id(&aid);
            let out_rng = edges_out
                .range((an.as_str(), "ran", "")..=(an.as_str(), "ran", "\u{10ffff}"))
                .map_err(|e| e.to_string())?;
            for item in out_rng.flatten() {
                let (ek_g, em) = item;
                let (ef, ek, et) = ek_g.value();
                push_edge(ef, ek, et, em.value());
                if et.starts_with("cmd:") {
                    cmd_ids.insert(strip_prefix(et, "cmd:"));
                }
            }
        }
    } else {
        // Session/project causal traversal
        let resolved_sess: Option<String> = match sess {
            Some(s) => Some(s.to_string()),
            None => match proj {
                Some(p) => query_latest_session_on_db(db, p)?,
                None => None,
            },
        };

        if let Some(ref sid) = resolved_sess {
            let snid = session_node_id(sid);
            let s_out = edges_out
                .range((snid.as_str(), "contains", "")..=(snid.as_str(), "contains", "\u{10ffff}"))
                .map_err(|e| e.to_string())?;
            for item in s_out.flatten() {
                let (sk_g, sm) = item;
                let (sf, sk, st) = sk_g.value();
                push_edge(sf, sk, st, sm.value());
                if st.starts_with("agent:") {
                    agent_ids.insert(strip_prefix(st, "agent:"));
                }
            }
        } else {
            for item in agents_tbl.iter().map_err(|e| e.to_string())?.flatten() {
                let Some(arow) = decode_json::<AgentRow>(item.1.value()) else {
                    continue;
                };
                if proj.is_none_or(|p| arow.project == p) {
                    agent_ids.insert(arow.id);
                    if agent_ids.len() >= lim {
                        break;
                    }
                }
            }
        }

        // Expand agents -> spawned (BFS multi-hop) -> thought/touched/ran
        let mut queue: VecDeque<String> = agent_ids.iter().cloned().collect();
        let mut visited_agents: HashSet<String> = HashSet::new();
        while let Some(aid) = queue.pop_front() {
            if !visited_agents.insert(aid.clone()) || visited_agents.len() > lim * 2 {
                continue;
            }
            let an = agent_node_id(&aid);
            let out_rng = edges_out
                .range((an.as_str(), "", "")..=(an.as_str(), "\u{10ffff}", "\u{10ffff}"))
                .map_err(|e| e.to_string())?;
            for item in out_rng.flatten() {
                let (ek_g, em) = item;
                let (ef, ek, et) = ek_g.value();
                push_edge(ef, ek, et, em.value());
                match ek {
                    "spawned" if et.starts_with("agent:") => {
                        let child_id = strip_prefix(et, "agent:");
                        agent_ids.insert(child_id.clone());
                        queue.push_back(child_id);
                    }
                    "thought" if et.starts_with("turn:") => {
                        turn_ids.insert(et.to_string());
                    }
                    "touched" if et.starts_with("file:") => {
                        file_ids.insert(et.to_string());
                    }
                    "ran" if et.starts_with("cmd:") => {
                        cmd_ids.insert(strip_prefix(et, "cmd:"));
                    }
                    _ => {}
                }
            }
        }

        for tid in &turn_ids {
            let t_out = edges_out
                .range((tid.as_str(), "", "")..=(tid.as_str(), "\u{10ffff}", "\u{10ffff}"))
                .map_err(|e| e.to_string())?;
            for item in t_out.flatten() {
                let (ek_g, em) = item;
                let (ef, ek, et) = ek_g.value();
                push_edge(ef, ek, et, em.value());
                match ek {
                    "touched" if et.starts_with("file:") => {
                        file_ids.insert(et.to_string());
                    }
                    "ran" if et.starts_with("cmd:") => {
                        cmd_ids.insert(strip_prefix(et, "cmd:"));
                    }
                    _ => {}
                }
            }
        }
    }

    let mut agents = Vec::new();
    for aid in &agent_ids {
        if let Some(g) = agents_tbl.get(aid.as_str()).map_err(|e| e.to_string())? {
            if let Some(row) = decode_json::<AgentRow>(g.value()) {
                if sess.is_none_or(|s| row.session_id == s) {
                    agents.push(row);
                }
            }
        }
    }
    agents.sort_by(|a, b| a.started_at.cmp(&b.started_at));

    let mut turns = Vec::new();
    for tid in &turn_ids {
        if let Some(g) = turns_tbl.get(tid.as_str()).map_err(|e| e.to_string())? {
            if let Some(t) = decode_json::<TurnDoc>(g.value()) {
                if sess.is_none_or(|s| t.session_id == s) {
                    turns.push(t);
                }
            }
        }
    }
    // Retain newest `lim` turns, then return them chronologically ascending.
    turns.sort_by(|a, b| b.ts.cmp(&a.ts).then_with(|| b.node_id.cmp(&a.node_id)));
    let truncated = turns.len() > lim;
    turns.truncate(lim);
    turns.reverse();

    let mut files = Vec::new();
    for fnid in &file_ids {
        if let Some(g) = files_tbl.get(fnid.as_str()).map_err(|e| e.to_string())? {
            if let Some(f) = decode_json::<FileNodeDoc>(g.value()) {
                files.push(f);
            }
        }
    }
    files.sort_by(|a, b| b.last_ts.cmp(&a.last_ts));

    let mut commands = Vec::new();
    for cid in &cmd_ids {
        if let Some(g) = cmds_tbl.get(cid.as_str()).map_err(|e| e.to_string())? {
            if let Some(c) = decode_json::<CommandRow>(g.value()) {
                if sess.is_none_or(|s| c.session_id == s) {
                    commands.push(c);
                }
            }
        }
    }
    commands.sort_by(|a, b| a.started_at.cmp(&b.started_at));

    let mut retained_nodes: HashSet<String> = HashSet::new();
    for a in &agents {
        retained_nodes.insert(agent_node_id(&a.id));
        if !a.session_id.is_empty() {
            retained_nodes.insert(session_node_id(&a.session_id));
        }
    }
    for t in &turns {
        retained_nodes.insert(t.node_id.clone());
    }
    for f in &files {
        retained_nodes.insert(f.node_id.clone());
    }
    for c in &commands {
        retained_nodes.insert(super::schema::cmd_node_id(&c.id));
    }
    edges.retain(|e| retained_nodes.contains(&e.from) && retained_nodes.contains(&e.to));
    edges.sort_by(|a, b| a.ts.cmp(&b.ts));

    Ok(json!({
        "ok": true,
        "kind": "graph",
        "project": proj,
        "sessionId": sess,
        "file": file_filter,
        "agents": agents,
        "turns": turns,
        "files": files,
        "commands": commands,
        "edges": edges,
        "truncated": truncated
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn query_search_on_index(
    index: &Index,
    reader: &IndexReader,
    fields: &SearchFields,
    q: Option<&str>,
    project: Option<&str>,
    session: Option<&str>,
    provider: Option<&str>,
    since_ms: Option<i64>,
    limit: usize,
) -> Result<serde_json::Value, String> {
    let query_str = q.map(str::trim).unwrap_or("");
    if query_str.is_empty() {
        return Ok(json!({
            "ok": true,
            "kind": "search",
            "query": "",
            "rows": [],
            "truncated": false
        }));
    }
    let lim = limit.clamp(1, 500);
    let proj = project.filter(|p| !p.is_empty());
    let sess = session.filter(|s| !s.is_empty());
    let prov = provider.map(str::trim).filter(|p| !p.is_empty());
    let min_ts = since_ms.unwrap_or(0);

    let _ = reader.reload();
    let searcher = reader.searcher();
    let parser = QueryParser::for_index(index, vec![fields.title, fields.body]);
    let (text_query, _errs) = parser.parse_query_lenient(query_str);

    // Apply structured filters inside Tantivy BooleanQuery before TopDocs so high-scoring
    // hits from other projects/sessions/providers never evict valid matches.
    let mut clauses: Vec<(Occur, Box<dyn Query>)> = vec![(Occur::Must, text_query)];
    if let Some(p) = proj {
        clauses.push((
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.project, p),
                IndexRecordOption::Basic,
            )),
        ));
    }
    if let Some(s) = sess {
        clauses.push((
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.session_id, s),
                IndexRecordOption::Basic,
            )),
        ));
    }
    if let Some(pr) = prov {
        let norm = pr.to_lowercase();
        let alts: Vec<&str> = match norm.as_str() {
            "agy" | "antigravity" => vec!["antigravity", "agy"],
            "claude" | "claude-code" => vec!["claude-code", "claude"],
            other => vec![other],
        };
        let sub: Vec<Box<dyn Query>> = alts
            .into_iter()
            .map(|a| {
                Box::new(TermQuery::new(
                    Term::from_field_text(fields.provider, a),
                    IndexRecordOption::Basic,
                )) as Box<dyn Query>
            })
            .collect();
        clauses.push((Occur::Must, Box::new(BooleanQuery::union(sub))));
    }
    if min_ts > 0 {
        clauses.push((
            Occur::Must,
            Box::new(RangeQuery::new(
                Bound::Included(Term::from_field_i64(fields.ts, min_ts)),
                Bound::Unbounded,
            )),
        ));
    }
    let combined = BooleanQuery::new(clauses);
    let top_docs: Vec<(f32, DocAddress)> = searcher
        .search(&combined, &TopDocs::with_limit(lim + 1).order_by_score())
        .map_err(|e| format!("Tantivy search failed: {e}"))?;

    let mut hits = Vec::new();
    let get_str = |doc: &TantivyDocument, f| -> String {
        doc.get_first(f)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };

    for (score, addr) in top_docs {
        let Ok(doc) = searcher.doc::<TantivyDocument>(addr) else {
            continue;
        };
        let row_proj = get_str(&doc, fields.project);
        let row_sess = get_str(&doc, fields.session_id);
        let row_prov = get_str(&doc, fields.provider);
        let row_ts = doc.get_first(fields.ts).and_then(|v| v.as_i64()).unwrap_or(0);
        hits.push(json!({
            "score": score,
            "docId": get_str(&doc, fields.doc_id),
            "docKind": get_str(&doc, fields.doc_kind),
            "project": row_proj,
            "sessionId": row_sess,
            "agentId": get_str(&doc, fields.agent_id),
            "relPath": get_str(&doc, fields.rel_path),
            "provider": row_prov,
            "ts": row_ts,
            "title": get_str(&doc, fields.title),
            "body": get_str(&doc, fields.body),
        }));
        if hits.len() >= lim {
            break;
        }
    }

    let truncated = hits.len() == lim && searcher
        .search(&combined, &TopDocs::with_limit(lim + 1).order_by_score())
        .map(|v| v.len() > lim)
        .unwrap_or(false);
    Ok(json!({
        "ok": true,
        "kind": "search",
        "query": query_str,
        "rows": hits,
        "truncated": truncated
    }))
}

pub fn query_cli_on_handles(
    db: &Database,
    search: Option<(&Index, &IndexReader, &SearchFields)>,
    kind: &str,
    opts: &CliQueryOpts<'_>,
) -> Result<serde_json::Value, String> {
    let lim = opts.limit.clamp(1, 500);
    let project = opts.project;
    let session = opts.session;
    let since_ms = opts.since_ms;
    let provider = opts.provider;

    match kind {
        "commands" => {
            let rows = query_commands_on_db(db, project, session, since_ms, false, lim)?;
            let truncated = rows.len() == lim;
            Ok(json!({ "ok": true, "kind": "commands", "rows": rows, "truncated": truncated }))
        }
        "agents" => {
            let rows = query_agents_on_db(db, project, session, lim)?;
            let truncated = rows.len() == lim;
            Ok(json!({ "ok": true, "kind": "agents", "rows": rows, "truncated": truncated }))
        }
        "timeline" => {
            let kind_refs: Option<Vec<&str>> =
                opts.kinds.map(|ks| ks.iter().map(|s| s.as_str()).collect());
            let page = query_logs_on_db(
                db,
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
            let log_page = query_logs_on_db(
                db,
                project,
                session,
                None,
                cutoff,
                opts.cursor,
                (lim + 1).min(500),
                Some(active_kinds),
                provider,
                true,
            )?;
            let cmd_since = opts
                .cursor
                .map(|(c_ts, _)| match cutoff {
                    Some(c) => c.max(c_ts.saturating_add(1)),
                    None => c_ts.saturating_add(1),
                })
                .or(cutoff);
            let cmd_rows_raw = query_commands_on_db(db, project, session, cmd_since, true, (lim + 1).min(500))?;
            let prov_filter = provider.map(str::trim).filter(|p| !p.is_empty());

            // (ts, ord: 0=command | 1=log, id, value)
            let mut items: Vec<(i64, u8, i64, serde_json::Value)> =
                Vec::with_capacity(log_page.rows.len() + cmd_rows_raw.len());
            for row in &log_page.rows {
                let mut val = serde_json::to_value(row).unwrap_or_default();
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("rowType".into(), json!("log"));
                }
                items.push((row.ts, 1, row.id, val));
            }
            for cmd in cmd_rows_raw {
                if let Some(pf) = prov_filter {
                    if !provider_matches(pf, &cmd.provider) {
                        continue;
                    }
                }
                let ts = cmd.started_at;
                let mut val = serde_json::to_value(&cmd).unwrap_or_default();
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("rowType".into(), json!("command"));
                }
                items.push((ts, 0, 0, val));
            }
            items.sort_by_key(|(ts, ord, id, _)| (*ts, *ord, *id));

            let has_more = items.len() > lim;
            if has_more {
                // Keep full ms boundary if cutting on a command so next page (`cmd.started_at > T`) skips cleanly.
                let mut keep = lim;
                if items[keep - 1].1 == 0 {
                    let tie_ts = items[keep - 1].0;
                    while keep < items.len() && items[keep].0 == tie_ts && items[keep].1 == 0 {
                        keep += 1;
                    }
                }
                items.truncate(keep);
            }
            let truncated = has_more;
            let next_cursor = if has_more {
                items.last().map(|(ts, ord, id, _)| {
                    if *ord == 0 {
                        (*ts, 0)
                    } else {
                        (*ts, *id)
                    }
                })
            } else {
                None
            };
            let merged: Vec<serde_json::Value> = items.into_iter().map(|(_, _, _, v)| v).collect();
            Ok(json!({
                "ok": true,
                "kind": "skill",
                "mode": mode,
                "rows": merged,
                "nextCursor": next_cursor,
                "truncated": truncated
            }))
        }
        "graph" => query_graph_on_db(db, project, session, opts.file, lim),
        "search" => match search {
            Some((idx, reader, fields)) => {
                query_search_on_index(idx, reader, fields, opts.q, project, session, provider, since_ms, lim)
            }
            None => Ok(json!({
                "ok": true,
                "kind": "search",
                "query": opts.q.unwrap_or(""),
                "rows": [],
                "truncated": false
            })),
        },
        "summary" => {
            if let Some(sess) = session.filter(|s| !s.is_empty()) {
                let rx = db.begin_read().map_err(|e| e.to_string())?;
                let tbl = rx.open_table(USAGE_EVENTS_TABLE).map_err(|e| e.to_string())?;
                let mut total = RollupBucket::default();
                let mut by_day: HashMap<String, RollupBucket> = HashMap::new();
                for item in tbl.iter().map_err(|e| e.to_string())?.flatten() {
                    let (k_sess, _, _) = item.0.value();
                    let Some(u) = decode_json::<UsageEventDoc>(item.1.value()) else {
                        continue;
                    };
                    let doc_sess = if u.session_id.is_empty() {
                        k_sess
                    } else {
                        u.session_id.as_str()
                    };
                    if doc_sess != sess && k_sess != sess {
                        continue;
                    }
                    total.tokens_in += u.tokens_in;
                    total.tokens_out += u.tokens_out;
                    total.cache_write += u.cache_write;
                    total.cache_read += u.cache_read;
                    total.cost_usd += u.cost_usd;

                    let day_s = if u.day.is_empty() {
                        super::day_from_ms(u.ts)
                    } else {
                        u.day
                    };
                    let entry = by_day.entry(day_s).or_default();
                    entry.tokens_in += u.tokens_in;
                    entry.tokens_out += u.tokens_out;
                    entry.cache_write += u.cache_write;
                    entry.cache_read += u.cache_read;
                    entry.cost_usd += u.cost_usd;
                }
                return Ok(json!({
                    "ok": true,
                    "kind": "summary",
                    "sessionId": sess,
                    "total": total,
                    "byDay": by_day
                }));
            }
            let cache = load_cache_from_db_for_day(db, None);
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

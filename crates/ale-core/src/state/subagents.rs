use std::collections::{HashMap, HashSet};
use serde::Serialize;

use crate::db::{ActivityLogRow, AgentRow};

const AGENT_IDLE_TTL_MS: i64 = 25_000;
const TIMELINE_MAX: usize = 200;

const PALETTE: &[&str] = &[
    "#6366f1", "#10b981", "#f59e0b", "#ec4899", "#06b6d4", "#8b5cf6", "#f97316", "#14b8a6",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub role: String,
    pub type_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_conv_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_conv_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub color: String,
    pub is_main: bool,
    pub status: String,
    pub last_activity_at: i64,
    pub started_at: i64,
    pub input_tokens: u64,
    pub context_tokens: u64,
    pub latest_cache_read_tokens: u64,
    pub cache_read_tokens: u64,
    pub output_tokens: u64,
    pub turns: u64,
    pub files_touched: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_thinking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_action: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEvent {
    pub id: String,
    pub timestamp: i64,
    pub agent_id: String,
    pub agent_role: String,
    pub agent_color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_conv_id: Option<String>,
    pub kind: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenMetrics {
    pub context_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_provider: Option<String>,
    pub latest_cache_read_tokens: u64,
    pub cache_hit_pct: u64,
    pub cache_read_tokens: u64,
    pub output_tokens: u64,
    pub total_turns: u64,
}

#[derive(Debug, Default)]
pub struct SubagentRegistry {
    agents: HashMap<String, AgentInfo>,
    parents: HashMap<String, String>,
    seen_step_keys: HashSet<String>,
    touched_files: HashMap<String, HashSet<String>>,
    timeline: Vec<TimelineEvent>,
    timeline_seq: u64,
    persisted_seq: u64,
    color_idx: usize,
}

impl SubagentRegistry {
    pub fn clear(&mut self) {
        self.agents.clear();
        self.parents.clear();
        self.seen_step_keys.clear();
        self.touched_files.clear();
        self.timeline.clear();
    }

    pub fn has_agent(&self, id: &str) -> bool {
        self.agents.contains_key(id)
    }

    pub fn has_parent(&self, id: &str) -> bool {
        self.parents.contains_key(id)
    }

    pub fn register_parent(&mut self, child_id: &str, parent_id: &str) {
        if child_id == parent_id {
            return;
        }
        self.parents.insert(child_id.to_string(), parent_id.to_string());
        let root = self.resolve_root(child_id);
        if let Some(agent) = self.agents.get_mut(child_id) {
            agent.parent_conv_id = Some(parent_id.to_string());
            agent.root_conv_id = Some(root);
            agent.is_main = false;
        }
    }

    pub fn resolve_root(&self, id: &str) -> String {
        let mut cur = id.to_string();
        let mut hops = 0;
        while let Some(p) = self.parents.get(&cur) {
            if p == &cur || hops > 12 {
                break;
            }
            cur = p.clone();
            hops += 1;
        }
        cur
    }

    fn next_color(&mut self) -> String {
        let c = PALETTE[self.color_idx % PALETTE.len()];
        self.color_idx += 1;
        c.to_string()
    }

    pub fn ensure_agent(
        &mut self,
        id: &str,
        provider: Option<&str>,
        role: Option<&str>,
        model: Option<&str>,
        now_ms: i64,
    ) -> AgentInfo {
        let root = self.resolve_root(id);
        let parent = self.parents.get(id).cloned();
        if !self.agents.contains_key(id) {
            let color = self.next_color();
            let role_str = role
                .filter(|r| !r.is_empty())
                .unwrap_or(match provider {
                    Some("claude-code") => "Claude Code",
                    Some("codex") => "Codex CLI",
                    _ => "Antigravity",
                })
                .to_string();
            let info = AgentInfo {
                id: id.to_string(),
                role: role_str.clone(),
                type_name: provider.unwrap_or("agent").to_string(),
                provider: provider.map(|s| s.to_string()),
                root_conv_id: Some(root),
                parent_conv_id: parent,
                restored: None,
                model: model.map(|s| s.to_string()),
                color,
                is_main: self.parents.get(id).is_none(),
                status: "working".to_string(),
                last_activity_at: now_ms,
                started_at: now_ms,
                input_tokens: 0,
                context_tokens: 0,
                latest_cache_read_tokens: 0,
                cache_read_tokens: 0,
                output_tokens: 0,
                turns: 0,
                files_touched: 0,
                last_thinking: None,
                active_file: None,
                active_action: None,
            };
            self.agents.insert(id.to_string(), info);
        }
        let a = self.agents.get_mut(id).unwrap();
        a.restored = None;
        a.status = "working".to_string();
        a.last_activity_at = now_ms;
        if let Some(m) = model.filter(|s| !s.is_empty()) {
            a.model = Some(m.to_string());
        }
        if let Some(p) = provider.filter(|s| !s.is_empty()) {
            a.provider = Some(p.to_string());
        }
        a.clone()
    }

    pub fn record_turn_metrics(
        &mut self,
        conv_id: &str,
        provider: &str,
        step_key: Option<&str>,
        model: Option<&str>,
        input_tokens: u64,
        cache_read_tokens: u64,
        context_tokens: u64,
        output_tokens: Option<u64>,
        now_ms: i64,
    ) -> bool {
        let is_new_step = if let Some(sk) = step_key {
            let full = format!("{conv_id}:{sk}");
            self.seen_step_keys.insert(full)
        } else {
            true
        };
        if !is_new_step {
            let mut changed = false;
            if let Some(a) = self.agents.get_mut(conv_id) {
                if context_tokens > a.context_tokens {
                    a.context_tokens = context_tokens;
                    changed = true;
                }
                if cache_read_tokens > a.latest_cache_read_tokens {
                    a.cache_read_tokens += cache_read_tokens - a.latest_cache_read_tokens;
                    a.latest_cache_read_tokens = cache_read_tokens;
                    changed = true;
                }
                if let Some(out) = output_tokens {
                    if out > 0 && out > a.output_tokens {
                        a.output_tokens = out;
                        changed = true;
                    }
                }
                if changed {
                    a.last_activity_at = now_ms;
                }
            }
            return changed;
        }
        self.ensure_agent(conv_id, Some(provider), None, model, now_ms);
        if let Some(a) = self.agents.get_mut(conv_id) {
            a.turns += 1;
            a.input_tokens += input_tokens;
            a.cache_read_tokens += cache_read_tokens;
            a.latest_cache_read_tokens = cache_read_tokens;
            a.context_tokens = context_tokens;
            if let Some(out) = output_tokens {
                a.output_tokens += out;
            }
        }
        true
    }

    pub fn record_file_touch(
        &mut self,
        conv_id: &str,
        rel_path: &str,
        verb: &str,
        action: &str,
        provider: &str,
        now_ms: i64,
    ) {
        let agent = self.ensure_agent(conv_id, Some(provider), None, None, now_ms);
        let set = self.touched_files.entry(conv_id.to_string()).or_default();
        set.insert(rel_path.to_string());
        let count = set.len() as u64;
        if let Some(a) = self.agents.get_mut(conv_id) {
            a.files_touched = count;
            a.active_file = Some(rel_path.to_string());
            a.active_action = Some(action.to_string());
        }
        self.push_timeline(
            conv_id,
            &agent.role,
            &agent.color,
            Some(provider),
            agent.root_conv_id.as_deref(),
            "file",
            format!("{verb} {rel_path}"),
            None,
            now_ms,
        );
    }

    pub fn record_thinking(
        &mut self,
        conv_id: &str,
        provider: &str,
        text: &str,
        now_ms: i64,
    ) {
        let snippet: String = text.trim().chars().take(180).collect();
        if snippet.is_empty() {
            return;
        }
        let agent = self.ensure_agent(conv_id, Some(provider), None, None, now_ms);
        if let Some(a) = self.agents.get_mut(conv_id) {
            a.last_thinking = Some(snippet.clone());
        }
        self.push_timeline(
            conv_id,
            &agent.role,
            &agent.color,
            Some(provider),
            agent.root_conv_id.as_deref(),
            "thinking",
            snippet,
            None,
            now_ms,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn push_timeline(
        &mut self,
        agent_id: &str,
        agent_role: &str,
        agent_color: &str,
        provider: Option<&str>,
        root_conv_id: Option<&str>,
        kind: &str,
        title: String,
        detail: Option<String>,
        timestamp: i64,
    ) {
        self.timeline_seq += 1;
        let id = format!("tl-{timestamp}-{}", self.timeline_seq);
        self.timeline.push(TimelineEvent {
            id,
            timestamp,
            agent_id: agent_id.to_string(),
            agent_role: agent_role.to_string(),
            agent_color: agent_color.to_string(),
            provider: provider.map(|s| s.to_string()),
            root_conv_id: root_conv_id.map(|s| s.to_string()),
            kind: kind.to_string(),
            title,
            detail,
        });
        if self.timeline.len() > TIMELINE_MAX {
            let excess = self.timeline.len() - TIMELINE_MAX;
            self.timeline.drain(0..excess);
        }
    }

    pub fn hydrate_restored(&mut self, agents: Vec<AgentRow>, logs: Vec<ActivityLogRow>) {
        for row in agents {
            if self.agents.contains_key(&row.id) {
                continue;
            }
            let root = if row.session_id.is_empty() {
                row.id.clone()
            } else {
                row.session_id.clone()
            };
            let color = if row.color.is_empty() {
                self.next_color()
            } else {
                row.color
            };
            self.agents.insert(
                row.id.clone(),
                AgentInfo {
                    id: row.id,
                    role: row.role,
                    type_name: row.type_name,
                    provider: if row.provider.is_empty() { None } else { Some(row.provider) },
                    root_conv_id: Some(root),
                    parent_conv_id: None,
                    restored: Some(true),
                    model: if row.model.is_empty() { None } else { Some(row.model) },
                    color,
                    is_main: row.is_main,
                    status: "idle".to_string(),
                    last_activity_at: row.updated_at,
                    started_at: row.started_at,
                    input_tokens: row.input_tokens,
                    context_tokens: 0,
                    latest_cache_read_tokens: 0,
                    cache_read_tokens: row.cache_read_tokens,
                    output_tokens: row.output_tokens,
                    turns: row.turns,
                    files_touched: row.files_touched,
                    last_thinking: if row.last_thinking.is_empty() {
                        None
                    } else {
                        Some(row.last_thinking)
                    },
                    active_file: None,
                    active_action: None,
                },
            );
        }
        for log in logs.into_iter().rev() {
            let root = if log.session_id.is_empty() {
                None
            } else {
                Some(log.session_id)
            };
            self.timeline.push(TimelineEvent {
                id: format!("db-{}", log.id),
                timestamp: log.ts,
                agent_id: log.agent_id,
                agent_role: if log.agent_role.is_empty() {
                    "Agent".to_string()
                } else {
                    log.agent_role
                },
                agent_color: if log.agent_color.is_empty() {
                    "#6366f1".to_string()
                } else {
                    log.agent_color
                },
                provider: None,
                root_conv_id: root,
                kind: log.kind,
                title: if log.title.is_empty() {
                    log.payload.chars().take(120).collect()
                } else {
                    log.title
                },
                detail: if log.detail.is_empty() { None } else { Some(log.detail) },
            });
        }
        if self.timeline.len() > TIMELINE_MAX {
            let excess = self.timeline.len() - TIMELINE_MAX;
            self.timeline.drain(0..excess);
        }
    }

    pub fn expire_stale_working(&mut self, now_ms: i64) -> bool {
        let mut changed = false;
        for a in self.agents.values_mut() {
            if a.status == "working" && now_ms - a.last_activity_at > AGENT_IDLE_TTL_MS {
                a.status = "idle".to_string();
                a.active_file = None;
                a.active_action = None;
                changed = true;
            }
        }
        changed
    }

    pub fn drain_unpersisted_timeline(&mut self) -> Vec<TimelineEvent> {
        let mut out = Vec::new();
        for ev in &self.timeline {
            if let Some(seq_str) = ev.id.rsplit('-').next() {
                if let Ok(seq) = seq_str.parse::<u64>() {
                    if ev.id.starts_with("tl-") && seq > self.persisted_seq {
                        self.persisted_seq = seq;
                        out.push(ev.clone());
                    }
                }
            }
        }
        out
    }

    pub fn get_agents(&self) -> Vec<AgentInfo> {
        let mut list: Vec<AgentInfo> = self.agents.values().cloned().collect();
        list.sort_by(|a, b| b.last_activity_at.cmp(&a.last_activity_at));
        list
    }

    pub fn get_timeline(&self) -> Vec<TimelineEvent> {
        let mut list = self.timeline.clone();
        list.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
        list
    }

    pub fn get_token_metrics(&self) -> TokenMetrics {
        let mut out = TokenMetrics::default();
        let mut latest_ts = 0i64;
        let mut latest_ctx = 0u64;
        let mut latest_cache = 0u64;
        for a in self.agents.values() {
            if a.restored == Some(true) {
                continue;
            }
            out.cache_read_tokens += a.cache_read_tokens;
            out.output_tokens += a.output_tokens;
            out.total_turns += a.turns;
            if a.last_activity_at >= latest_ts && a.context_tokens > 0 {
                latest_ts = a.last_activity_at;
                latest_ctx = a.context_tokens;
                latest_cache = a.latest_cache_read_tokens;
                out.active_model = a.model.clone();
                out.active_provider = a.provider.clone();
            }
        }
        out.context_tokens = latest_ctx;
        out.latest_cache_read_tokens = latest_cache;
        out.cache_hit_pct = if latest_ctx > 0 {
            ((latest_cache * 100) / latest_ctx).min(100)
        } else {
            0
        };
        out
    }
}

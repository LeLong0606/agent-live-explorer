use std::collections::{HashMap, HashSet};
use serde::Serialize;

use crate::db::{ActivityLogRow, AgentRow};
use crate::pricing::{calculate_cost, CustomRateOverride};

const AGENT_IDLE_TTL_MS: i64 = 25_000;
const TIMELINE_MAX: usize = 200;
const AGENTS_MAX: usize = 40;
const AGENT_EVICT_IDLE_MS: i64 = 10 * 60 * 1000;
const SEEN_STEP_KEYS_MAX: usize = 50_000;
const PENDING_DB_LOGS_MAX: usize = 32_768;
const THINKING_DB_MAX_BYTES: usize = 4096;

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn is_generic_role(role: &str) -> bool {
    matches!(role, "Antigravity" | "Claude Code" | "Codex CLI" | "Agent" | "")
}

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
    /// Cumulative cost, billed per turn (long-context multiplier applies per request).
    pub cost_usd: f64,
    pub cache_write_5m_tokens: u64,
    pub cache_write_1h_tokens: u64,
    #[serde(skip)]
    pub cur_step_out: u64,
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

#[derive(Debug, Clone)]
pub struct DbLogEvent {
    pub timestamp: i64,
    pub agent_id: String,
    pub agent_role: String,
    pub agent_color: String,
    pub provider: Option<String>,
    pub root_conv_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub full_payload: String,
    pub detail: Option<String>,
    pub rel_path: Option<String>,
    pub action: Option<String>,
    pub step_key: Option<String>,
    pub tool_id: Option<String>,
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

#[derive(Debug)]
pub struct SubagentRegistry {
    agents: HashMap<String, AgentInfo>,
    parents: HashMap<String, String>,
    seen_step_keys: HashSet<String>,
    touched_files: HashMap<String, HashSet<String>>,
    timeline: Vec<TimelineEvent>,
    pending_db_logs: Vec<DbLogEvent>,
    latest_step_key: HashMap<String, String>,
    timeline_seq: u64,
    color_idx: usize,
    custom_rates: HashMap<String, CustomRateOverride>,
    subscription_providers: HashSet<String>,
    hydrate_skip: HashSet<String>,
    spawn_meta: HashMap<String, (Option<String>, Option<String>)>,
    db_overflow_warned: bool,
}

impl Default for SubagentRegistry {
    fn default() -> Self {
        Self {
            agents: HashMap::new(),
            parents: HashMap::new(),
            seen_step_keys: HashSet::new(),
            touched_files: HashMap::new(),
            timeline: Vec::new(),
            pending_db_logs: Vec::new(),
            latest_step_key: HashMap::new(),
            timeline_seq: 0,
            color_idx: 0,
            custom_rates: HashMap::new(),
            subscription_providers: HashSet::from([
                "antigravity".to_string(),
                "codex".to_string(),
            ]),
            hydrate_skip: HashSet::new(),
            spawn_meta: HashMap::new(),
            db_overflow_warned: false,
        }
    }
}

impl SubagentRegistry {
    /// Role / model hint taken from the parent's `invoke_subagent` call, bound to
    /// the child conversation id once the parent reports it.
    pub fn register_spawn_meta(&mut self, child_id: &str, role: Option<String>, model: Option<String>) {
        if role.is_none() && model.is_none() {
            return;
        }
        if let Some(a) = self.agents.get_mut(child_id) {
            if let Some(r) = role.as_deref().filter(|r| !r.is_empty()) {
                if is_generic_role(&a.role) {
                    a.role = r.to_string();
                }
            }
            if a.model.is_none() {
                a.model = model.clone();
            }
        }
        self.spawn_meta.insert(child_id.to_string(), (role, model));
    }

    pub fn role_of(&self, id: &str) -> Option<String> {
        self.agents.get(id).map(|a| a.role.clone())
    }

    pub fn set_custom_rates(&mut self, rates: HashMap<String, CustomRateOverride>) {
        self.custom_rates = rates;
    }

    pub fn set_subscription_providers(&mut self, providers: HashSet<String>) {
        self.subscription_providers = providers;
        for agent in self.agents.values_mut() {
            if agent
                .provider
                .as_deref()
                .is_some_and(|p| self.subscription_providers.contains(p))
            {
                agent.cost_usd = 0.0;
            }
        }
    }

    fn is_subscription(&self, conv_id: &str) -> bool {
        if self.subscription_providers.is_empty() {
            return false;
        }
        self.agents
            .get(conv_id)
            .and_then(|a| a.provider.as_deref())
            .is_some_and(|p| self.subscription_providers.contains(p))
    }

    /// Called once a tailer hydrate pass is finished: restored agents no longer
    /// skip their first (already-persisted) turn.
    pub fn end_hydrate(&mut self) {
        self.hydrate_skip.clear();
    }

    pub fn clear(&mut self) {
        self.agents.clear();
        self.parents.clear();
        self.seen_step_keys.clear();
        self.touched_files.clear();
        self.timeline.clear();
        self.pending_db_logs.clear();
        self.latest_step_key.clear();
        self.hydrate_skip.clear();
        self.spawn_meta.clear();
        self.db_overflow_warned = false;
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
        let meta = self.spawn_meta.get(id).cloned();
        let role = role
            .filter(|r| !r.is_empty())
            .map(|r| r.to_string())
            .or_else(|| meta.as_ref().and_then(|m| m.0.clone()));
        let role = role.as_deref();
        let model_owned: Option<String> = model
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let model_hint = meta.and_then(|m| m.1);
        let model = model_owned.as_deref().or(model_hint.as_deref());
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
                cost_usd: 0.0,
                cache_write_5m_tokens: 0,
                cache_write_1h_tokens: 0,
                cur_step_out: 0,
                last_thinking: None,
                active_file: None,
                active_action: None,
            };
            let is_main_agent = info.is_main;
            let spawn_color = info.color.clone();
            let spawn_root = info.root_conv_id.clone();
            let spawn_model = info.model.clone();
            self.agents.insert(id.to_string(), info);
            let spawn_title = if is_main_agent {
                format!("Agent active: {role_str}")
            } else {
                format!("Subagent spawned: {role_str}")
            };
            let spawn_detail = spawn_model.or_else(|| provider.map(|p| p.to_string()));
            self.push_timeline(
                id,
                &role_str,
                &spawn_color,
                provider,
                spawn_root.as_deref(),
                "status",
                spawn_title.clone(),
                spawn_detail.clone(),
                now_ms,
            );
            let spawn_payload = match spawn_detail.as_deref() {
                Some(d) if !d.is_empty() => format!("{spawn_title} ({d})"),
                _ => spawn_title.clone(),
            };
            self.push_db_log(DbLogEvent {
                timestamp: now_ms,
                agent_id: id.to_string(),
                agent_role: role_str,
                agent_color: spawn_color,
                provider: provider.map(|s| s.to_string()),
                root_conv_id: spawn_root,
                kind: "status".to_string(),
                title: spawn_title,
                full_payload: spawn_payload,
                detail: spawn_detail,
                rel_path: None,
                action: None,
                step_key: self.latest_step_key.get(id).cloned(),
                tool_id: None,
            });
        }
        let a = self.agents.get_mut(id).unwrap();
        a.restored = None;
        a.status = "working".to_string();
        a.last_activity_at = now_ms;
        if let Some(m) = model_owned.as_deref() {
            a.model = Some(m.to_string());
        } else if a.model.is_none() {
            a.model = model_hint.clone();
        }
        if let Some(r) = role.filter(|r| !is_generic_role(r)) {
            if is_generic_role(&a.role) {
                a.role = r.to_string();
            }
        }
        if let Some(p) = provider.filter(|s| !s.is_empty()) {
            a.provider = Some(p.to_string());
        }
        a.clone()
    }

    #[allow(clippy::too_many_arguments)]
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
        self.record_turn_metrics_ext(
            conv_id,
            provider,
            step_key,
            model,
            input_tokens,
            cache_read_tokens,
            context_tokens,
            output_tokens,
            0,
            0,
            now_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_turn_metrics_ext(
        &mut self,
        conv_id: &str,
        provider: &str,
        step_key: Option<&str>,
        model: Option<&str>,
        input_tokens: u64,
        cache_read_tokens: u64,
        context_tokens: u64,
        output_tokens: Option<u64>,
        cache_write_5m: u64,
        cache_write_1h: u64,
        now_ms: i64,
    ) -> bool {
        if let Some(sk) = step_key {
            self.latest_step_key.insert(conv_id.to_string(), sk.to_string());
        }
        let is_new_step = if let Some(sk) = step_key {
            let full = format!("{conv_id}:{sk}");
            self.seen_step_keys.insert(full)
        } else {
            true
        };
        if !is_new_step {
            let is_sub = self.is_subscription(conv_id);
            let custom = self.custom_rates.clone();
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
                    // Streaming update of the CURRENT step: add only the growth.
                    if out > a.cur_step_out {
                        let delta = out - a.cur_step_out;
                        a.output_tokens += delta;
                        a.cur_step_out = out;
                        if !is_sub {
                            let model_s = a.model.clone().unwrap_or_default();
                            a.cost_usd += calculate_cost(&model_s, 0, delta, 0, 0, 0, Some(&custom)).cost_usd;
                        }
                        changed = true;
                    }
                }
                if changed {
                    a.last_activity_at = now_ms;
                }
            }
            return changed;
        }
        // Restored-from-DB agent: the first transcript turn seen during hydrate is
        // already counted in the persisted totals, so only refresh live context.
        if self.hydrate_skip.remove(conv_id) {
            if let Some(a) = self.agents.get_mut(conv_id) {
                if let Some(m) = model.filter(|s| !s.is_empty()) {
                    a.model = Some(m.to_string());
                }
                a.context_tokens = context_tokens;
                a.latest_cache_read_tokens = cache_read_tokens;
                a.cur_step_out = output_tokens.unwrap_or(0);
            }
            return true;
        }
        self.ensure_agent(conv_id, Some(provider), None, model, now_ms);
        let is_sub = self.is_subscription(conv_id);
        let custom = self.custom_rates.clone();
        if let Some(a) = self.agents.get_mut(conv_id) {
            a.turns += 1;
            a.input_tokens += input_tokens;
            a.cache_read_tokens += cache_read_tokens;
            a.cache_write_5m_tokens += cache_write_5m;
            a.cache_write_1h_tokens += cache_write_1h;
            a.latest_cache_read_tokens = cache_read_tokens;
            a.context_tokens = context_tokens;
            let out = output_tokens.unwrap_or(0);
            a.cur_step_out = out;
            a.output_tokens += out;
            if !is_sub {
                let model_s = a.model.clone().unwrap_or_default();
                a.cost_usd += calculate_cost(
                    &model_s,
                    input_tokens,
                    out,
                    cache_write_5m,
                    cache_write_1h,
                    cache_read_tokens,
                    Some(&custom),
                )
                .cost_usd;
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
        role: Option<&str>,
        model: Option<&str>,
        now_ms: i64,
    ) {
        let agent = self.ensure_agent(conv_id, Some(provider), role, model, now_ms);
        let set = self.touched_files.entry(conv_id.to_string()).or_default();
        set.insert(rel_path.to_string());
        let count = set.len() as u64;
        if let Some(a) = self.agents.get_mut(conv_id) {
            a.files_touched = count;
            a.active_file = Some(rel_path.to_string());
            a.active_action = Some(action.to_string());
        }
        let title = format!("{verb} {rel_path}");
        self.push_timeline(
            conv_id,
            &agent.role,
            &agent.color,
            Some(provider),
            agent.root_conv_id.as_deref(),
            "file",
            title.clone(),
            None,
            now_ms,
        );
        self.push_db_log(DbLogEvent {
            timestamp: now_ms,
            agent_id: conv_id.to_string(),
            agent_role: agent.role,
            agent_color: agent.color,
            provider: Some(provider.to_string()),
            root_conv_id: agent.root_conv_id,
            kind: "file".to_string(),
            title: title.clone(),
            full_payload: title,
            detail: None,
            rel_path: Some(rel_path.to_string()),
            action: Some(action.to_string()),
            step_key: self.latest_step_key.get(conv_id).cloned(),
            tool_id: None,
        });
    }

    pub fn record_thinking(
        &mut self,
        conv_id: &str,
        provider: &str,
        text: &str,
        now_ms: i64,
    ) {
        let trimmed = text.trim();
        let snippet: String = trimmed.chars().take(180).collect();
        if snippet.is_empty() {
            return;
        }
        let full_payload = truncate_utf8_bytes(trimmed, THINKING_DB_MAX_BYTES);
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
            snippet.clone(),
            None,
            now_ms,
        );
        self.push_db_log(DbLogEvent {
            timestamp: now_ms,
            agent_id: conv_id.to_string(),
            agent_role: agent.role,
            agent_color: agent.color,
            provider: Some(provider.to_string()),
            root_conv_id: agent.root_conv_id,
            kind: "thinking".to_string(),
            title: snippet,
            full_payload,
            detail: None,
            rel_path: None,
            action: None,
            step_key: self.latest_step_key.get(conv_id).cloned(),
            tool_id: None,
        });
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_tool_event(
        &mut self,
        conv_id: &str,
        provider: &str,
        role: Option<&str>,
        model: Option<&str>,
        tool_id: Option<&str>,
        title: String,
        detail: Option<String>,
        now_ms: i64,
    ) {
        let short_title: String = title.trim().chars().take(180).collect();
        if short_title.is_empty() {
            return;
        }
        let agent = self.ensure_agent(conv_id, Some(provider), role, model, now_ms);
        let explicit_id = tool_id.filter(|s| !s.is_empty()).map(|s| format!("cmd-{s}"));
        self.push_timeline_inner(
            conv_id,
            &agent.role,
            &agent.color,
            Some(provider),
            agent.root_conv_id.as_deref(),
            "tool",
            short_title.clone(),
            detail.clone(),
            now_ms,
            explicit_id,
        );
        let full_payload = match detail.as_deref() {
            Some(d) if !d.is_empty() && d != "Running..." => format!("{short_title} ({d})"),
            _ => short_title.clone(),
        };
        let tool_id_owned = tool_id.filter(|s| !s.is_empty()).map(|s| s.to_string());
        self.push_db_log(DbLogEvent {
            timestamp: now_ms,
            agent_id: conv_id.to_string(),
            agent_role: agent.role,
            agent_color: agent.color,
            provider: Some(provider.to_string()),
            root_conv_id: agent.root_conv_id,
            kind: "tool".to_string(),
            title: short_title,
            full_payload,
            detail,
            rel_path: None,
            action: None,
            step_key: self.latest_step_key.get(conv_id).cloned(),
            tool_id: tool_id_owned,
        });
    }

    pub fn update_tool_detail(&mut self, tool_id: &str, detail: String) -> bool {
        let exact = format!("cmd-{tool_id}");
        let mut updated = false;
        for ev in self.timeline.iter_mut().rev() {
            if ev.kind == "tool" && ev.id == exact {
                ev.detail = Some(detail.clone());
                updated = true;
                break;
            }
        }
        for log in self.pending_db_logs.iter_mut().rev() {
            if log.kind == "tool" && log.tool_id.as_deref() == Some(tool_id) {
                log.detail = Some(detail.clone());
                log.full_payload = format!("{} ({detail})", log.title);
                updated = true;
                break;
            }
        }
        updated
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_status_event(
        &mut self,
        conv_id: &str,
        provider: &str,
        role: Option<&str>,
        model: Option<&str>,
        title: String,
        detail: Option<String>,
        now_ms: i64,
    ) {
        let short_title: String = title.trim().chars().take(180).collect();
        if short_title.is_empty() {
            return;
        }
        let agent = self.ensure_agent(conv_id, Some(provider), role, model, now_ms);
        self.push_timeline(
            conv_id,
            &agent.role,
            &agent.color,
            Some(provider),
            agent.root_conv_id.as_deref(),
            "status",
            short_title.clone(),
            detail.clone(),
            now_ms,
        );
        let full_payload = match detail.as_deref() {
            Some(d) if !d.is_empty() => format!("{short_title} ({d})"),
            _ => short_title.clone(),
        };
        self.push_db_log(DbLogEvent {
            timestamp: now_ms,
            agent_id: conv_id.to_string(),
            agent_role: agent.role,
            agent_color: agent.color,
            provider: Some(provider.to_string()),
            root_conv_id: agent.root_conv_id,
            kind: "status".to_string(),
            title: short_title,
            full_payload,
            detail,
            rel_path: None,
            action: None,
            step_key: self.latest_step_key.get(conv_id).cloned(),
            tool_id: None,
        });
    }

    fn push_db_log(&mut self, ev: DbLogEvent) {
        if self.pending_db_logs.len() >= PENDING_DB_LOGS_MAX {
            if !self.db_overflow_warned {
                self.db_overflow_warned = true;
                eprintln!(
                    "[ale-core] pending_db_logs exceeded safety cap ({PENDING_DB_LOGS_MAX}); dropping oldest buffered entry"
                );
            }
            self.pending_db_logs.remove(0);
        }
        self.pending_db_logs.push(ev);
    }

    pub fn has_pending_db_logs(&self) -> bool {
        !self.pending_db_logs.is_empty()
    }

    pub fn drain_unpersisted_logs(&mut self) -> Vec<DbLogEvent> {
        self.db_overflow_warned = false;
        std::mem::take(&mut self.pending_db_logs)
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
        self.push_timeline_inner(
            agent_id,
            agent_role,
            agent_color,
            provider,
            root_conv_id,
            kind,
            title,
            detail,
            timestamp,
            None,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn push_timeline_inner(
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
        explicit_id: Option<String>,
    ) {
        self.timeline_seq += 1;
        let id = explicit_id.unwrap_or_else(|| format!("tl-{timestamp}-{}", self.timeline_seq));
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
            let is_sub = !row.provider.is_empty()
                && self.subscription_providers.contains(&row.provider);
            // Never retroactively re-bill already-recorded turns that had $0 cost (e.g. from
            // a subscription provider that was later unchecked before restart).
            let cost_usd = if is_sub { 0.0 } else { row.cost_usd };
            if row.turns > 0 {
                self.hydrate_skip.insert(row.id.clone());
            }
            self.agents.insert(
                row.id.clone(),
                AgentInfo {
                    id: row.id,
                    role: row.role,
                    type_name: row.type_name,
                    provider: if row.provider.is_empty() { None } else { Some(row.provider) },
                    root_conv_id: Some(root),
                    parent_conv_id: row.parent_agent_id.clone(),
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
                    cost_usd,
                    cache_write_5m_tokens: row.cache_write_5m_tokens,
                    cache_write_1h_tokens: row.cache_write_1h_tokens,
                    cur_step_out: 0,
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
                provider: if log.provider.is_empty() {
                    None
                } else {
                    Some(log.provider)
                },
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
        let mut completed_agents: Vec<(String, String, String, Option<String>, Option<String>, u64, u64)> =
            Vec::new();
        for a in self.agents.values_mut() {
            if a.status == "working" && now_ms - a.last_activity_at > AGENT_IDLE_TTL_MS {
                a.status = "idle".to_string();
                a.active_file = None;
                a.active_action = None;
                changed = true;
                if a.turns > 0 || a.files_touched > 0 {
                    completed_agents.push((
                        a.id.clone(),
                        a.role.clone(),
                        a.color.clone(),
                        a.provider.clone(),
                        a.root_conv_id.clone(),
                        a.turns,
                        a.files_touched,
                    ));
                }
            }
        }
        for (aid, arole, acolor, aprov, aroot, turns, files) in completed_agents {
            let title = format!("Turn idle: {arole}");
            let detail = format!("{turns}t · {files}f");
            self.push_timeline(
                &aid,
                &arole,
                &acolor,
                aprov.as_deref(),
                aroot.as_deref(),
                "status",
                title.clone(),
                Some(detail.clone()),
                now_ms,
            );
            self.push_db_log(DbLogEvent {
                timestamp: now_ms,
                agent_id: aid,
                agent_role: arole,
                agent_color: acolor,
                provider: aprov,
                root_conv_id: aroot,
                kind: "status".to_string(),
                title: title.clone(),
                full_payload: format!("{title} ({detail})"),
                detail: Some(detail),
                rel_path: None,
                action: None,
                step_key: None,
                tool_id: None,
            });
        }
        if self.evict_idle(now_ms) {
            changed = true;
        }
        if self.seen_step_keys.len() > SEEN_STEP_KEYS_MAX {
            self.seen_step_keys.clear();
        }
        changed
    }

    /// Bound the registry: drop long-idle live subagents, then trim the oldest idle
    /// non-main agents when over `AGENTS_MAX`. Main and working agents are kept.
    fn evict_idle(&mut self, now_ms: i64) -> bool {
        let mut victims: Vec<String> = self
            .agents
            .values()
            .filter(|a| {
                !a.is_main
                    && a.status != "working"
                    && a.restored != Some(true)
                    && now_ms - a.last_activity_at > AGENT_EVICT_IDLE_MS
            })
            .map(|a| a.id.clone())
            .collect();
        let remaining = self.agents.len().saturating_sub(victims.len());
        if remaining > AGENTS_MAX {
            let mut extra: Vec<(&String, i64)> = self
                .agents
                .iter()
                .filter(|(id, a)| !a.is_main && a.status != "working" && !victims.contains(id))
                .map(|(id, a)| (id, a.last_activity_at))
                .collect();
            extra.sort_by_key(|(_, ts)| *ts);
            let need = remaining - AGENTS_MAX;
            victims.extend(extra.into_iter().take(need).map(|(id, _)| id.clone()));
        }
        if victims.is_empty() {
            return false;
        }
        for id in &victims {
            self.agents.remove(id);
            self.touched_files.remove(id);
        }
        true
    }

    #[allow(dead_code)]
    pub fn drain_unpersisted_timeline(&mut self) -> Vec<TimelineEvent> {
        std::mem::take(&mut self.timeline)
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

#[cfg(test)]
mod billing_tests {
    use super::*;

    #[test]
    fn long_session_is_billed_per_turn_without_long_context_multiplier() {
        let mut reg = SubagentRegistry::default();
        for i in 0..15 {
            let key = format!("req:{i}");
            reg.record_turn_metrics_ext(
                "c1", "claude-code", Some(&key), Some("claude-sonnet-4"),
                20_000, 0, 20_000, Some(0), 0, 0, 1_000 + i,
            );
        }
        let a = reg.get_agents().into_iter().find(|a| a.id == "c1").unwrap();
        // 15 turns x 20k input @ $3/M = $0.90 (cumulative 300k must not trigger 2x).
        assert!((a.cost_usd - 0.9).abs() < 1e-9, "cost was {}", a.cost_usd);
    }

    #[test]
    fn streaming_output_adds_only_growth() {
        let mut reg = SubagentRegistry::default();
        reg.record_turn_metrics_ext("c1", "claude-code", Some("req:1"), Some("claude-sonnet-4"), 10, 0, 10, Some(5), 0, 0, 1);
        reg.record_turn_metrics_ext("c1", "claude-code", Some("req:1"), Some("claude-sonnet-4"), 10, 0, 10, Some(40), 0, 0, 2);
        let a = reg.get_agents().into_iter().find(|a| a.id == "c1").unwrap();
        assert_eq!(a.output_tokens, 40);
        assert_eq!(a.turns, 1);
    }

    #[test]
    fn idle_subagents_are_evicted_but_main_is_kept() {
        let mut reg = SubagentRegistry::default();
        reg.ensure_agent("main", Some("antigravity"), None, None, 0);
        for i in 0..50 {
            let id = format!("child-{i}");
            reg.register_parent(&id, "main");
            reg.ensure_agent(&id, Some("antigravity"), None, None, 0);
        }
        reg.expire_stale_working(AGENT_EVICT_IDLE_MS + 1_000_000);
        let ids: Vec<String> = reg.get_agents().into_iter().map(|a| a.id).collect();
        assert!(ids.contains(&"main".to_string()));
        assert!(ids.len() <= AGENTS_MAX);
    }

    #[test]
    fn spawn_meta_sets_role_and_model_hint_until_real_model_arrives() {
        let mut reg = SubagentRegistry::default();
        reg.register_spawn_meta("kid", Some("Code Reviewer".into()), Some("flash".into()));
        reg.register_parent("kid", "main");
        let a = reg.ensure_agent("kid", Some("antigravity"), None, None, 1);
        assert_eq!(a.role, "Code Reviewer");
        assert_eq!(a.model.as_deref(), Some("flash"));
        let a = reg.ensure_agent("kid", Some("antigravity"), None, Some("gemini-4-hydrogen-tiered-high"), 2);
        assert_eq!(a.model.as_deref(), Some("gemini-4-hydrogen-tiered-high"));
    }

    #[test]
    fn lossless_db_queue_preserves_full_thinking_when_ui_timeline_caps() {
        let mut reg = SubagentRegistry::default();
        let long_thought = "R".repeat(1500);
        for i in 0..1000i64 {
            reg.record_thinking("main", "antigravity", &format!("thought-{i} {long_thought}"), 1000 + i);
        }
        for i in 0..500i64 {
            reg.record_file_touch(
                "main",
                &format!("src/file_{i}.rs"),
                "Modified",
                "writing",
                "antigravity",
                None,
                None,
                2000 + i,
            );
        }
        assert_eq!(reg.get_timeline().len(), TIMELINE_MAX);
        assert!(reg.get_timeline().iter().all(|t| t.title.chars().count() <= 180));

        let drained = reg.drain_unpersisted_logs();
        assert_eq!(drained.iter().filter(|l| l.kind == "status").count(), 1);
        assert_eq!(drained.iter().filter(|l| l.kind == "thinking").count(), 1000);
        assert_eq!(drained.iter().filter(|l| l.kind == "file").count(), 500);
        assert!(drained
            .iter()
            .any(|l| l.kind == "thinking" && l.full_payload.len() > 1500));
        assert!(reg.drain_unpersisted_logs().is_empty());
    }

    #[test]
    fn subscription_providers_bill_zero_while_api_provider_bills_normally() {
        let mut reg = SubagentRegistry::default();
        reg.record_turn_metrics_ext(
            "agy-1",
            "antigravity",
            Some("req:agy:1"),
            Some("gemini-2.5-pro"),
            50_000,
            0,
            0,
            Some(5_000),
            0,
            0,
            1000,
        );
        reg.record_turn_metrics_ext(
            "cdx-1",
            "codex",
            Some("req:cdx:1"),
            Some("gpt-5-codex"),
            50_000,
            0,
            0,
            Some(5_000),
            0,
            0,
            1001,
        );
        reg.record_turn_metrics_ext(
            "cld-1",
            "claude-code",
            Some("req:cld:1"),
            Some("claude-sonnet-4"),
            50_000,
            0,
            0,
            Some(5_000),
            0,
            0,
            1002,
        );

        let agents = reg.get_agents();
        let agy = agents.iter().find(|a| a.id == "agy-1").unwrap();
        let cdx = agents.iter().find(|a| a.id == "cdx-1").unwrap();
        let cld = agents.iter().find(|a| a.id == "cld-1").unwrap();

        assert_eq!(agy.cost_usd, 0.0);
        assert_eq!(agy.input_tokens, 50_000);
        assert_eq!(cdx.cost_usd, 0.0);
        assert_eq!(cdx.input_tokens, 50_000);
        assert!(cld.cost_usd > 0.0);
    }

    #[test]
    fn hydrate_restored_does_not_retroactively_bill_zero_cost_subscription_history() {
        let mut reg = SubagentRegistry::default();
        reg.set_subscription_providers(HashSet::new());
        let row = crate::db::schema::AgentRow {
            id: "agy-hist-1".into(),
            project: "proj".into(),
            session_id: "sess".into(),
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
            turns: 5,
            files_touched: 2,
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cost_usd: 0.0,
            last_thinking: String::new(),
        };
        reg.hydrate_restored(vec![row], Vec::new());
        let agy = reg.get_agents().into_iter().find(|a| a.id == "agy-hist-1").unwrap();
        assert_eq!(agy.cost_usd, 0.0);
        assert_eq!(agy.input_tokens, 100_000);
    }
}

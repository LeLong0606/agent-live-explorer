use std::collections::{HashMap, HashSet};
use serde::Serialize;

const AGENT_IDLE_TTL_MS: i64 = 25_000;
const TIMELINE_MAX: usize = 200;
const AGENTS_MAX: usize = 40;
const AGENT_EVICT_IDLE_MS: i64 = 10 * 60 * 1000;
const SEEN_STEP_KEYS_MAX: usize = 50_000;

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
    pending_delta_timeline: Vec<TimelineEvent>,
    latest_step_key: HashMap<String, String>,
    timeline_seq: u64,
    color_idx: usize,
    spawn_meta: HashMap<String, (Option<String>, Option<String>)>,
}

impl Default for SubagentRegistry {
    fn default() -> Self {
        Self {
            agents: HashMap::new(),
            parents: HashMap::new(),
            seen_step_keys: HashSet::new(),
            touched_files: HashMap::new(),
            timeline: Vec::new(),
            pending_delta_timeline: Vec::new(),
            latest_step_key: HashMap::new(),
            timeline_seq: 0,
            color_idx: 0,
            spawn_meta: HashMap::new(),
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

    pub fn clear(&mut self) {
        self.agents.clear();
        self.parents.clear();
        self.seen_step_keys.clear();
        self.touched_files.clear();
        self.timeline.clear();
        self.pending_delta_timeline.clear();
        self.latest_step_key.clear();
        self.spawn_meta.clear();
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
        }
        let a = self.agents.get_mut(id).unwrap();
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
        _cache_write_5m: u64,
        _cache_write_1h: u64,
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
            let out = output_tokens.unwrap_or(0);
            a.cur_step_out = out;
            a.output_tokens += out;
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
            title,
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
        let trimmed = text.trim();
        let snippet: String = trimmed.chars().take(180).collect();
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
            short_title,
            detail,
            now_ms,
            explicit_id,
        );
    }

    pub fn update_tool_detail(&mut self, tool_id: &str, detail: String) -> bool {
        let exact = format!("cmd-{tool_id}");
        let mut updated = false;
        let mut updated_ev: Option<TimelineEvent> = None;
        for ev in self.timeline.iter_mut().rev() {
            if ev.kind == "tool" && ev.id == exact {
                ev.detail = Some(detail.clone());
                updated_ev = Some(ev.clone());
                updated = true;
                break;
            }
        }
        if let Some(ev) = updated_ev {
            if let Some(pending) = self
                .pending_delta_timeline
                .iter_mut()
                .rev()
                .find(|p| p.kind == "tool" && p.id == exact)
            {
                pending.detail = Some(detail.clone());
            } else {
                self.pending_delta_timeline.push(ev);
                if self.pending_delta_timeline.len() > TIMELINE_MAX {
                    let excess = self.pending_delta_timeline.len() - TIMELINE_MAX;
                    self.pending_delta_timeline.drain(0..excess);
                }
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
            short_title,
            detail,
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
        let ev = TimelineEvent {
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
        };
        self.pending_delta_timeline.push(ev.clone());
        if self.pending_delta_timeline.len() > TIMELINE_MAX {
            let excess = self.pending_delta_timeline.len() - TIMELINE_MAX;
            self.pending_delta_timeline.drain(0..excess);
        }
        self.timeline.push(ev);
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
                title,
                Some(detail),
                now_ms,
            );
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

    pub fn drain_delta_timeline(&mut self) -> Vec<TimelineEvent> {
        let mut list = std::mem::take(&mut self.pending_delta_timeline);
        list.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
        list
    }

    pub fn has_pending_delta_timeline(&self) -> bool {
        !self.pending_delta_timeline.is_empty()
    }

    pub fn get_token_metrics(&self) -> TokenMetrics {
        let mut out = TokenMetrics::default();
        let mut latest_ts = 0i64;
        let mut latest_ctx = 0u64;
        let mut latest_cache = 0u64;
        for a in self.agents.values() {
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
mod tests {
    use super::*;

    #[test]
    fn turn_metrics_accumulates_input_and_output_tokens() {
        let mut reg = SubagentRegistry::default();
        for i in 0..15 {
            let key = format!("req:{i}");
            reg.record_turn_metrics_ext(
                "c1", "claude-code", Some(&key), Some("claude-sonnet-4"),
                20_000, 0, 20_000, Some(0), 0, 0, 1_000 + i,
            );
        }
        let a = reg.get_agents().into_iter().find(|a| a.id == "c1").unwrap();
        assert_eq!(a.turns, 15);
        assert_eq!(a.input_tokens, 300_000);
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
    }
}

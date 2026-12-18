use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use serde::{Deserialize, Serialize};

pub const PRICING_VERSION: &str = "2026-12-14";

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitRates {
    pub input_per_m: f64,
    pub output_per_m: f64,
    pub cache_write_5m_per_m: f64,
    pub cache_write_1h_per_m: f64,
    pub cache_read_per_m: f64,
    pub long_ctx_input_mult: f64,
    pub long_ctx_output_mult: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomRateOverride {
    pub input: f64,
    pub output: f64,
    pub cache_write: Option<f64>,
    pub cache_read: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostResult {
    pub cost_usd: f64,
    pub is_long_context: bool,
    pub pricing_version: &'static str,
}

fn rates(i: f64, o: f64, cw5: f64, cw1: f64, cr: f64, li: f64, lo: f64) -> UnitRates {
    UnitRates {
        input_per_m: i,
        output_per_m: o,
        cache_write_5m_per_m: cw5,
        cache_write_1h_per_m: cw1,
        cache_read_per_m: cr,
        long_ctx_input_mult: li,
        long_ctx_output_mult: lo,
    }
}

pub fn default_rates_for_model(model: &str) -> UnitRates {
    let lower = model.to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| lower.contains(n));
    if lower.is_empty() {
        // Unknown model: never bill with a guessed rate.
        return rates(0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0);
    }
    if lower.contains("opus") {
        if has(&["opus-4-5", "opus-4.5", "opus-4-6", "opus-4.6", "opus-4-7", "opus-4.7", "opus-5", "opus-4-8", "opus-4.8"]) {
            rates(5.0, 25.0, 6.25, 10.0, 0.5, 2.0, 1.5)
        } else {
            rates(15.0, 75.0, 18.75, 30.0, 1.5, 2.0, 1.5)
        }
    } else if lower.contains("haiku") {
        if has(&["haiku-4", "haiku-5"]) {
            rates(1.0, 5.0, 1.25, 2.0, 0.1, 1.0, 1.0)
        } else if has(&["haiku-3-5", "haiku-3.5", "3-5-haiku"]) {
            rates(0.8, 4.0, 1.0, 1.6, 0.08, 1.0, 1.0)
        } else {
            rates(0.8, 4.0, 1.0, 1.6, 0.08, 1.0, 1.0)
        }
    } else if lower.contains("claude") || lower.contains("sonnet") {
        rates(3.0, 15.0, 3.75, 6.0, 0.3, 2.0, 1.5)
    } else if lower.contains("gemini") {
        if has(&["flash-lite", "flash_lite", "flashlite"]) {
            rates(0.1, 0.4, 0.1, 0.1, 0.025, 1.0, 1.0)
        } else if lower.contains("flash") {
            rates(0.3, 2.5, 0.3, 0.3, 0.075, 1.0, 1.0)
        } else {
            rates(1.25, 10.0, 1.25, 1.25, 0.125, 2.0, 1.5)
        }
    } else if has(&["nano"]) {
        rates(0.05, 0.4, 0.05, 0.05, 0.005, 1.0, 1.0)
    } else if has(&["gpt-5", "codex"]) && lower.contains("mini") {
        rates(0.25, 2.0, 0.25, 0.25, 0.025, 1.0, 1.0)
    } else if has(&["gpt-5", "codex"]) {
        rates(1.25, 10.0, 1.25, 1.25, 0.125, 1.0, 1.0)
    } else if lower.contains("mini") {
        rates(0.4, 1.6, 0.4, 0.4, 0.1, 1.0, 1.0)
    } else if has(&["o3", "gpt-4.1", "gpt-4-1"]) {
        rates(2.0, 8.0, 2.0, 2.0, 0.5, 1.0, 1.0)
    } else if has(&["gpt", "o1", "o4"]) {
        rates(2.5, 10.0, 2.5, 2.5, 1.25, 1.0, 1.0)
    } else {
        // Gemini-tier aliases ("pro", "flash"...) and anything unrecognised: unknown rate.
        rates(0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0)
    }
}
pub fn calculate_cost(
    model: &str,
    tokens_in: u64,
    tokens_out: u64,
    cache_write_5m: u64,
    cache_write_1h: u64,
    cache_read: u64,
    custom_rates: Option<&HashMap<String, CustomRateOverride>>,
) -> CostResult {
    let mut rates = default_rates_for_model(model);
    if let Some(map) = custom_rates {
        let lower_model = model.to_lowercase();
        let found = map.get(model).or_else(|| {
            // Deterministic: longest matching key wins.
            map.iter()
                .filter(|(k, _)| !k.is_empty() && lower_model.contains(&k.to_lowercase()))
                .max_by_key(|(k, _)| k.len())
                .map(|(_, v)| v)
        });
        if let Some(ov) = found {
            rates.long_ctx_input_mult = 1.0;
            rates.long_ctx_output_mult = 1.0;
            rates.input_per_m = ov.input;
            rates.output_per_m = ov.output;
            rates.cache_write_5m_per_m = ov.cache_write.unwrap_or(ov.input * 1.25);
            rates.cache_write_1h_per_m = ov.cache_write.unwrap_or(ov.input * 2.0);
            rates.cache_read_per_m = ov.cache_read.unwrap_or(ov.input * 0.1);
        }
    }

    let total_ctx = tokens_in + cache_write_5m + cache_write_1h + cache_read;
    let is_long_context = total_ctx > 200_000;
    let in_mult = if is_long_context { rates.long_ctx_input_mult } else { 1.0 };
    let out_mult = if is_long_context { rates.long_ctx_output_mult } else { 1.0 };

    let m = 1_000_000.0;
    let cost_usd = (tokens_in as f64 / m) * rates.input_per_m * in_mult
        + (tokens_out as f64 / m) * rates.output_per_m * out_mult
        + (cache_write_5m as f64 / m) * rates.cache_write_5m_per_m * in_mult
        + (cache_write_1h as f64 / m) * rates.cache_write_1h_per_m * in_mult
        + (cache_read as f64 / m) * rates.cache_read_per_m * in_mult;

    CostResult {
        cost_usd,
        is_long_context,
        pricing_version: PRICING_VERSION,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_4_bucket_claude_sonnet_cost_and_long_context() {
        let standard = calculate_cost("claude-sonnet-4", 100_000, 10_000, 20_000, 0, 50_000, None);
        assert!(!standard.is_long_context);
        // 0.1*3 + 0.01*15 + 0.02*3.75 + 0.05*0.3 = 0.3 + 0.15 + 0.075 + 0.015 = 0.54
        assert!((standard.cost_usd - 0.54).abs() < 1e-9);

        let long_ctx = calculate_cost("claude-sonnet-4", 100_000, 10_000, 20_000, 0, 100_000, None);
        assert!(long_ctx.is_long_context);
        assert!(long_ctx.cost_usd > standard.cost_usd);
    }

    #[test]
    fn applies_custom_company_rate_override() {
        let mut custom = HashMap::new();
        custom.insert(
            "claude-sonnet-4".to_string(),
            CustomRateOverride { input: 1.5, output: 7.5, cache_write: None, cache_read: None },
        );
        let res = calculate_cost("claude-sonnet-4", 100_000, 0, 0, 0, 0, Some(&custom));
        assert!((res.cost_usd - 0.15).abs() < 1e-9);
    }
}

#[cfg(test)]
mod pricing_table_tests {
    use super::*;

    #[test]
    fn opus_45_is_cheaper_than_opus_4() {
        let new = calculate_cost("claude-opus-4-5", 100_000, 0, 0, 0, 0, None).cost_usd;
        let old = calculate_cost("claude-opus-4-1", 100_000, 0, 0, 0, 0, None).cost_usd;
        assert!((new - 0.5).abs() < 1e-9);
        assert!((old - 1.5).abs() < 1e-9);
    }

    #[test]
    fn gemini_flash_codex_and_unknown_models() {
        let flash = calculate_cost("gemini-2.5-flash", 1_000_000, 0, 0, 0, 0, None).cost_usd;
        assert!((flash - 0.3).abs() < 1e-9);
        let codex_cached = calculate_cost("gpt-5-codex", 0, 0, 0, 0, 1_000_000, None).cost_usd;
        assert!((codex_cached - 0.125).abs() < 1e-9);
        assert_eq!(calculate_cost("", 1_000_000, 1_000_000, 0, 0, 0, None).cost_usd, 0.0);
    }

    #[test]
    fn claude_cache_writes_are_billed() {
        let r = calculate_cost("claude-sonnet-4", 0, 0, 50_000, 50_000, 0, None).cost_usd;
        assert!((r - (3.75 + 6.0) * 0.05).abs() < 1e-9);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBillingInfo {
    pub mode: String,
    pub reason: String,
}

fn non_empty_opt(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn is_custom_anthropic_gateway(base_url: &str) -> bool {
    let lower = base_url.trim().to_ascii_lowercase();
    !lower.is_empty() && !lower.contains("api.anthropic.com")
}

pub fn detect_provider_billing_in<F>(
    home: &Path,
    env_fn: F,
) -> HashMap<String, ProviderBillingInfo>
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = HashMap::new();

    // 1. Antigravity: Google AI Pro/Ultra subscription
    out.insert(
        "antigravity".to_string(),
        ProviderBillingInfo {
            mode: "subscription".to_string(),
            reason: "Google AI / Antigravity plan".to_string(),
        },
    );

    // 2. Claude Code: ~/.claude/settings.json env + process env (existence only, never read secrets)
    let claude_settings_env = fs::read_to_string(home.join(".claude").join("settings.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get("env").cloned());

    let claude_env_val = |key: &str| -> Option<String> {
        non_empty_opt(env_fn(key)).or_else(|| {
            non_empty_opt(
                claude_settings_env
                    .as_ref()
                    .and_then(|e| e.get(key))
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
            )
        })
    };

    let claude_info = if let Some(base) = claude_env_val("ANTHROPIC_BASE_URL")
        .filter(|u| is_custom_anthropic_gateway(u))
    {
        let host = base
            .split("//")
            .nth(1)
            .unwrap_or(&base)
            .split('/')
            .next()
            .unwrap_or("gateway");
        ProviderBillingInfo {
            mode: "api-gateway".to_string(),
            reason: format!("ANTHROPIC_BASE_URL ({host})"),
        }
    } else if claude_env_val("ANTHROPIC_API_KEY").is_some()
        || claude_env_val("ANTHROPIC_AUTH_TOKEN").is_some()
    {
        ProviderBillingInfo {
            mode: "api".to_string(),
            reason: "ANTHROPIC_API_KEY / AUTH_TOKEN".to_string(),
        }
    } else {
        ProviderBillingInfo {
            mode: "subscription".to_string(),
            reason: "OAuth / Claude plan".to_string(),
        }
    };
    out.insert("claude-code".to_string(), claude_info);

    // 3. Codex CLI: ~/.codex/config.toml + ~/.codex/auth.json + OPENAI_API_KEY
    let codex_dir = home.join(".codex");
    let config_toml = fs::read_to_string(codex_dir.join("config.toml")).unwrap_or_default();
    let has_codex_gateway = config_toml.lines().any(|line| {
        let t = line.trim();
        !t.starts_with('#')
            && ((t.starts_with("base_url") && t.contains('='))
                || (t.starts_with("model_provider")
                    && t.contains('=')
                    && !t.to_ascii_lowercase().contains("\"openai\"")))
    });
    let codex_auth_mode = fs::read_to_string(codex_dir.join("auth.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| {
            v.get("auth_mode")
                .and_then(|m| m.as_str())
                .map(|s| s.to_ascii_lowercase())
        });

    let codex_info = if has_codex_gateway {
        ProviderBillingInfo {
            mode: "api-gateway".to_string(),
            reason: "Custom Codex base_url / model_provider".to_string(),
        }
    } else if codex_auth_mode.as_deref() == Some("chatgpt") {
        ProviderBillingInfo {
            mode: "subscription".to_string(),
            reason: "ChatGPT OAuth plan".to_string(),
        }
    } else if non_empty_opt(env_fn("OPENAI_API_KEY")).is_some() {
        ProviderBillingInfo {
            mode: "api".to_string(),
            reason: "OPENAI_API_KEY".to_string(),
        }
    } else {
        ProviderBillingInfo {
            mode: "subscription".to_string(),
            reason: "Codex / ChatGPT plan".to_string(),
        }
    };
    out.insert("codex".to_string(), codex_info);

    out
}

pub fn detect_provider_billing() -> HashMap<String, ProviderBillingInfo> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default();
    detect_provider_billing_in(&home, |k| std::env::var(k).ok())
}

#[cfg(test)]
mod billing_detect_tests {
    use super::*;

    #[test]
    fn detects_claude_api_gateway_from_settings_and_subscription_by_default() {
        let dir = std::env::temp_dir().join(format!("ale-billing-detect-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".claude")).unwrap();
        fs::create_dir_all(dir.join(".codex")).unwrap();

        fs::write(
            dir.join(".claude").join("settings.json"),
            r#"{"env":{"ANTHROPIC_BASE_URL":"https://llm.corp.internal/anthropic","ANTHROPIC_AUTH_TOKEN":"redacted"}}"#,
        )
        .unwrap();
        fs::write(
            dir.join(".codex").join("auth.json"),
            r#"{"auth_mode":"chatgpt"}"#,
        )
        .unwrap();

        let res = detect_provider_billing_in(&dir, |_| None);
        assert_eq!(res["claude-code"].mode, "api-gateway");
        assert!(res["claude-code"].reason.contains("llm.corp.internal"));
        assert_eq!(res["codex"].mode, "subscription");
        assert_eq!(res["antigravity"].mode, "subscription");

        // Removing settings.json falls back to Claude subscription
        fs::remove_file(dir.join(".claude").join("settings.json")).unwrap();
        fs::write(
            dir.join(".codex").join("config.toml"),
            "model_provider = \"corp\"\nbase_url = \"https://gw.corp/v1\"\n",
        )
        .unwrap();
        let res2 = detect_provider_billing_in(&dir, |_| None);
        assert_eq!(res2["claude-code"].mode, "subscription");
        assert_eq!(res2["codex"].mode, "api-gateway");

        let _ = fs::remove_dir_all(&dir);
    }
}

use std::collections::HashMap;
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

pub fn default_rates_for_model(model: &str) -> UnitRates {
    let lower = model.to_lowercase();
    if lower.contains("opus") {
        UnitRates {
            input_per_m: 15.0,
            output_per_m: 75.0,
            cache_write_5m_per_m: 18.75,
            cache_write_1h_per_m: 30.0,
            cache_read_per_m: 1.5,
            long_ctx_input_mult: 2.0,
            long_ctx_output_mult: 1.5,
        }
    } else if lower.contains("haiku") {
        UnitRates {
            input_per_m: 0.8,
            output_per_m: 4.0,
            cache_write_5m_per_m: 1.0,
            cache_write_1h_per_m: 1.6,
            cache_read_per_m: 0.08,
            long_ctx_input_mult: 2.0,
            long_ctx_output_mult: 1.5,
        }
    } else if lower.contains("claude") || lower.contains("sonnet") {
        UnitRates {
            input_per_m: 3.0,
            output_per_m: 15.0,
            cache_write_5m_per_m: 3.75,
            cache_write_1h_per_m: 6.0,
            cache_read_per_m: 0.3,
            long_ctx_input_mult: 2.0,
            long_ctx_output_mult: 1.5,
        }
    } else if lower.contains("gemini") {
        UnitRates {
            input_per_m: 1.25,
            output_per_m: 5.0,
            cache_write_5m_per_m: 1.25,
            cache_write_1h_per_m: 1.25,
            cache_read_per_m: 0.31,
            long_ctx_input_mult: 2.0,
            long_ctx_output_mult: 2.0,
        }
    } else {
        // OpenAI GPT / Codex default
        UnitRates {
            input_per_m: 2.5,
            output_per_m: 10.0,
            cache_write_5m_per_m: 2.5,
            cache_write_1h_per_m: 2.5,
            cache_read_per_m: 1.25,
            long_ctx_input_mult: 1.0,
            long_ctx_output_mult: 1.0,
        }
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
        if let Some(ov) = map.get(model).or_else(|| {
            map.iter()
                .find(|(k, _)| model.to_lowercase().contains(&k.to_lowercase()))
                .map(|(_, v)| v)
        }) {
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

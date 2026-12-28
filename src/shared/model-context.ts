import type { ContextWarnMode, PluginSettings } from './types.ts';

export const LEGACY_DEFAULT_CONTEXT_WARN_TOKENS = 160_000;
export const MIN_CUSTOM_CONTEXT_MAX = 16_000;
export const MAX_CUSTOM_CONTEXT_MAX = 20_000_000;

export const GEMINI_1M_CONTEXT = 1_048_576;
export const GEMINI_2M_CONTEXT = 2_097_152;

export type ModelContextSource = 'matched' | 'fallback' | 'override';

export type ModelContextSpec = {
  family: string;
  maxContextTokens: number;
  autoWarnTokens: number;
  autoCompactTokens: number;
  source: ModelContextSource;
};

export type ContextAlertLevel = 'normal' | 'warn' | 'high';

export type ContextUsageEvaluation = {
  spec: ModelContextSpec;
  contextTokens: number;
  maxTokens: number;
  warnTokens: number;
  compactTokens: number;
  usedPct: number;
  warnPct: number;
  compactPct: number;
  level: ContextAlertLevel;
  mode: ContextWarnMode;
};

type ModelRule = {
  pattern: RegExp;
  family: string;
  maxContextTokens: number;
  autoWarnTokens: number;
  autoCompactTokens: number;
};

// Ordered from most specific to most general family match
const MODEL_RULES: readonly ModelRule[] = [
  {
    pattern: /^gemini[-_\s]?1\.5[-_\s]?pro/i,
    family: 'Gemini 1.5 Pro',
    maxContextTokens: GEMINI_2M_CONTEXT,
    autoWarnTokens: 250_000,
    autoCompactTokens: 450_000,
  },
  {
    pattern: /gemini/i,
    family: 'Gemini',
    maxContextTokens: GEMINI_1M_CONTEXT,
    autoWarnTokens: 250_000,
    autoCompactTokens: 450_000,
  },
  {
    pattern: /claude.*(?:1m|1000k)/i,
    family: 'Claude 1M',
    maxContextTokens: 1_000_000,
    autoWarnTokens: 250_000,
    autoCompactTokens: 450_000,
  },
  {
    pattern: /claude/i,
    family: 'Claude',
    maxContextTokens: 200_000,
    autoWarnTokens: 120_000,
    autoCompactTokens: 160_000,
  },
  {
    pattern: /^(?:gpt[-_\s]?5|codex)/i,
    family: 'OpenAI GPT-5/Codex',
    maxContextTokens: 400_000,
    autoWarnTokens: 180_000,
    autoCompactTokens: 300_000,
  },
  {
    pattern: /^(?:o[134](?:[-_\s]|$)|gpt[-_\s]?4\.1)/i,
    family: 'OpenAI Reasoning',
    maxContextTokens: 200_000,
    autoWarnTokens: 120_000,
    autoCompactTokens: 160_000,
  },
  {
    pattern: /^gpt[-_\s]?4/i,
    family: 'OpenAI GPT-4',
    maxContextTokens: 128_000,
    autoWarnTokens: 75_000,
    autoCompactTokens: 100_000,
  },
];

const FALLBACK_SPEC: ModelContextSpec = {
  family: 'Default (Gemini 1M)',
  maxContextTokens: GEMINI_1M_CONTEXT,
  autoWarnTokens: 250_000,
  autoCompactTokens: 450_000,
  source: 'fallback',
};

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function sanitizeCustomContextMax(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MIN_CUSTOM_CONTEXT_MAX || rounded > MAX_CUSTOM_CONTEXT_MAX) {
    return null;
  }
  return rounded;
}

export function resolveModelContextSpec(
  model?: string,
  customMaxTokens?: number | null
): ModelContextSpec {
  const validCustom = sanitizeCustomContextMax(customMaxTokens);
  if (validCustom !== null) {
    return {
      family: model?.trim() ? `${model.trim()} (Custom)` : 'Custom Limit',
      maxContextTokens: validCustom,
      autoWarnTokens: Math.min(250_000, Math.round(validCustom * 0.6)),
      autoCompactTokens: Math.min(450_000, Math.round(validCustom * 0.8)),
      source: 'override',
    };
  }

  const trimmed = model?.trim();
  if (trimmed) {
    for (const rule of MODEL_RULES) {
      if (rule.pattern.test(trimmed)) {
        return {
          family: rule.family,
          maxContextTokens: rule.maxContextTokens,
          autoWarnTokens: rule.autoWarnTokens,
          autoCompactTokens: rule.autoCompactTokens,
          source: 'matched',
        };
      }
    }
  }

  return FALLBACK_SPEC;
}

export type ContextSettingsSlice = Pick<
  PluginSettings,
  'contextWarnMode' | 'contextWarnTokens' | 'customContextMaxTokens'
>;

export function evaluateContextUsage(
  contextTokens: number,
  model: string | undefined,
  settings: Partial<ContextSettingsSlice> = {}
): ContextUsageEvaluation {
  const safeTokens = Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : 0;
  const mode: ContextWarnMode = settings.contextWarnMode === 'manual' ? 'manual' : 'auto';
  const spec = resolveModelContextSpec(model, settings.customContextMaxTokens);
  const maxTokens = spec.maxContextTokens;

  let compactTokens: number;
  let warnTokens: number;

  if (mode === 'manual') {
    const rawManual =
      typeof settings.contextWarnTokens === 'number' && Number.isFinite(settings.contextWarnTokens)
        ? settings.contextWarnTokens
        : spec.autoCompactTokens;
    compactTokens = Math.min(maxTokens, Math.max(10_000, Math.round(rawManual)));
    warnTokens = Math.round(compactTokens * 0.75);
  } else {
    compactTokens = Math.min(maxTokens, spec.autoCompactTokens);
    warnTokens = Math.min(Math.round(compactTokens * 0.85), spec.autoWarnTokens);
  }

  const usedPct =
    maxTokens > 0 && Number.isFinite(safeTokens)
      ? Math.max(0, Math.round((safeTokens / maxTokens) * 100))
      : 0;
  const warnPct = clampPct((warnTokens / maxTokens) * 100);
  const compactPct = clampPct((compactTokens / maxTokens) * 100);

  const level: ContextAlertLevel =
    safeTokens >= compactTokens ? 'high' : safeTokens >= warnTokens ? 'warn' : 'normal';

  return {
    spec,
    contextTokens: safeTokens,
    maxTokens,
    warnTokens,
    compactTokens,
    usedPct,
    warnPct,
    compactPct,
    level,
    mode,
  };
}

export function formatContextTokens(n: number): string {
  const safe = Number.isFinite(n) && n > 0 ? n : 0;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1)}M`;
  if (safe >= 100_000) return `${Math.round(safe / 1_000)}k`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return String(Math.round(safe));
}

export function formatContextLimit(maxTokens: number): string {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return '1M';
  if (maxTokens === GEMINI_2M_CONTEXT || maxTokens === 2_000_000) return '2M';
  if (maxTokens === GEMINI_1M_CONTEXT || maxTokens === 1_000_000) return '1M';
  if (maxTokens >= 1_000_000) {
    const millions = maxTokens / 1_000_000;
    return Number.isInteger(millions) ? `${millions}M` : `${millions.toFixed(1)}M`;
  }
  if (maxTokens >= 1_000) {
    return `${Math.round(maxTokens / 1_000)}k`;
  }
  return String(Math.round(maxTokens));
}

export type ContextPaceEstimate = {
  avgPerTurn: number;
  turnsToCompact: number;
};

export function estimateContextPace(
  contextTokens: number,
  totalTurns: number,
  compactTokens: number
): ContextPaceEstimate | null {
  if (
    !Number.isFinite(contextTokens) ||
    !Number.isFinite(totalTurns) ||
    !Number.isFinite(compactTokens) ||
    contextTokens <= 0 ||
    totalTurns < 2 ||
    compactTokens <= 0
  ) {
    return null;
  }
  const avgPerTurn = Math.round(contextTokens / totalTurns);
  if (avgPerTurn <= 0) return null;
  const remaining = Math.max(0, compactTokens - contextTokens);
  const turnsToCompact = Math.floor(remaining / avgPerTurn);
  return { avgPerTurn, turnsToCompact };
}

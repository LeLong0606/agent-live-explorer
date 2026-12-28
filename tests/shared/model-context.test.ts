import { describe, expect, it } from 'vitest';
import {
  estimateContextPace,
  evaluateContextUsage,
  formatContextLimit,
  formatContextTokens,
  GEMINI_1M_CONTEXT,
  GEMINI_2M_CONTEXT,
  resolveModelContextSpec,
  sanitizeCustomContextMax,
} from '../../src/shared/model-context.ts';

describe('model-context registry & evaluator', () => {
  it('resolves Antigravity internal Gemini 4 codenames to 1M context window', () => {
    for (const model of [
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-hydrogen-medium',
    ]) {
      const spec = resolveModelContextSpec(model);
      expect(spec.maxContextTokens).toBe(GEMINI_1M_CONTEXT);
      expect(spec.autoWarnTokens).toBe(250_000);
      expect(spec.autoCompactTokens).toBe(450_000);
      expect(spec.source).toBe('matched');
    }
  });

  it('resolves official Gemini 2.0, 2.5, 3, and 3.1 variants to 1M context window', () => {
    for (const model of [
      'gemini-2.0-flash',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-pro',
      'gemini-3.0-pro',
      'gemini-3.1-pro-preview',
    ]) {
      const spec = resolveModelContextSpec(model);
      expect(spec.maxContextTokens).toBe(GEMINI_1M_CONTEXT);
      expect(spec.source).toBe('matched');
    }
  });

  it('resolves Gemini 1.5 Pro variants to 2M context window', () => {
    for (const model of ['gemini-1.5-pro', 'gemini-1.5-pro-002', 'Gemini-1.5-Pro-Latest']) {
      const spec = resolveModelContextSpec(model);
      expect(spec.maxContextTokens).toBe(GEMINI_2M_CONTEXT);
      expect(spec.source).toBe('matched');
      expect(formatContextLimit(spec.maxContextTokens)).toBe('2M');
    }
  });

  it('matches unseen future Gemini codenames via family prefix rule', () => {
    const spec = resolveModelContextSpec('gemini-5-argon-high');
    expect(spec.maxContextTokens).toBe(GEMINI_1M_CONTEXT);
    expect(spec.family).toBe('Gemini');
    expect(spec.source).toBe('matched');
  });

  it('distinguishes standard Claude (200k) from Claude 1M variants', () => {
    const standard = resolveModelContextSpec('claude-sonnet-4-6');
    expect(standard.maxContextTokens).toBe(200_000);
    expect(standard.autoWarnTokens).toBe(120_000);
    expect(standard.autoCompactTokens).toBe(160_000);

    const longCtx = resolveModelContextSpec('claude-sonnet-4-6-1m');
    expect(longCtx.maxContextTokens).toBe(1_000_000);
    expect(longCtx.autoWarnTokens).toBe(250_000);
    expect(longCtx.autoCompactTokens).toBe(450_000);
  });

  it('resolves OpenAI GPT-5/Codex, o3/o4, and GPT-4o families', () => {
    expect(resolveModelContextSpec('gpt-5-codex').maxContextTokens).toBe(400_000);
    expect(resolveModelContextSpec('o3-mini').maxContextTokens).toBe(200_000);
    expect(resolveModelContextSpec('gpt-4.1').maxContextTokens).toBe(200_000);
    expect(resolveModelContextSpec('gpt-4o').maxContextTokens).toBe(128_000);
  });

  it('falls back safely to 1M when model is unknown or undefined', () => {
    expect(resolveModelContextSpec(undefined).source).toBe('fallback');
    expect(resolveModelContextSpec(undefined).maxContextTokens).toBe(GEMINI_1M_CONTEXT);
    expect(resolveModelContextSpec('custom-local-llm').source).toBe('fallback');
    expect(resolveModelContextSpec('custom-local-llm').maxContextTokens).toBe(GEMINI_1M_CONTEXT);
  });

  it('sanitizes and applies customContextMaxTokens override within safe bounds', () => {
    expect(sanitizeCustomContextMax(null)).toBeNull();
    expect(sanitizeCustomContextMax(0)).toBeNull();
    expect(sanitizeCustomContextMax(-5000)).toBeNull();
    expect(sanitizeCustomContextMax(Number.NaN)).toBeNull();
    expect(sanitizeCustomContextMax(50_000_000)).toBeNull();
    expect(sanitizeCustomContextMax(2_097_152)).toBe(2_097_152);

    const spec = resolveModelContextSpec('gemini-4-neon-medium', 512_000);
    expect(spec.source).toBe('override');
    expect(spec.maxContextTokens).toBe(512_000);
  });

  it('evaluates normal -> warn -> high accurately for Gemini 4 in Auto mode', () => {
    const settings = { contextWarnMode: 'auto' as const, contextWarnTokens: 450_000, customContextMaxTokens: null };

    const low = evaluateContextUsage(150_000, 'gemini-4-neon-medium', settings);
    expect(low.level).toBe('normal');
    expect(low.usedPct).toBe(14);

    const mid = evaluateContextUsage(302_800, 'gemini-4-neon-medium', settings);
    expect(mid.level).toBe('warn');
    expect(mid.usedPct).toBe(29);
    expect(mid.warnPct).toBe(24);
    expect(mid.compactPct).toBe(43);

    const high = evaluateContextUsage(450_000, 'gemini-4-neon-medium', settings);
    expect(high.level).toBe('high');
    expect(high.usedPct).toBe(43);
  });

  it('evaluates Claude 200k accurately in Auto mode (warn 120k, high 160k)', () => {
    const settings = { contextWarnMode: 'auto' as const, contextWarnTokens: 450_000, customContextMaxTokens: null };

    expect(evaluateContextUsage(100_000, 'claude-sonnet-4', settings).level).toBe('normal');
    expect(evaluateContextUsage(125_000, 'claude-sonnet-4', settings).level).toBe('warn');
    const high = evaluateContextUsage(160_000, 'claude-sonnet-4', settings);
    expect(high.level).toBe('high');
    expect(high.usedPct).toBe(80);
  });

  it('respects manual threshold and clamps it cleanly to model maxTokens', () => {
    const geminiManual = evaluateContextUsage(600_000, 'gemini-4-neon-medium', {
      contextWarnMode: 'manual',
      contextWarnTokens: 750_000,
      customContextMaxTokens: null,
    });
    expect(geminiManual.compactTokens).toBe(750_000);
    expect(geminiManual.level).toBe('warn');

    const claudeClamped = evaluateContextUsage(200_000, 'claude-sonnet-4', {
      contextWarnMode: 'manual',
      contextWarnTokens: 450_000,
      customContextMaxTokens: null,
    });
    expect(claudeClamped.compactTokens).toBe(200_000);
    expect(claudeClamped.compactPct).toBe(100);
    expect(claudeClamped.level).toBe('high');
  });

  it('formats token counts and model limits concisely for narrow sidebars', () => {
    expect(formatContextTokens(0)).toBe('0');
    expect(formatContextTokens(850)).toBe('850');
    expect(formatContextTokens(12_400)).toBe('12.4k');
    expect(formatContextTokens(302_800)).toBe('303k');
    expect(formatContextTokens(1_250_000)).toBe('1.3M');

    expect(formatContextLimit(GEMINI_1M_CONTEXT)).toBe('1M');
    expect(formatContextLimit(GEMINI_2M_CONTEXT)).toBe('2M');
    expect(formatContextLimit(1_000_000)).toBe('1M');
    expect(formatContextLimit(400_000)).toBe('400k');
    expect(formatContextLimit(200_000)).toBe('200k');
  });

  it('allows usedPct to exceed 100% when context overflows model limit', () => {
    const over = evaluateContextUsage(230_000, 'claude-sonnet-4', {
      contextWarnMode: 'auto',
      contextWarnTokens: 450_000,
      customContextMaxTokens: null,
    });
    expect(over.usedPct).toBe(115);
    expect(over.level).toBe('high');
  });

  it('estimates context burn rate and remaining turns to /compact', () => {
    expect(estimateContextPace(50_000, 1, 160_000)).toBeNull();
    expect(estimateContextPace(0, 5, 160_000)).toBeNull();
    expect(estimateContextPace(Number.NaN, 5, 160_000)).toBeNull();
    expect(estimateContextPace(100_000, 5, 0)).toBeNull();

    expect(estimateContextPace(100_000, 5, 160_000)).toEqual({
      avgPerTurn: 20_000,
      turnsToCompact: 3,
    });

    expect(estimateContextPace(180_000, 6, 160_000)).toEqual({
      avgPerTurn: 30_000,
      turnsToCompact: 0,
    });
  });
});

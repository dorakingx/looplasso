/**
 * Tunable defaults. These are product starting points, NOT measurements.
 * Tests and docs read them from here so the three stay consistent.
 */
export const LIMITS = {
  /**
   * Total model calls for the whole run (worker + supervisor + recovery).
   * Started at 12 with a recovery reserve of 4 (worker pool 8). Measured: healthy runs 6 calls,
   * slow-but-progressing CI 9 calls (tests/results/bench.json), which exceeds the worker pool,
   * so raised to 16 with a reserve of 5.
   */
  modelCalls: 16,
  /** Total gateway tool attempts (accepted + rejected) for the whole run. */
  toolAttempts: 40,
  /** Wall-clock deadline for the run. */
  deadlineMs: 120_000,
  /** Automatic handoffs to a recovery worker. */
  maxHandoffs: 1,
  /** Tool concurrency per run. */
  toolConcurrency: 1,
  /** Tokens (input + output, reserved upper bound) for the whole run. */
  maxTotalTokens: 120_000,
  /** Max output tokens requested per model call (reserved up-front). */
  maxOutputTokensPerCall: 2_048,
  /** Max function calls accepted from a single model response. */
  maxCallsPerModelTurn: 10,
  /** Per model call timeout. */
  modelCallTimeoutMs: 30_000,
  /** Broker-level retries per logical model call (each attempt is counted). */
  modelRetries: 1,
} as const;

/** Capacity held back for recovery so a spiralling worker cannot spend it. */
export const RECOVERY_RESERVE = {
  modelCalls: 5,
  toolAttempts: 10,
  tokens: 40_000,
} as const;

export const WATCHDOG = {
  /** Same fingerprint (op + args + target + result class + state version) without progress. */
  repeatThreshold: 3,
  /** Attempts in a row without any progress or observed state change. */
  noProgressWindow: 8,
  /** Policy violations (unknown tool, out-of-contract target, forbidden args) before revocation. */
  violationThreshold: 2,
  /** Minimum interval between polls of the same pollable target. */
  minPollIntervalMs: 1_000,
  /** Grace period to let an in-flight tool settle after revocation before marking it unknown. */
  quiesceTimeoutMs: 3_000,
} as const;

export const REQUIRED_CI_JOBS = ['build', 'test', 'lint'] as const;

/** Evidence must be issued after the head commit and not be expired. */
export const CI_EVIDENCE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/**
 * Price table (USD per 1M tokens) for cost *estimates*. Values are taken from the
 * public Gemini pricing page as checked on 2026-11-28 and can be overridden by env.
 * The estimate is always shown next to raw token usage, never instead of it.
 */
export const PRICE_TABLE: Record<string, { inPerM: number; outPerM: number; checked: string }> = {
  'gemini-3.5-flash-lite': { inPerM: 0.3, outPerM: 2.5, checked: '2026-11-28' },
  'gemini-3.8-flash': { inPerM: 0.75, outPerM: 3.75, checked: '2026-11-28' },
};

export function priceFor(model: string): { inPerM: number; outPerM: number; source: string } | null {
  const envIn = process.env.LL_PRICE_IN_PER_MTOK;
  const envOut = process.env.LL_PRICE_OUT_PER_MTOK;
  if (envIn && envOut) return { inPerM: Number(envIn), outPerM: Number(envOut), source: 'env' };
  const p = PRICE_TABLE[model];
  return p ? { inPerM: p.inPerM, outPerM: p.outPerM, source: `pricing page checked ${p.checked}` } : null;
}

export const DEFAULT_MODEL = process.env.LL_GEMINI_MODEL || 'gemini-3.5-flash-lite';

/**
 * Shared run budget. Worker, supervisor and recovery all draw from the same
 * counters; nothing resets on handoff or restart. The worker pool excludes the
 * recovery reserve, so a spiralling worker hits its ceiling while capacity for
 * recovery still exists. Model calls are reserved (with max output tokens)
 * before the call and settled afterwards.
 */
import type { Store } from './store.js';
import type { TaskContract } from './contract.js';
import { priceFor } from './config.js';

export type Role = 'worker' | 'recovery' | 'supervisor';
export type BudgetDenial = 'WORKER_POOL_EXHAUSTED' | 'TOTAL_EXHAUSTED';

export interface Reservation {
  run_id: string;
  role: Role;
  tokens: number;
  settled: boolean;
}

function limitsFor(c: TaskContract, role: Role) {
  const b = c.budget;
  if (role === 'worker') {
    return {
      modelCalls: b.model_calls - b.recovery_reserve.model_calls,
      toolAttempts: b.tool_attempts - b.recovery_reserve.tool_attempts,
      tokens: b.max_total_tokens - b.recovery_reserve.tokens,
    };
  }
  return { modelCalls: b.model_calls, toolAttempts: b.tool_attempts, tokens: b.max_total_tokens };
}

export class Budget {
  constructor(private store: Store) {}

  tokensCommitted(run_id: string): number {
    const b = this.store.budget(run_id);
    return b.tokens_in + b.tokens_out + b.tokens_reserved + b.tokens_charged_unknown;
  }

  /** Synchronous; call inside the same tick as the run-state check. */
  reserveModelCall(c: TaskContract, role: Role, estInputTokens: number, maxOutputTokens: number): { ok: true; reservation: Reservation } | { ok: false; reason: BudgetDenial } {
    const run_id = c.run_id;
    return this.store.tx(() => {
      const b = this.store.budget(run_id);
      const lim = limitsFor(c, role);
      const total = limitsFor(c, 'recovery');
      const need = estInputTokens + maxOutputTokens;
      const committed = this.tokensCommitted(run_id);
      if (b.model_calls_used + 1 > total.modelCalls || committed + need > total.tokens) return { ok: false as const, reason: 'TOTAL_EXHAUSTED' as const };
      if (b.model_calls_used + 1 > lim.modelCalls || committed + need > lim.tokens) return { ok: false as const, reason: 'WORKER_POOL_EXHAUSTED' as const };
      this.store.db
        .prepare(`UPDATE budgets SET model_calls_used = model_calls_used + 1, model_calls_inflight = model_calls_inflight + 1, tokens_reserved = tokens_reserved + ? WHERE run_id = ?`)
        .run(need, run_id);
      return { ok: true as const, reservation: { run_id, role, tokens: need, settled: false } };
    });
  }

  settleModelCall(r: Reservation, usage: { input: number; output: number } | null, model: string): void {
    if (r.settled) return;
    r.settled = true;
    const price = priceFor(model);
    this.store.tx(() => {
      if (usage) {
        const cost = price ? (usage.input * price.inPerM + usage.output * price.outPerM) / 1e6 : 0;
        this.store.db
          .prepare(
            `UPDATE budgets SET model_calls_inflight = model_calls_inflight - 1, tokens_reserved = tokens_reserved - ?, tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, cost_usd_est = cost_usd_est + ? WHERE run_id = ?`,
          )
          .run(r.tokens, usage.input, usage.output, cost, r.run_id);
      } else {
        // Usage unknown (cancelled, transport error, provider omitted it): charge the
        // full reservation conservatively and count it separately. Never shown as zero.
        this.store.db
          .prepare(
            `UPDATE budgets SET model_calls_inflight = model_calls_inflight - 1, tokens_reserved = tokens_reserved - ?, tokens_charged_unknown = tokens_charged_unknown + ?, usage_unknown_calls = usage_unknown_calls + 1 WHERE run_id = ?`,
          )
          .run(r.tokens, r.tokens, r.run_id);
      }
    });
  }

  chargeToolAttempt(c: TaskContract, role: Role): { ok: true } | { ok: false; reason: BudgetDenial } {
    return this.store.tx(() => {
      const b = this.store.budget(c.run_id);
      if (b.tool_attempts_used + 1 > limitsFor(c, 'recovery').toolAttempts) return { ok: false as const, reason: 'TOTAL_EXHAUSTED' as const };
      if (b.tool_attempts_used + 1 > limitsFor(c, role).toolAttempts) return { ok: false as const, reason: 'WORKER_POOL_EXHAUSTED' as const };
      this.store.db.prepare(`UPDATE budgets SET tool_attempts_used = tool_attempts_used + 1 WHERE run_id = ?`).run(c.run_id);
      return { ok: true as const };
    });
  }

  remaining(c: TaskContract) {
    const b = this.store.budget(c.run_id);
    const total = limitsFor(c, 'recovery');
    return {
      model_calls: total.modelCalls - b.model_calls_used,
      tool_attempts: total.toolAttempts - b.tool_attempts_used,
      tokens: total.tokens - this.tokensCommitted(c.run_id),
    };
  }
}

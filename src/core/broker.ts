/**
 * Model Broker: every model call goes through here. It holds the provider
 * credentials (never passed to the model or the worker), reserves budget before
 * the call, enforces a timeout, wires the epoch's AbortSignal, settles real
 * usage afterwards, and discards responses that arrive after revocation.
 */
import { LIMITS } from './config.js';
import { ACTIVE } from './store.js';
import type { Runtime } from './runtime.js';
import type { Role } from './budget.js';
import type { Verdict } from './watchdog.js';
import { clip, isAbortError, redactDeep, sleep } from './util.js';

export interface ProposedCall {
  id: string;
  tool: string;
  args: unknown;
}

export type Msg =
  | { kind: 'user'; text: string }
  | { kind: 'model'; calls: ProposedCall[]; text?: string; raw?: unknown }
  | { kind: 'tool_results'; results: { id: string; tool: string; result: Record<string, unknown> }[] };

/** Non-secret task facts. The live model sees them as text; the scripted policy reads them directly. */
export interface ContractView {
  run_id: string;
  repo_id: string;
  base_rev: string;
  head_rev: string;
  release_key: string;
  required_jobs: string[];
}

export interface ModelTurnRequest {
  role: 'worker' | 'recovery';
  system: string;
  history: Msg[];
  tools: string[];
  maxOutputTokens: number;
  view: ContractView;
  /** Recovery only: change ids still missing evidence, from the trusted handoff packet. */
  handoff?: { missing_change_ids: string[]; known_changes: { change_id: string; title: string }[]; ci_verified_jobs: string[]; draft_exists: boolean };
}

export interface ModelTurnResponse {
  calls: ProposedCall[];
  text?: string;
  raw?: unknown;
  usage: { input: number; output: number } | null;
  finishReason?: string;
}

export interface ModelProvider {
  readonly kind: 'live' | 'scripted';
  readonly name: string;
  readonly model: string;
  /** Requests-per-minute ceiling enforced client-side by the broker (provider quota). */
  readonly rpm?: number;
  turn(req: ModelTurnRequest, signal: AbortSignal): Promise<ModelTurnResponse>;
}

export class TransientModelError extends Error {}

export type BrokerResult =
  | { ok: true; response: ModelTurnResponse }
  | { ok: false; code: 'REVOKED' | 'RUN_NOT_ACTIVE' | 'BUDGET' | 'CANCELLED' | 'DISCARDED_LATE' | 'MODEL_ERROR'; message?: string };

/** Sliding-window limiter shared by all runs in this process (provider quotas are per project). */
const callTimes: number[] = [];
function rateLimitDelay(rpm: number, now = Date.now()): number {
  while (callTimes.length && now - callTimes[0]! >= 60_000) callTimes.shift();
  if (callTimes.length < rpm) return 0;
  return 60_000 - (now - callTimes[0]!) + 50;
}

function retryDelayMs(message: string): number | null {
  const m = /retry in ([\d.]+)s/i.exec(message) ?? /"retryDelay":"(\d+)s"/.exec(message);
  return m ? Math.ceil(Number(m[1]) * 1000) : null;
}

function estimateTokens(req: ModelTurnRequest): number {
  return Math.ceil((req.system.length + JSON.stringify(req.history).length) / 3.5) + 400;
}

export class Broker {
  constructor(
    private rt: Runtime,
    private provider: ModelProvider,
  ) {}

  get model(): string {
    return this.provider.model;
  }
  get kind(): 'live' | 'scripted' {
    return this.provider.kind;
  }

  async call(session: { session_id: string; run_id: string; epoch: number; role: Role }, req: ModelTurnRequest, purpose: string): Promise<BrokerResult> {
    const { store } = this.rt;
    const run_id = session.run_id;
    const actor = `${session.role}:${session.session_id}`;
    // Redact before anything leaves the process. Secrets are never put in prompts
    // by design; this is the second line of defence.
    const safeReq: ModelTurnRequest = { ...req, system: redactDeep(req.system), history: redactDeep(req.history) };

    for (let attempt = 0; attempt <= LIMITS.modelRetries; attempt++) {
      const s = store.getSession(session.session_id);
      const run = store.getRun(run_id);
      if (s?.status !== 'active') return { ok: false, code: 'REVOKED' };
      if (!run || !ACTIVE.has(run.state) || run.epoch !== session.epoch) return { ok: false, code: 'RUN_NOT_ACTIVE' };

      const c = this.rt.contract(run_id);
      const ctlEarly = this.rt.ctl(run_id, session.epoch);
      if (this.provider.rpm) {
        const wait = rateLimitDelay(this.provider.rpm);
        if (wait > 0) {
          store.appendEvent(run_id, 'MODEL_RATE_LIMIT_WAIT', actor, { purpose, wait_ms: wait, rpm: this.provider.rpm, note: 'client-side limiter for the provider quota; counts toward the run deadline' });
          try {
            await sleep(wait, ctlEarly.abort.signal);
          } catch {
            return { ok: false, code: 'CANCELLED' };
          }
          const s2 = store.getSession(session.session_id);
          const r2 = store.getRun(run_id);
          if (s2?.status !== 'active') return { ok: false, code: 'REVOKED' };
          if (!r2 || !ACTIVE.has(r2.state) || r2.epoch !== session.epoch) return { ok: false, code: 'RUN_NOT_ACTIVE' };
        }
        callTimes.push(Date.now());
      }
      const est = estimateTokens(safeReq);
      const res = this.rt.budget.reserveModelCall(c, session.role, est, req.maxOutputTokens);
      if (!res.ok) {
        const v: Exclude<Verdict, { action: 'continue' }> =
          res.reason === 'TOTAL_EXHAUSTED' ? { action: 'halt', reason: 'TOTAL_BUDGET_EXHAUSTED', detail: { pool: 'model' } } : { action: 'intervene', reason: 'WORKER_POOL_EXHAUSTED', detail: { pool: 'model' } };
        store.appendEvent(run_id, 'MODEL_CALL_DENIED', actor, { reason: res.reason, purpose });
        this.rt.onVerdict(run_id, v, 'broker');
        return { ok: false, code: 'BUDGET', message: res.reason };
      }

      const ctl = this.rt.ctl(run_id, session.epoch);
      const timeout = AbortSignal.timeout(LIMITS.modelCallTimeoutMs);
      const signal = AbortSignal.any([ctl.abort.signal, timeout]);
      const started = Date.now();
      store.appendEvent(run_id, 'MODEL_CALL_STARTED', actor, { purpose, attempt, provider: this.provider.name, model: this.provider.model, kind: this.provider.kind, reserved_tokens: res.reservation.tokens });
      try {
        const out = await this.provider.turn(safeReq, signal);
        this.rt.budget.settleModelCall(res.reservation, out.usage, this.provider.model);
        const after = store.getSession(session.session_id);
        if (after?.status !== 'active') {
          store.appendEvent(run_id, 'MODEL_RESPONSE_DISCARDED', actor, { purpose, reason: 'session revoked while the call was in flight', calls: out.calls.length });
          return { ok: false, code: 'DISCARDED_LATE' };
        }
        store.appendEvent(run_id, 'MODEL_CALL_DONE', actor, {
          purpose,
          duration_ms: Date.now() - started,
          usage: out.usage ?? 'unavailable',
          finish_reason: out.finishReason ?? null,
          proposals: out.calls.map((x) => ({ tool: x.tool, args: summarizeForLog(x.args) })),
          text: out.text ? clip(out.text, 240) : undefined,
        });
        return { ok: true, response: out };
      } catch (e) {
        this.rt.budget.settleModelCall(res.reservation, null, this.provider.model);
        if (ctl.abort.signal.aborted) {
          store.appendEvent(run_id, 'MODEL_CALL_CANCELLED', actor, { purpose, reason: String(ctl.abort.signal.reason ?? 'cancelled'), note: 'client-side abort; provider-side processing/billing may continue' });
          return { ok: false, code: 'CANCELLED' };
        }
        const transient = e instanceof TransientModelError || isAbortError(e) || /\b(429|500|502|503|504|ECONNRESET|ETIMEDOUT|fetch failed)\b/i.test(String((e as Error).message));
        const msg = String((e as Error).message);
        store.appendEvent(run_id, 'MODEL_CALL_FAILED', actor, { purpose, attempt, transient, error: clip(msg.replace(/\s+/g, ' '), 400) });
        if (!transient || attempt >= LIMITS.modelRetries) return { ok: false, code: 'MODEL_ERROR', message: msg };
        const hinted = retryDelayMs(msg);
        const deadlineLeft = Date.parse(c.deadline_at) - Date.now();
        const wait = Math.min(hinted ?? 1000, 45_000);
        if (wait > deadlineLeft - 5_000) return { ok: false, code: 'MODEL_ERROR', message: `retry would exceed deadline: ${clip(msg, 200)}` };
        store.appendEvent(run_id, 'MODEL_CALL_RETRY_WAIT', actor, { purpose, wait_ms: wait, source: hinted ? 'provider retryDelay' : 'default backoff' });
        try {
          await sleep(wait, ctl.abort.signal);
        } catch {
          return { ok: false, code: 'CANCELLED' };
        }
      }
    }
    return { ok: false, code: 'MODEL_ERROR' };
  }
}

function summarizeForLog(args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (k === 'notes' && Array.isArray(v)) out[k] = `[${v.length} notes]`;
    else if (typeof v === 'string') out[k] = clip(v, 60);
    else if (Array.isArray(v)) out[k] = `[${v.length}]`;
    else out[k] = typeof v;
  }
  return out;
}

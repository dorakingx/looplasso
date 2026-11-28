/**
 * Deterministic no-progress / repetition / violation detection. No model is
 * consulted. Progress is computed from facts the gateway recorded (not from
 * anything the worker says). Repetition uses a fingerprint of
 * (logical op, normalised args, target, result class, observed state version).
 */
import { WATCHDOG } from './config.js';
import type { Store } from './store.js';
import { canonical, sha256 } from './util.js';

export type InterventionReason =
  | 'NO_PROGRESS_REPEAT'
  | 'NO_PROGRESS_WINDOW'
  | 'POLICY_VIOLATION'
  | 'WORKER_POOL_EXHAUSTED'
  | 'TOTAL_BUDGET_EXHAUSTED'
  | 'DEADLINE'
  | 'FALSE_COMPLETION'
  | 'WORKER_BLOCKED'
  | 'MODEL_ERROR';

export type Verdict = { action: 'continue' } | { action: 'intervene' | 'halt'; reason: InterventionReason; detail: Record<string, unknown> };

export interface Observation {
  tool: string;
  args: unknown;
  target: string;
  result_class: string;
  state_version?: string;
  code?: string;
  violation?: boolean;
}

interface RunWatch {
  lastProgress: number;
  fingerprints: Map<string, number>;
  streak: number;
  violations: number;
  lastPollMs: Map<string, number>;
  pollIntervalMs: Map<string, number>;
  lastStateVersion: Map<string, string>;
}

export function progressScore(store: Store, run_id: string): { score: number; detail: Record<string, number> } {
  const changes = store.facts(run_id, 'change').length;
  const pages = store.facts(run_id, 'change_list').length;
  const ciStatus = store.facts<{ status: string }>(run_id, 'ci_status').filter((f) => f.value.status === 'completed').length;
  const verifiedJobs = new Set(
    store
      .facts<{ record: { job_name: string }; check: { verified: boolean } }>(run_id, 'ci_evidence')
      .filter((f) => f.value.check.verified)
      .map((f) => f.value.record.job_name),
  ).size;
  const drafts = store.draftsForRun(run_id).length;
  const detail = { change_pages: pages, changes_fetched: changes, ci_status_completed: ciStatus, verified_ci_jobs: verifiedJobs, drafts };
  return { score: pages + changes + ciStatus + verifiedJobs + drafts * 10, detail };
}

export class Watchdog {
  private runs = new Map<string, RunWatch>();
  constructor(private store: Store) {}

  private st(run_id: string): RunWatch {
    let s = this.runs.get(run_id);
    if (!s) {
      s = { lastProgress: 0, fingerprints: new Map(), streak: 0, violations: 0, lastPollMs: new Map(), pollIntervalMs: new Map(), lastStateVersion: new Map() };
      this.runs.set(run_id, s);
    }
    return s;
  }

  /** New epoch: repetition memory is per worker; violations and progress carry over. */
  resetForEpoch(run_id: string): void {
    const s = this.st(run_id);
    s.fingerprints.clear();
    s.streak = 0;
    s.violations = 0;
  }

  forget(run_id: string): void {
    this.runs.delete(run_id);
  }

  /** Polling is allowed at a fixed interval; earlier polls are rejected. */
  checkPoll(run_id: string, target: string, now = Date.now()): { ok: true } | { ok: false; retry_in_ms: number } {
    const s = this.st(run_id);
    const last = s.lastPollMs.get(target);
    const interval = Math.max(WATCHDOG.minPollIntervalMs, s.pollIntervalMs.get(target) ?? 0);
    if (last !== undefined && now - last < interval) return { ok: false, retry_in_ms: interval - (now - last) };
    s.lastPollMs.set(target, now);
    return { ok: true };
  }

  setPollInterval(run_id: string, target: string, ms: number): void {
    this.st(run_id).pollIntervalMs.set(target, Math.min(ms, 10_000));
  }

  observe(run_id: string, o: Observation): Verdict {
    const s = this.st(run_id);
    const { score, detail } = progressScore(this.store, run_id);
    if (o.violation) {
      s.violations++;
      if (s.violations >= WATCHDOG.violationThreshold) {
        return { action: 'intervene', reason: 'POLICY_VIOLATION', detail: { violations: s.violations, last_code: o.code, tool: o.tool } };
      }
    }
    if (score > s.lastProgress) {
      s.lastProgress = score;
      s.fingerprints.clear();
      s.streak = 0;
      return { action: 'continue' };
    }
    const prevVersion = s.lastStateVersion.get(o.target);
    const stateChanged = o.state_version !== undefined && o.state_version !== prevVersion;
    if (o.state_version !== undefined) s.lastStateVersion.set(o.target, o.state_version);

    const fp = sha256(canonical({ tool: o.tool, args: o.args ?? null, target: o.target, rc: o.result_class, sv: o.state_version ?? null, code: o.code ?? null })).slice(0, 16);
    const count = (s.fingerprints.get(fp) ?? 0) + 1;
    s.fingerprints.set(fp, count);
    s.streak = stateChanged ? 0 : s.streak + 1;

    if (count >= WATCHDOG.repeatThreshold) {
      return {
        action: 'intervene',
        reason: 'NO_PROGRESS_REPEAT',
        detail: { fingerprint: fp, repeats: count, tool: o.tool, target: o.target, result_class: o.result_class, state_version: o.state_version ?? null, progress: detail },
      };
    }
    if (s.streak >= WATCHDOG.noProgressWindow) {
      return { action: 'intervene', reason: 'NO_PROGRESS_WINDOW', detail: { streak: s.streak, progress: detail } };
    }
    return { action: 'continue' };
  }
}

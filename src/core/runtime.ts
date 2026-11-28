/**
 * Shared in-process runtime: store, budget, watchdog, contract cache, and the
 * per-(run, epoch) cancellation registry. Revoking an epoch aborts every model
 * call, tool call and timer registered under it.
 */
import { Store } from './store.js';
import { Budget } from './budget.js';
import { Watchdog, type Verdict } from './watchdog.js';
import { loadContract, type TaskContract } from './contract.js';
import type { Fixture } from '../sandbox/fixture.js';

export interface EpochCtl {
  run_id: string;
  epoch: number;
  abort: AbortController;
  timers: Set<NodeJS.Timeout>;
}

export class Runtime {
  readonly budget: Budget;
  readonly watchdog: Watchdog;
  private contracts = new Map<string, TaskContract>();
  private fixtures = new Map<string, Fixture>();
  private ctls = new Map<string, EpochCtl>();
  /** Set by the supervisor; called by the gateway / broker when a verdict requires action. */
  onVerdict: (run_id: string, v: Exclude<Verdict, { action: 'continue' }>, source: string) => void = () => {};

  constructor(readonly store: Store) {
    this.budget = new Budget(store);
    this.watchdog = new Watchdog(store);
  }

  contract(run_id: string): TaskContract {
    let c = this.contracts.get(run_id);
    if (!c) {
      const run = this.store.getRun(run_id);
      if (!run) throw new Error(`unknown run ${run_id}`);
      c = loadContract(run.contract_json, run.contract_sha);
      this.contracts.set(run_id, c);
    }
    return c;
  }

  fixture(run_id: string): Fixture {
    let f = this.fixtures.get(run_id);
    if (!f) {
      const run = this.store.getRun(run_id);
      if (!run) throw new Error(`unknown run ${run_id}`);
      f = JSON.parse(run.fixture_json) as Fixture;
      this.fixtures.set(run_id, f);
    }
    return f;
  }

  ctl(run_id: string, epoch: number): EpochCtl {
    const key = `${run_id}#${epoch}`;
    let c = this.ctls.get(key);
    if (!c) {
      c = { run_id, epoch, abort: new AbortController(), timers: new Set() };
      this.ctls.set(key, c);
    }
    return c;
  }

  /** Abort everything registered for epochs < keepFrom (or all epochs if keepFrom is undefined). */
  cancelEpochs(run_id: string, reason: string, keepFrom?: number): number {
    let n = 0;
    for (const [key, c] of this.ctls) {
      if (c.run_id !== run_id) continue;
      if (keepFrom !== undefined && c.epoch >= keepFrom) continue;
      if (!c.abort.signal.aborted) {
        c.abort.abort(reason);
        n++;
      }
      for (const t of c.timers) clearTimeout(t);
      c.timers.clear();
      this.ctls.delete(key);
    }
    return n;
  }
}

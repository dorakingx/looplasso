/**
 * Headless runner.
 *   npm run scenario -- --scenario B-spiral [--seed 7] [--changes 5]
 *   npm run scenario -- --policy diligent --fault ci_stuck
 *   npm run live -- --fault ci_stuck
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createApp } from '../src/core/app.js';
import { FAULT_PRESETS, SCENARIOS } from '../src/core/scenarios.js';
import type { Policy } from '../src/core/providers/scripted.js';
import type { EventRow } from '../src/core/store.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'scenario' },
    scenario: { type: 'string' },
    policy: { type: 'string' },
    fault: { type: 'string' },
    seed: { type: 'string', default: '7' },
    changes: { type: 'string', default: '5' },
    quiet: { type: 'boolean', default: false },
  },
});

const sc = values.scenario ? SCENARIOS.find((s) => s.id === values.scenario) : undefined;
if (values.scenario && !sc) {
  console.error(`unknown scenario. choose: ${SCENARIOS.map((s) => s.id).join(', ')}`);
  process.exit(2);
}
const faultName = values.fault ?? sc?.fault ?? (values.mode === 'live' ? 'ci_stuck' : 'none');
const preset = FAULT_PRESETS[faultName];
if (!preset) {
  console.error(`unknown fault. choose: ${Object.keys(FAULT_PRESETS).join(', ')}`);
  process.exit(2);
}

export function brief(e: EventRow): string {
  const d = e.data as Record<string, unknown>;
  switch (e.type) {
    case 'TOOL_RESULT':
    case 'TOOL_RESULT_LATE':
      return `${d.tool} -> ${d.result_class}${d.state_version ? ` (${d.state_version})` : ''}`;
    case 'TOOL_REJECTED':
    case 'TOOL_VIOLATION':
      return `${d.tool} x ${d.code}`;
    case 'WORKER_REVOKED':
      return `${d.reason} epoch ${d.old_epoch}->${d.new_epoch}`;
    case 'VERIFICATION_RESULT':
      return `pass=${d.pass} ${((d.checks as { id: string; pass: boolean }[]) ?? []).filter((c) => !c.pass).map((c) => c.id).join(',')}`;
    case 'RUN_HALTED':
      return String(d.reason);
    case 'MODEL_CALL_DONE':
      return `${JSON.stringify(d.usage)} ${JSON.stringify(((d.proposals as { tool: string }[]) ?? []).map((p) => p.tool))}`;
    case 'RECOVERY_STARTED':
      return `tools=${JSON.stringify(d.tools)}`;
    default:
      return '';
  }
}

const app = createApp();
const mode = values.mode === 'live' ? 'live' : 'scenario';
const run_id = app.supervisor.start({
  mode,
  seed: Number(values.seed),
  changeCount: Number(values.changes),
  faults: preset.faults,
  policy: (values.policy ?? sc?.policy ?? 'diligent') as Policy,
  label: sc?.id ?? `cli:${faultName}`,
});
const t0 = Date.now();
console.log(`run ${run_id}  mode=${mode}${mode === 'scenario' ? ' (SIMULATED model decisions)' : ''}  fault=${faultName}`);
app.store.on('event', (e: EventRow) => {
  if (values.quiet || e.run_id !== run_id) return;
  console.log(`${((e.ts_ms - t0) / 1000).toFixed(2).padStart(6)}s  e${e.epoch}  ${e.type.padEnd(26)} ${brief(e)}`);
});
const state = await app.supervisor.waitFor(run_id);
const b = app.store.budget(run_id);
const run = app.store.getRun(run_id)!;
console.log(
  `\nfinal: ${state}${run.halt_reason ? ` (${run.halt_reason})` : ''}  handoffs=${run.handoffs_used}  model_calls=${b.model_calls_used}  tool_attempts=${b.tool_attempts_used}  tokens in/out=${b.tokens_in}/${b.tokens_out}  unknown-usage calls=${b.usage_unknown_calls}  est=$${b.cost_usd_est.toFixed(5)}`,
);
console.log(`artifacts: artifacts/${run_id}/`);
app.store.close();
process.exit(0);

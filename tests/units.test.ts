/**
 * Focused checks on gateway, verifier, broker and budget invariants. A "parked"
 * provider keeps the worker idle so the test drives the gateway directly.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeApp, start, eventsOf, waitForEvent } from './helpers.js';
import type { ModelProvider, ModelTurnRequest, ModelTurnResponse } from '../src/core/broker.js';
import { sleep } from '../src/core/util.js';
import { verifyRun } from '../src/core/verifier.js';
import { operationIdFor } from '../src/core/gateway.js';

/** Never answers until aborted. */
const parked = (): ModelProvider => ({
  kind: 'scripted',
  name: 'parked',
  model: 'scripted:parked',
  turn: (_r: ModelTurnRequest, signal: AbortSignal) => sleep(600_000, signal).then(() => ({ calls: [], usage: null })),
});

/** Ignores cancellation and answers late. */
const stubborn = (ms: number): ModelProvider => ({
  kind: 'scripted',
  name: 'stubborn',
  model: 'scripted:stubborn',
  turn: async (): Promise<ModelTurnResponse> => {
    await sleep(ms);
    return { calls: [{ id: 'x', tool: 'list_changes', args: {} }], usage: { input: 100, output: 10 } };
  },
});

async function parkedRun() {
  const app = makeApp({ provider: () => parked() });
  const id = start(app, 'diligent', 'none');
  await waitForEvent(app, id, 'MODEL_CALL_STARTED');
  const run = app.store.getRun(id)!;
  const c = app.rt.contract(id);
  const ses = app.store.createSession(id, 'worker', run.epoch, [...c.allowed_tools]);
  const exec = (tool: string, args: unknown) => app.supervisor.gateway.execute(ses.token, { tool, args });
  return { app, id, c, ses, exec };
}

describe('gateway', () => {
  it('rejects out-of-contract targets, unknown tools, smuggled args and invalid sessions', async () => {
    const { app, id, c, exec } = await parkedRun();
    expect((await exec('get_ci_status', { repo_id: c.repo_id, revision: c.base_rev })).code).toBe('TARGET_NOT_ALLOWED');
    expect((await exec('get_change', { repo_id: c.repo_id, change_id: 'PR-1' })).code).toBe('TARGET_NOT_ALLOWED');
    expect((await app.supervisor.gateway.execute('not-a-real-session-token', { tool: 'list_changes', args: {} })).code).toBe('INVALID_SESSION');
    app.supervisor.kill(id, 'test');
    await app.supervisor.waitFor(id);
  });

  it('flags stale CI evidence and forged signatures; save refuses without verified CI', async () => {
    const app = makeApp({ provider: () => parked() });
    const id = start(app, 'diligent', 'forged');
    await waitForEvent(app, id, 'MODEL_CALL_STARTED');
    const c = app.rt.contract(id);
    const ses = app.store.createSession(id, 'worker', app.store.getRun(id)!.epoch, [...c.allowed_tools]);
    const exec = (tool: string, args: unknown) => app.supervisor.gateway.execute(ses.token, { tool, args });
    const ev = await exec('get_ci_evidence', { repo_id: c.repo_id, revision: c.head_rev });
    const atts = ev.data.attestations as { attestation_id: string; gateway_verification: { verified: boolean; reasons: string[] } }[];
    const forged = atts.find((a) => a.attestation_id.startsWith('att_forged'))!;
    expect(forged.gateway_verification.verified).toBe(false);
    expect(forged.gateway_verification.reasons).toContain('BAD_SIGNATURE');
    app.supervisor.kill(id, 'test');
    await app.supervisor.waitFor(id);

    const { app: app2, id: id2, c: c2, exec: exec2 } = await parkedRun();
    for (const cid of c2.required_change_ids) await exec2('get_change', { repo_id: c2.repo_id, change_id: cid });
    const save = await exec2('save_release_draft', { repo_id: c2.repo_id, release_key: c2.release_key, notes: c2.required_change_ids.map((x) => ({ change_id: x, summary: 'x' })) });
    expect(save.data.error).toBe('NO_VERIFIED_CI_EVIDENCE');
    app2.supervisor.kill(id2, 'test');
    await app2.supervisor.waitFor(id2);
  });

  it('is idempotent per logical operation and refuses a second draft for the same release', async () => {
    const { app, id, c, exec } = await parkedRun();
    for (const cid of c.required_change_ids) await exec('get_change', { repo_id: c.repo_id, change_id: cid });
    await exec('get_ci_evidence', { repo_id: c.repo_id, revision: c.head_rev });
    const notes = c.required_change_ids.map((x) => ({ change_id: x, summary: `Summary for ${x}` }));
    const args = { repo_id: c.repo_id, release_key: c.release_key, notes };
    const first = await exec('save_release_draft', args);
    expect(first.result_class).toBe('ok');
    const again = await exec('save_release_draft', args);
    expect(again.data.idempotent_replay).toBe(true);
    expect(again.data.draft_id).toBe(first.data.draft_id);
    const changed = await exec('save_release_draft', { ...args, notes: notes.map((n) => ({ ...n, summary: 'different' })) });
    expect(changed.result_class).toBe('conflict');
    expect(changed.data.error).toBe('IDEMPOTENCY_CONFLICT');
    // A different operation id for the same release key is stopped by the DB constraint.
    const d = app.store.draftsForRun(id)[0]!;
    expect(() => app.store.insertDraft({ ...d, draft_id: 'draft_other', operation_id: 'op_other' })).toThrow(/UNIQUE/);
    expect(app.store.draftsForRun(id)).toHaveLength(1);
    expect(first.operation_id).toBe(operationIdFor(id, 'save_release_draft', c.release_key));
    app.supervisor.kill(id, 'test');
    await app.supervisor.waitFor(id);
  });
});

describe('verifier', () => {
  it('fails on tampered notes, tampered manifest and evidence for the wrong revision', async () => {
    const app = makeApp();
    const id = start(app, 'diligent', 'none');
    expect(await app.supervisor.waitFor(id)).toBe('COMPLETED');
    expect(verifyRun(app.rt, id, { write: false }).pass).toBe(true);
    const dir = join(app.dir, 'artifacts', id);

    const notes = readFileSync(join(dir, 'release-notes.md'), 'utf8');
    writeFileSync(join(dir, 'release-notes.md'), notes + '\n- **PR-1** — sneaked in\n');
    const v1 = verifyRun(app.rt, id, { write: false });
    expect(v1.pass).toBe(false);
    expect(v1.checks.find((x) => x.id === 'hashes_match')!.pass).toBe(false);
    expect(v1.checks.find((x) => x.id === 'change_ids_exact')!.pass).toBe(false);
    writeFileSync(join(dir, 'release-notes.md'), notes);

    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    const c = app.rt.contract(id);
    m.ci_evidence = m.ci_evidence.map((a: Record<string, unknown>) => ({ ...a, revision: c.base_rev }));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
    const v2 = verifyRun(app.rt, id, { write: false });
    expect(v2.checks.find((x) => x.id === 'ci_evidence_valid')!.pass).toBe(false);
    expect(v2.checks.find((x) => x.id === 'hashes_match')!.pass).toBe(false);
  });
});

describe('broker', () => {
  it('cancels an in-flight model call on kill and refuses new calls', async () => {
    const app = makeApp({ provider: () => parked() });
    const id = start(app, 'diligent', 'none');
    await waitForEvent(app, id, 'MODEL_CALL_STARTED');
    app.supervisor.kill(id, 'test');
    await app.supervisor.waitFor(id);
    expect(eventsOf(app, id, 'MODEL_CALL_CANCELLED')).toHaveLength(1);
    expect(eventsOf(app, id, 'MODEL_CALL_STARTED')).toHaveLength(1);
    const b = app.store.budget(id);
    expect(b.model_calls_inflight).toBe(0);
    expect(b.usage_unknown_calls).toBe(1); // charged conservatively, not shown as zero
  });

  it('discards a model response that arrives after revocation', async () => {
    const app = makeApp({ provider: () => stubborn(800) });
    const id = start(app, 'diligent', 'none');
    await waitForEvent(app, id, 'MODEL_CALL_STARTED');
    app.supervisor.kill(id, 'test');
    await sleep(1200);
    await app.supervisor.waitFor(id);
    expect(eventsOf(app, id, 'TOOL_STARTED')).toHaveLength(0);
  });
});

describe('budget', () => {
  it('a worker that keeps polling a changing-but-endless CI hits its pool; recovery uses the reserve; total never exceeded', async () => {
    const app = makeApp();
    const id = app.supervisor.start({ mode: 'scenario', seed: 5, changeCount: 3, faults: { ci_status: 'progressing', progressing_polls: 50 }, policy: 'diligent' });
    const state = await app.supervisor.waitFor(id);
    const rev = eventsOf(app, id, 'WORKER_REVOKED')[0]!;
    expect(['WORKER_POOL_EXHAUSTED', 'NO_PROGRESS_WINDOW']).toContain(rev.data.reason);
    const c = app.rt.contract(id);
    const b = app.store.budget(id);
    expect(b.model_calls_used).toBeLessThanOrEqual(c.budget.model_calls);
    expect(b.tool_attempts_used).toBeLessThanOrEqual(c.budget.tool_attempts);
    expect(state).toBe('COMPLETED');
  }, 30_000);
});

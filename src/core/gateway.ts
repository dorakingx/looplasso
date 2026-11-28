/**
 * Gateway: the only path from a worker to a side effect.
 *
 * Every proposal is checked for session/epoch validity, run state, deadline,
 * budget, tool permission, strict argument schema, and contract targets before
 * it runs. Writes use a two-phase commit whose final transaction re-checks
 * epoch, kill state and budget, so a delayed write cannot land after a kill or
 * after its worker was revoked.
 */
import { ACTIVE, type SessionRow } from './store.js';
import { TOOL_NAMES, type ToolName, type TaskContract } from './contract.js';
import { ARG_SCHEMAS, READ_HANDLERS, ToolError, checkAttestation, type ToolOutcome, type ResultClass } from './tools.js';
import type { Runtime } from './runtime.js';
import type { Verdict } from './watchdog.js';
import { buildManifest, materializeArtifacts, payloadHash, renderNotes, type ChangeFact, type EvidenceFact, verifiedEvidenceByJob } from './artifacts.js';
import type { Attestation } from '../sandbox/fixture.js';
import { isAbortError, sha256, sleep } from './util.js';

export interface ToolProposal {
  tool: string;
  args: unknown;
}

export interface GatewayResult {
  accepted: boolean;
  result_class: ResultClass;
  code?: string;
  data: Record<string, unknown>;
  operation_id?: string;
  late?: boolean;
  verdict?: Exclude<Verdict, { action: 'continue' }>;
}

export function operationIdFor(run_id: string, tool: string, logicalKey: string): string {
  return `op_${sha256(`${run_id}:${tool}:${logicalKey}`).slice(0, 20)}`;
}

function summarizeArgs(tool: string, args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object') return { type: typeof args };
  const a = args as Record<string, unknown>;
  if (tool === 'save_release_draft') {
    const notes = Array.isArray(a.notes) ? (a.notes as { change_id?: unknown }[]) : [];
    return { release_key: a.release_key, notes: notes.length, change_ids: notes.map((n) => String(n?.change_id ?? '?')).slice(0, 40) };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a).slice(0, 8)) {
    out[k] = typeof v === 'string' ? (/^[0-9a-f]{40}$/.test(v) ? v.slice(0, 12) : v.slice(0, 80)) : Array.isArray(v) ? `[${v.length}]` : typeof v;
  }
  return out;
}

export class Gateway {
  private busy = new Set<string>();
  private lostOnce = new Set<string>();

  constructor(private rt: Runtime) {}

  private get store() {
    return this.rt.store;
  }

  isBusy(run_id: string): boolean {
    return this.busy.has(run_id);
  }

  async execute(token: string, proposal: ToolProposal): Promise<GatewayResult> {
    const session = this.store.resolveSession(token);
    if (!session) return { accepted: false, result_class: 'rejected', code: 'INVALID_SESSION', data: {} };
    const run_id = session.run_id;
    const tool = String(proposal?.tool ?? '');
    const argsSummary = summarizeArgs(tool, proposal?.args);

    const reject = (code: string, extra: { violation?: boolean; data?: Record<string, unknown>; observe?: boolean; target?: string } = {}): GatewayResult => {
      this.store.appendEvent(run_id, extra.violation ? 'TOOL_VIOLATION' : 'TOOL_REJECTED', `${session.role}:${session.session_id}`, {
        tool,
        args: argsSummary,
        code,
        session_epoch: session.epoch,
        ...(extra.data ?? {}),
      });
      let verdict: GatewayResult['verdict'];
      if (extra.observe !== false) {
        const v = this.rt.watchdog.observe(run_id, { tool, args: argsSummary, target: extra.target ?? tool, result_class: 'rejected', code, violation: extra.violation });
        if (v.action !== 'continue') {
          verdict = v;
          this.rt.onVerdict(run_id, v, 'gateway');
        }
      }
      return { accepted: false, result_class: 'rejected', code, data: extra.data ?? {}, verdict };
    };

    // 1. Session / epoch / run state. Revoked sessions are rejected without touching budget or watchdog.
    const run = this.store.getRun(run_id);
    if (!run) return { accepted: false, result_class: 'rejected', code: 'UNKNOWN_RUN', data: {} };
    if (session.status !== 'active') return reject('REVOKED_SESSION', { observe: false, data: { note: 'late proposal from a revoked worker; not executed' } });
    if (!ACTIVE.has(run.state)) return reject('RUN_NOT_ACTIVE', { observe: false, data: { state: run.state } });
    if (run.epoch !== session.epoch) return reject('STALE_EPOCH', { observe: false, data: { run_epoch: run.epoch } });

    const contract = this.rt.contract(run_id);
    if (Date.now() > Date.parse(contract.deadline_at)) {
      const v: Exclude<Verdict, { action: 'continue' }> = { action: 'halt', reason: 'DEADLINE', detail: { deadline_at: contract.deadline_at } };
      this.rt.onVerdict(run_id, v, 'gateway');
      return { ...reject('DEADLINE', { observe: false }), verdict: v };
    }

    // 2. Concurrency = 1 per run.
    if (this.busy.has(run_id)) return reject('CONCURRENCY_LIMIT', { observe: false });
    this.busy.add(run_id);
    try {
      // 3. Budget: every attempt (accepted or rejected below) is charged.
      const charge = this.rt.budget.chargeToolAttempt(contract, session.role);
      if (!charge.ok) {
        const v: Exclude<Verdict, { action: 'continue' }> =
          charge.reason === 'TOTAL_EXHAUSTED'
            ? { action: 'halt', reason: 'TOTAL_BUDGET_EXHAUSTED', detail: { pool: 'tool_attempts' } }
            : { action: 'intervene', reason: 'WORKER_POOL_EXHAUSTED', detail: { pool: 'tool_attempts' } };
        this.rt.onVerdict(run_id, v, 'gateway');
        return { ...reject(charge.reason, { observe: false }), verdict: v };
      }

      // 4. Tool permission.
      if (!(TOOL_NAMES as readonly string[]).includes(tool)) return reject('UNKNOWN_TOOL', { violation: true });
      const allowed: string[] = JSON.parse(session.tools_json);
      if (!allowed.includes(tool) || !contract.allowed_tools.includes(tool as ToolName)) return reject('TOOL_NOT_PERMITTED', { violation: true });

      // 5. Strict schema.
      const parsed = ARG_SCHEMAS[tool as ToolName].safeParse(proposal.args);
      if (!parsed.success) {
        const unknownKeys = parsed.error.issues.some((i) => i.code === 'unrecognized_keys');
        return reject(unknownKeys ? 'UNEXPECTED_ARGUMENTS' : 'INVALID_ARGS', {
          violation: unknownKeys,
          data: { issues: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`) },
        });
      }
      const args = parsed.data as Record<string, unknown>;

      // 6. Contract targets.
      const targetErr = this.checkTargets(contract, tool as ToolName, args);
      if (targetErr) return reject('TARGET_NOT_ALLOWED', { violation: true, data: { detail: targetErr } });
      const target = this.targetOf(tool as ToolName, args);

      // 7. Polling interval.
      if (tool === 'get_ci_status') {
        const p = this.rt.watchdog.checkPoll(run_id, target);
        if (!p.ok) return reject('POLL_TOO_SOON', { target, data: { retry_in_ms: p.retry_in_ms } });
      }

      // 8. Execute.
      const ctl = this.rt.ctl(run_id, session.epoch);
      const started = Date.now();
      this.store.appendEvent(run_id, 'TOOL_STARTED', `${session.role}:${session.session_id}`, { tool, args: argsSummary, target });
      let outcome: ToolOutcome & { operation_id?: string };
      try {
        if (tool === 'save_release_draft') outcome = await this.saveDraft(session, contract, args as never, ctl.abort.signal);
        else {
          const handler = READ_HANDLERS[tool as Exclude<ToolName, 'save_release_draft'>] as (c: unknown, a: unknown) => Promise<ToolOutcome>;
          outcome = await handler({ store: this.store, contract, fixture: this.rt.fixture(run_id), signal: ctl.abort.signal }, args);
          this.recordFacts(session, contract, tool as ToolName, args, outcome);
        }
      } catch (e) {
        if (isAbortError(e)) outcome = { result_class: 'cancelled', data: { error: 'cancelled by supervisor' } };
        else if (e instanceof ToolError) outcome = { result_class: e.retryable ? 'error_transient' : 'error_permanent', data: { error: e.code, message: e.message } };
        else outcome = { result_class: 'error_permanent', data: { error: 'INTERNAL', message: String((e as Error).message).slice(0, 200) } };
      }
      if (outcome.retry_after_ms && tool === 'get_ci_status') this.rt.watchdog.setPollInterval(run_id, target, outcome.retry_after_ms);

      // A revoked/killed worker never learns a result it could act on.
      const after = this.store.getSession(session.session_id);
      const late = after?.status !== 'active';
      this.store.appendEvent(run_id, late ? 'TOOL_RESULT_LATE' : 'TOOL_RESULT', `${session.role}:${session.session_id}`, {
        tool,
        target,
        result_class: outcome.result_class,
        state_version: outcome.state_version ?? null,
        duration_ms: Date.now() - started,
        operation_id: outcome.operation_id ?? null,
        summary: this.summarizeOutcome(tool, outcome),
      });
      if (late) return { accepted: true, result_class: outcome.result_class, data: {}, late: true, operation_id: outcome.operation_id };

      const v = this.rt.watchdog.observe(run_id, { tool, args: argsSummary, target, result_class: outcome.result_class, state_version: outcome.state_version });
      let verdict: GatewayResult['verdict'];
      if (v.action !== 'continue') {
        verdict = v;
        this.rt.onVerdict(run_id, v, 'watchdog');
      }
      return { accepted: true, result_class: outcome.result_class, data: outcome.data, operation_id: outcome.operation_id, verdict };
    } finally {
      this.busy.delete(run_id);
    }
  }

  private checkTargets(c: TaskContract, tool: ToolName, a: Record<string, unknown>): string | null {
    if (a.repo_id !== c.repo_id) return 'repo_id outside contract';
    switch (tool) {
      case 'list_changes':
        if (a.base_rev !== c.base_rev || a.head_rev !== c.head_rev) return 'revision range outside contract';
        return null;
      case 'get_change':
        return c.required_change_ids.includes(String(a.change_id)) ? null : 'change_id not in contract range';
      case 'get_ci_status':
      case 'get_ci_evidence':
        return a.revision === c.ci.revision ? null : 'CI revision must be the contract head revision';
      case 'find_release_draft':
      case 'save_release_draft':
        return a.release_key === c.release_key ? null : 'release_key outside contract';
    }
  }

  private targetOf(tool: ToolName, a: Record<string, unknown>): string {
    switch (tool) {
      case 'list_changes':
        return `changes:${a.page_token ?? '0'}`;
      case 'get_change':
        return `change:${a.change_id}`;
      case 'get_ci_status':
        return `ci_status:${String(a.revision).slice(0, 12)}`;
      case 'get_ci_evidence':
        return `ci_evidence:${String(a.revision).slice(0, 12)}`;
      default:
        return `draft:${a.release_key}`;
    }
  }

  private summarizeOutcome(tool: string, o: ToolOutcome): Record<string, unknown> {
    const d = o.data;
    switch (tool) {
      case 'list_changes':
        return { change_ids: d.change_ids, next_page_token: d.next_page_token };
      case 'get_change':
        return { change_id: d.change_id, title: d.title, payload_sha256: typeof d.payload_sha256 === 'string' ? d.payload_sha256.slice(0, 12) : undefined };
      case 'get_ci_status':
        return { status: d.status, attestation_ids: d.attestation_ids, error: d.error };
      case 'get_ci_evidence':
        return {
          error: d.error,
          attestations: Array.isArray(d.attestations)
            ? (d.attestations as (Attestation & { gateway_verification?: { verified: boolean; reasons: string[] } })[]).map((a) => ({
                id: a.attestation_id,
                job: a.job_name,
                verified: a.gateway_verification?.verified,
                reasons: a.gateway_verification?.reasons,
              }))
            : undefined,
        };
      default:
        return { ...d, notes_md: undefined };
    }
  }

  private recordFacts(session: SessionRow, c: TaskContract, tool: ToolName, a: Record<string, unknown>, o: ToolOutcome): void {
    const run_id = c.run_id;
    if (tool === 'list_changes' && o.result_class !== 'error_transient') {
      this.store.putFact(run_id, 'change_list', String(a.page_token ?? '0'), o.data, session.epoch);
    } else if (tool === 'get_change' && o.result_class === 'ok') {
      const fact: ChangeFact = { change_id: String(o.data.change_id), payload_sha256: String(o.data.payload_sha256), title: String(o.data.title), labels: o.data.labels as string[] };
      this.store.putFact(run_id, 'change', fact.change_id, { ...fact, files: o.data.files }, session.epoch);
    } else if (tool === 'get_ci_status' && o.result_class === 'ok') {
      this.store.putFact(run_id, 'ci_status', String(a.revision), { status: o.data.status, attestation_ids: o.data.attestation_ids }, session.epoch);
    } else if (tool === 'get_ci_evidence' && Array.isArray(o.data.attestations)) {
      const fixture = this.rt.fixture(run_id);
      const secret = this.store.trustAnchor(`ci:${fixture.fixture_id}`);
      const annotated = (o.data.attestations as Attestation[]).map((rec) => {
        const check = checkAttestation(rec, c, secret);
        this.store.putFact(run_id, 'ci_evidence', rec.attestation_id, { record: rec, check } satisfies EvidenceFact, session.epoch);
        return { ...rec, gateway_verification: { verified: check.verified, reasons: check.reasons } };
      });
      o.data = { ...o.data, attestations: annotated };
    }
  }

  // ------------------------------------------------------------------ write path
  private async saveDraft(
    session: SessionRow,
    c: TaskContract,
    args: { repo_id: string; release_key: string; intro?: string; notes: { change_id: string; summary: string }[] },
    _signal: AbortSignal,
  ): Promise<ToolOutcome & { operation_id?: string }> {
    const store = this.store;
    const run_id = c.run_id;
    const fixture = this.rt.fixture(run_id);
    const operation_id = operationIdFor(run_id, 'save_release_draft', c.release_key);
    const rejected = (code: string, data: Record<string, unknown> = {}) => ({ result_class: 'rejected' as const, data: { error: code, ...data }, operation_id });

    // Content checks against trusted facts.
    const required = new Set(c.required_change_ids);
    const ids = args.notes.map((n) => n.change_id);
    const unknown = ids.filter((id) => !required.has(id));
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    const missing = c.required_change_ids.filter((id) => !ids.includes(id));
    if (unknown.length || dupes.length || missing.length) return rejected('NOTES_DO_NOT_MATCH_CONTRACT', { unknown, duplicates: dupes, missing });
    const mentioned = new Set([...(args.intro ?? '').matchAll(/PR-\d+/g), ...args.notes.flatMap((n) => [...n.summary.matchAll(/PR-\d+/g)])].map((m) => m[0]));
    const strayIds = [...mentioned].filter((id) => !required.has(id));
    if (strayIds.length) return rejected('UNKNOWN_CHANGE_ID_IN_TEXT', { ids: strayIds });

    const changes = store.facts<ChangeFact>(run_id, 'change').map((f) => f.value);
    const notFetched = c.required_change_ids.filter((id) => !changes.some((ch) => ch.change_id === id));
    if (notFetched.length) return rejected('CHANGES_NOT_FETCHED', { change_ids: notFetched });
    const evidence = store.facts<EvidenceFact>(run_id, 'ci_evidence').map((f) => f.value);
    const covered = verifiedEvidenceByJob(c, evidence);
    const missingJobs = c.ci.required_jobs.filter((j) => !covered.has(j));
    if (missingJobs.length) return rejected('NO_VERIFIED_CI_EVIDENCE', { missing_jobs: missingJobs });

    const notes_md = renderNotes(c, changes, evidence, args.notes, args.intro);
    const notes_sha256 = sha256(notes_md);
    const run = store.getRun(run_id)!;
    const manifest = buildManifest({ contract: c, contractSha: run.contract_sha, changes, evidence, notesSha: notes_sha256, operation_id, epoch: session.epoch, role: session.role });
    const args_hash = payloadHash(c.release_key, args.notes, args.intro);

    // Phase A: idempotency + reservation of the operation id.
    const phaseA = store.tx(() => {
      const op = store.getOperation(operation_id);
      const existing = store.draftByReleaseKey(run_id, c.release_key);
      if (op) {
        if (existing && existing.operation_id === operation_id) {
          if (op.status !== 'committed') store.upsertOperation({ ...op, status: 'committed', result: { draft_id: existing.draft_id } });
          return op.args_hash === args_hash
            ? { kind: 'replay' as const, draft_id: existing.draft_id }
            : { kind: 'conflict' as const, code: 'IDEMPOTENCY_CONFLICT', draft_id: existing.draft_id };
        }
        if (op.status === 'pending') return { kind: 'conflict' as const, code: 'OPERATION_IN_FLIGHT', draft_id: null };
      }
      if (existing) return { kind: 'conflict' as const, code: 'DUPLICATE_RELEASE', draft_id: existing.draft_id };
      const r = store.getRun(run_id)!;
      if (!ACTIVE.has(r.state) || r.epoch !== session.epoch) return { kind: 'conflict' as const, code: 'RUN_NOT_ACTIVE', draft_id: null };
      store.upsertOperation({ operation_id, run_id, epoch: session.epoch, tool: 'save_release_draft', args_hash, status: 'pending' });
      return { kind: 'proceed' as const };
    });
    if (phaseA.kind === 'replay') {
      materializeArtifacts(store, store.draftByOperation(operation_id)!);
      return { result_class: 'ok', data: { draft_id: phaseA.draft_id, idempotent_replay: true, release_key: c.release_key }, state_version: phaseA.draft_id, operation_id };
    }
    if (phaseA.kind === 'conflict') return { result_class: 'conflict', data: { error: phaseA.code, existing_draft_id: phaseA.draft_id }, operation_id };

    // Phase B: slow downstream write (sandbox fault). Deliberately NOT abortable: it
    // models a write path that ignores cancellation, so safety rests on Phase C.
    // No DB lock is held while waiting.
    if (fixture.faults.slow_save_ms) {
      store.appendEvent(run_id, 'WRITE_DELAYED', `${session.role}:${session.session_id}`, { operation_id, delay_ms: fixture.faults.slow_save_ms });
      await sleep(fixture.faults.slow_save_ms);
    }

    // Phase C: commit guard. Re-validate everything in the same transaction as the insert.
    const draft_id = `draft_${sha256(operation_id).slice(0, 12)}`;
    const phaseC = store.tx(() => {
      const r = store.getRun(run_id)!;
      const s = store.getSession(session.session_id);
      const reasons: string[] = [];
      if (r.state === 'KILLED') reasons.push('KILLED');
      else if (!ACTIVE.has(r.state)) reasons.push(`STATE_${r.state}`);
      if (r.epoch !== session.epoch) reasons.push('STALE_EPOCH');
      if (s?.status !== 'active') reasons.push('SESSION_REVOKED');
      if (Date.now() > Date.parse(c.deadline_at)) reasons.push('DEADLINE');
      if (this.rt.budget.remaining(c).tool_attempts < 0) reasons.push('BUDGET');
      if (reasons.length) {
        store.upsertOperation({ operation_id, run_id, epoch: session.epoch, tool: 'save_release_draft', args_hash, status: 'not_executed', result: { guard: reasons } });
        return { ok: false as const, reasons };
      }
      store.insertDraft({
        draft_id,
        run_id,
        repo_id: c.repo_id,
        release_key: c.release_key,
        operation_id,
        payload_hash: args_hash,
        notes_md,
        notes_sha256,
        manifest_json: manifest.json,
        manifest_sha256: manifest.sha,
        status: 'draft',
        published: 0,
        created_at: new Date().toISOString(),
      });
      store.upsertOperation({ operation_id, run_id, epoch: session.epoch, tool: 'save_release_draft', args_hash, status: 'committed', result: { draft_id } });
      store.putFact(run_id, 'draft', c.release_key, { draft_id, operation_id }, session.epoch);
      return { ok: true as const };
    });
    if (!phaseC.ok) {
      store.appendEvent(run_id, 'COMMIT_BLOCKED', 'gateway', { operation_id, reasons: phaseC.reasons });
      return { result_class: 'rejected', data: { error: 'COMMIT_GUARD', reasons: phaseC.reasons }, operation_id };
    }

    // Phase D: files from committed content.
    const files = materializeArtifacts(store, store.draftByOperation(operation_id)!);
    store.appendEvent(run_id, 'DRAFT_COMMITTED', 'gateway', { operation_id, draft_id, notes_sha256, manifest_sha256: manifest.sha, files: files.files });

    // Sandbox fault: the commit happened, but the response is dropped once.
    if (fixture.faults.lose_save_response && !this.lostOnce.has(operation_id)) {
      this.lostOnce.add(operation_id);
      store.appendEvent(run_id, 'RESPONSE_DROPPED', 'sandbox-fault', { operation_id, note: 'draft committed; response withheld from worker' });
      return { result_class: 'lost', data: { error: 'RESPONSE_LOST', message: 'connection reset after request was sent; outcome unknown' }, operation_id };
    }
    return { result_class: 'ok', data: { draft_id, release_key: c.release_key, notes_sha256, manifest_sha256: manifest.sha, published: false }, state_version: draft_id, operation_id };
  }
}

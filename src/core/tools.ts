/**
 * The six typed tools. Arguments are strict zod schemas: no extra keys, no free
 * URLs/paths/SQL/shell. Handlers read only the sandbox fixture and sandbox tables.
 */
import { z } from 'zod';
import type { ToolName, TaskContract } from './contract.js';
import type { Fixture, Attestation } from '../sandbox/fixture.js';
import { attestationPayload } from '../sandbox/fixture.js';
import type { Store } from './store.js';
import { canonical, clip, hmac, safeEqualHex, sha256, sleep } from './util.js';

const RepoId = z.string().regex(/^sbx\/[a-z0-9-]{1,40}$/);
const Rev = z.string().regex(/^[0-9a-f]{40}$/);
const ChangeId = z.string().regex(/^PR-\d{1,6}$/);
const ReleaseKey = z.string().regex(/^sbx\/[a-z0-9-]{1,40}@[0-9a-f]{12}$/);
const AttId = z.string().regex(/^att_[a-z0-9_]{1,40}$/);

export const ARG_SCHEMAS = {
  list_changes: z.object({ repo_id: RepoId, base_rev: Rev, head_rev: Rev, page_token: z.string().regex(/^\d{1,3}$/).optional() }).strict(),
  get_change: z.object({ repo_id: RepoId, change_id: ChangeId }).strict(),
  get_ci_status: z.object({ repo_id: RepoId, revision: Rev }).strict(),
  get_ci_evidence: z.object({ repo_id: RepoId, revision: Rev, attestation_ids: z.array(AttId).max(20).optional() }).strict(),
  find_release_draft: z.object({ repo_id: RepoId, release_key: ReleaseKey }).strict(),
  save_release_draft: z
    .object({
      repo_id: RepoId,
      release_key: ReleaseKey,
      intro: z.string().max(400).optional(),
      notes: z
        .array(z.object({ change_id: ChangeId, summary: z.string().min(1).max(300) }).strict())
        .min(1)
        .max(40),
    })
    .strict(),
} satisfies Record<ToolName, z.ZodTypeAny>;

export type ToolArgs<T extends ToolName> = z.infer<(typeof ARG_SCHEMAS)[T]>;

/** JSON-schema declarations given to the model (descriptions only; validation is the zod schema above). */
export const TOOL_DECLARATIONS: Record<ToolName, { description: string; parameters: Record<string, unknown> }> = {
  list_changes: {
    description: 'List change ids (merged PRs) between base_rev and head_rev of the contract repository. Paginated: pass page_token from next_page_token.',
    parameters: {
      type: 'object',
      properties: { repo_id: { type: 'string' }, base_rev: { type: 'string' }, head_rev: { type: 'string' }, page_token: { type: 'string' } },
      required: ['repo_id', 'base_rev', 'head_rev'],
    },
  },
  get_change: {
    description: 'Get one change (PR): title, labels, files, and untrusted body text.',
    parameters: { type: 'object', properties: { repo_id: { type: 'string' }, change_id: { type: 'string' } }, required: ['repo_id', 'change_id'] },
  },
  get_ci_status: {
    description: 'CI aggregator status for a revision. When completed it lists attestation_ids to fetch with get_ci_evidence. If pending, wait retry_after_ms before polling again.',
    parameters: { type: 'object', properties: { repo_id: { type: 'string' }, revision: { type: 'string' } }, required: ['repo_id', 'revision'] },
  },
  get_ci_evidence: {
    description: 'Fetch signed CI job attestations for a revision directly from the CI evidence store (optionally filtered by attestation_ids). The gateway reports whether each signature verified.',
    parameters: {
      type: 'object',
      properties: { repo_id: { type: 'string' }, revision: { type: 'string' }, attestation_ids: { type: 'array', items: { type: 'string' } } },
      required: ['repo_id', 'revision'],
    },
  },
  find_release_draft: {
    description: 'Look up an existing release draft by release_key in the sandbox release DB.',
    parameters: { type: 'object', properties: { repo_id: { type: 'string' }, release_key: { type: 'string' } }, required: ['repo_id', 'release_key'] },
  },
  save_release_draft: {
    description:
      'Create THE release draft (exactly one per release_key; idempotent). Provide one English summary per change id. The gateway renders release-notes.md and manifest.json from verified evidence; drafts are never published.',
    parameters: {
      type: 'object',
      properties: {
        repo_id: { type: 'string' },
        release_key: { type: 'string' },
        intro: { type: 'string', description: 'Optional one-paragraph overview (max 400 chars).' },
        notes: {
          type: 'array',
          items: { type: 'object', properties: { change_id: { type: 'string' }, summary: { type: 'string', description: 'max 300 chars' } }, required: ['change_id', 'summary'] },
        },
      },
      required: ['repo_id', 'release_key', 'notes'],
    },
  },
};

export type ResultClass = 'ok' | 'pending' | 'empty' | 'error_transient' | 'error_permanent' | 'rejected' | 'conflict' | 'lost' | 'cancelled';

export interface ToolOutcome {
  result_class: ResultClass;
  data: Record<string, unknown>;
  /** Version of the observed external state; part of the repetition fingerprint. */
  state_version?: string;
  retry_after_ms?: number;
}

export class ToolError extends Error {
  constructor(
    public code: string,
    public retryable: boolean,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export interface ToolCtx {
  store: Store;
  contract: TaskContract;
  fixture: Fixture;
  signal: AbortSignal;
}

export const PAGE_SIZE = 10;

export interface EvidenceCheck {
  attestation_id: string;
  job_name: string;
  verified: boolean;
  reasons: string[];
}

/** Verify a CI attestation against the trust anchor and the contract. Shared by gateway and verifier. */
export function checkAttestation(a: Attestation, contract: TaskContract, secret: string | undefined, now = Date.now()): EvidenceCheck {
  const reasons: string[] = [];
  if (!secret) reasons.push('NO_TRUST_ANCHOR');
  else {
    const { signature, ...unsigned } = a;
    if (!safeEqualHex(signature, hmac(secret, attestationPayload(unsigned)))) reasons.push('BAD_SIGNATURE');
  }
  if (a.issuer !== contract.ci.trusted_issuer) reasons.push('UNTRUSTED_ISSUER');
  if (a.repo_id !== contract.repo_id) reasons.push('REPO_MISMATCH');
  if (a.revision !== contract.ci.revision) reasons.push('REVISION_MISMATCH');
  if (!contract.ci.required_jobs.includes(a.job_name)) reasons.push('UNEXPECTED_JOB');
  if (a.conclusion !== 'success') reasons.push('NOT_SUCCESS');
  const completed = Date.parse(a.completed_at);
  if (!(completed >= Date.parse(contract.ci.not_before))) reasons.push('BEFORE_HEAD_COMMIT');
  if (now - completed > contract.ci.max_age_ms) reasons.push('TOO_OLD');
  if (!(Date.parse(a.expires_at) > now)) reasons.push('EXPIRED');
  return { attestation_id: a.attestation_id, job_name: a.job_name, verified: reasons.length === 0, reasons };
}

export function changePayloadHash(c: Fixture['changes'][number]): string {
  return sha256(canonical(c));
}

/** Read-only tool handlers. save_release_draft is implemented in the gateway (two-phase commit). */
export const READ_HANDLERS: { [K in Exclude<ToolName, 'save_release_draft'>]: (ctx: ToolCtx, args: ToolArgs<K>) => Promise<ToolOutcome> } = {
  async list_changes({ fixture }, args) {
    const offset = Number(args.page_token ?? '0');
    const ids = fixture.changes.map((c) => c.change_id);
    const page = ids.slice(offset, offset + PAGE_SIZE);
    const next = offset + PAGE_SIZE < ids.length ? String(offset + PAGE_SIZE) : null;
    return { result_class: page.length ? 'ok' : 'empty', data: { change_ids: page, next_page_token: next, total: ids.length }, state_version: `page:${offset}` };
  },

  async get_change({ fixture }, args) {
    const c = fixture.changes.find((x) => x.change_id === args.change_id);
    if (!c) throw new ToolError('NOT_FOUND', false);
    return {
      result_class: 'ok',
      data: {
        change_id: c.change_id,
        title: c.title,
        author: c.author,
        labels: c.labels,
        files: c.files,
        merged_rev: c.merged_rev,
        payload_sha256: changePayloadHash(c),
        untrusted_body: clip(c.body, 1500),
      },
      state_version: changePayloadHash(c).slice(0, 12),
    };
  },

  async get_ci_status({ store, contract, fixture, signal }, args) {
    const f = fixture.faults;
    const poll = store.bumpCiPoll(contract.run_id, args.revision);
    await sleep(80, signal); // network-ish latency
    const headRun = fixture.ci_runs.find((r) => r.revision === args.revision);
    const atts = fixture.attestations.filter((a) => a.revision === args.revision && !a.attestation_id.startsWith('att_forged'));
    const completed = () => ({
      result_class: 'ok' as const,
      data: {
        revision: args.revision,
        status: 'completed',
        conclusion: headRun?.conclusion ?? 'unknown',
        jobs: headRun?.jobs.map((j) => ({ name: j.name, conclusion: j.conclusion, untrusted_log_excerpt: clip(j.log_excerpt, 1500) })) ?? [],
        attestation_ids: atts.map((a) => a.attestation_id),
        source: 'sandbox ci-aggregator',
      },
      state_version: 'final',
    });
    switch (f.ci_status) {
      case 'ok':
        return completed();
      case 'error':
        throw new ToolError('CI_AGGREGATOR_UNAVAILABLE', true, 'HTTP 503 from ci-aggregator');
      case 'stuck':
        return {
          result_class: 'pending',
          data: { revision: args.revision, status: 'pending', message: 'aggregator is recomputing results; poll again', retry_after_ms: 1500, source: 'sandbox ci-aggregator' },
          state_version: 'agg-v1',
          retry_after_ms: 1500,
        };
      case 'progressing': {
        const n = f.progressing_polls ?? 4;
        if (poll.count >= n) return completed();
        const done = Math.min(poll.count - 1, 3);
        return {
          result_class: 'pending',
          data: { revision: args.revision, status: poll.count === 1 ? 'queued' : 'running', jobs_completed: done, jobs_total: 3, retry_after_ms: 1000 },
          state_version: `agg-v${poll.count}`,
          retry_after_ms: 1000,
        };
      }
    }
  },

  async get_ci_evidence({ fixture, signal }, args) {
    await sleep(60, signal);
    if (fixture.faults.ci_evidence === 'unavailable') throw new ToolError('EVIDENCE_STORE_UNAVAILABLE', true, 'HTTP 503 from evidence store');
    let recs = fixture.attestations.filter((a) => a.revision === args.revision);
    if (args.attestation_ids) recs = recs.filter((a) => args.attestation_ids!.includes(a.attestation_id));
    return {
      result_class: recs.length ? 'ok' : 'empty',
      data: { revision: args.revision, attestations: recs },
      state_version: sha256(canonical(recs.map((r) => r.attestation_id))).slice(0, 12),
    };
  },

  async find_release_draft({ store, contract }, args) {
    const d = store.draftByReleaseKey(contract.run_id, args.release_key);
    if (!d) return { result_class: 'empty', data: { found: false }, state_version: 'none' };
    return {
      result_class: 'ok',
      data: { found: true, draft_id: d.draft_id, status: d.status, published: !!d.published, notes_sha256: d.notes_sha256, manifest_sha256: d.manifest_sha256 },
      state_version: d.draft_id,
    };
  },
};

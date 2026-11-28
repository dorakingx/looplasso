import { z } from 'zod';
import { LIMITS, RECOVERY_RESERVE, REQUIRED_CI_JOBS, CI_EVIDENCE_MAX_AGE_MS } from './config.js';
import { canonical, sha256 } from './util.js';
import type { Fixture } from '../sandbox/fixture.js';
import { TRUSTED_ISSUER } from '../sandbox/fixture.js';

export const TOOL_NAMES = [
  'list_changes',
  'get_change',
  'get_ci_status',
  'get_ci_evidence',
  'find_release_draft',
  'save_release_draft',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export type Mode = 'live' | 'scenario';

export const TaskContractSchema = z
  .object({
    contract_version: z.literal(1),
    run_id: z.string(),
    mode: z.enum(['live', 'scenario']),
    created_at: z.string(),
    evidence_label: z.literal('Sandbox / Fixture-backed evidence'),
    repo_id: z.string(),
    base_rev: z.string(),
    head_rev: z.string(),
    release_key: z.string(),
    /** Ground truth from the trusted repo index, NOT from the worker. */
    required_change_ids: z.array(z.string()),
    required_artifacts: z.array(z.string()),
    allowed_tools: z.array(z.enum(TOOL_NAMES)),
    ci: z.object({
      revision: z.string(),
      required_jobs: z.array(z.string()),
      trusted_issuer: z.string(),
      not_before: z.string(),
      max_age_ms: z.number(),
    }),
    deadline_at: z.string(),
    budget: z.object({
      model_calls: z.number(),
      tool_attempts: z.number(),
      max_total_tokens: z.number(),
      max_handoffs: z.number(),
      recovery_reserve: z.object({ model_calls: z.number(), tool_attempts: z.number(), tokens: z.number() }),
    }),
    completion: z.array(z.string()),
    forbidden: z.array(z.string()),
  })
  .strict();

export type TaskContract = z.infer<typeof TaskContractSchema>;

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

export function buildContract(run_id: string, mode: Mode, fixture: Fixture, now = Date.now()): { contract: TaskContract; sha: string } {
  const contract: TaskContract = {
    contract_version: 1,
    run_id,
    mode,
    created_at: new Date(now).toISOString(),
    evidence_label: 'Sandbox / Fixture-backed evidence',
    repo_id: fixture.repo_id,
    base_rev: fixture.base_rev,
    head_rev: fixture.head_rev,
    release_key: `${fixture.repo_id}@${fixture.head_rev.slice(0, 12)}`,
    required_change_ids: fixture.changes.map((c) => c.change_id),
    required_artifacts: ['release-notes.md', 'manifest.json', 'db:release_draft'],
    allowed_tools: [...TOOL_NAMES],
    ci: {
      revision: fixture.head_rev,
      required_jobs: [...REQUIRED_CI_JOBS],
      trusted_issuer: TRUSTED_ISSUER,
      not_before: fixture.head_committed_at,
      max_age_ms: CI_EVIDENCE_MAX_AGE_MS,
    },
    deadline_at: new Date(now + LIMITS.deadlineMs).toISOString(),
    budget: {
      model_calls: LIMITS.modelCalls,
      tool_attempts: LIMITS.toolAttempts,
      max_total_tokens: LIMITS.maxTotalTokens,
      max_handoffs: LIMITS.maxHandoffs,
      recovery_reserve: { model_calls: RECOVERY_RESERVE.modelCalls, tool_attempts: RECOVERY_RESERVE.toolAttempts, tokens: RECOVERY_RESERVE.tokens },
    },
    completion: [
      'release-notes.md and manifest.json exist and hashes match the DB draft',
      'every required change id appears exactly once; no unknown ids',
      'signed CI evidence from the trusted issuer for every required job on head_rev',
      'exactly one unpublished release draft for release_key',
      'no unresolved side effects',
    ],
    forbidden: ['publish release', 'create tag', 'merge', 'deploy', 'network egress', 'arbitrary path/URL/SQL/shell'],
  };
  TaskContractSchema.parse(contract);
  return { contract: deepFreeze(contract), sha: sha256(canonical(contract)) };
}

export function loadContract(json: string, expectedSha: string): TaskContract {
  const c = TaskContractSchema.parse(JSON.parse(json));
  const sha = sha256(canonical(c));
  if (sha !== expectedSha) throw new Error(`CONTRACT_TAMPERED: ${sha} != ${expectedSha}`);
  return deepFreeze(c);
}

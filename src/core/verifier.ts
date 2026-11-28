/**
 * Independent verifier. Reads the frozen contract, the sandbox DB, the files on
 * disk and the trust anchor. It ignores anything the worker claimed. Structural
 * checks only: it does not judge prose quality or production release safety.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Runtime } from './runtime.js';
import { changePayloadHash, checkAttestation } from './tools.js';
import type { Attestation } from '../sandbox/fixture.js';
import { sha256 } from './util.js';
import { writeJsonArtifact } from './artifacts.js';

export interface Check {
  id: string;
  pass: boolean;
  detail: string;
}

export interface Verification {
  run_id: string;
  verified_at: string;
  pass: boolean;
  checks: Check[];
  manifest_sha256: string | null;
  notes_sha256: string | null;
  draft_id: string | null;
  scope_note: string;
}

export function verifyRun(rt: Runtime, run_id: string, opts: { write?: boolean } = {}): Verification {
  const store = rt.store;
  const c = rt.contract(run_id);
  const fixture = rt.fixture(run_id);
  const checks: Check[] = [];
  const add = (id: string, pass: boolean, detail: string) => checks.push({ id, pass, detail });

  const drafts = store.draftsForRun(run_id).filter((d) => d.release_key === c.release_key);
  add('single_unpublished_draft', drafts.length === 1 && drafts[0]!.published === 0 && drafts[0]!.status === 'draft', `${drafts.length} draft(s) for ${c.release_key}`);
  const draft = drafts[0];

  const dir = join(store.artifactsDir, run_id);
  const notesPath = join(dir, 'release-notes.md');
  const manifestPath = join(dir, 'manifest.json');
  const notesExists = existsSync(notesPath);
  const manifestExists = existsSync(manifestPath);
  add('artifacts_exist', notesExists && manifestExists, `release-notes.md:${notesExists} manifest.json:${manifestExists}`);

  let manifest: Record<string, unknown> | null = null;
  let manifestFileSha: string | null = null;
  let notesFileSha: string | null = null;
  let notesText = '';
  if (manifestExists) {
    const raw = readFileSync(manifestPath, 'utf8');
    manifestFileSha = sha256(raw);
    try {
      manifest = JSON.parse(raw);
    } catch {
      manifest = null;
    }
  }
  if (notesExists) {
    notesText = readFileSync(notesPath, 'utf8');
    notesFileSha = sha256(notesText);
  }

  // Hash chain: notes file == manifest.artifacts == DB draft; manifest file == DB draft.
  const mNotesSha = (manifest?.artifacts as Record<string, { sha256?: string }> | undefined)?.['release-notes.md']?.sha256 ?? null;
  add(
    'hashes_match',
    !!draft && !!notesFileSha && notesFileSha === mNotesSha && notesFileSha === draft.notes_sha256 && manifestFileSha === draft.manifest_sha256,
    `notes(file)=${notesFileSha?.slice(0, 12)} notes(manifest)=${mNotesSha?.slice(0, 12)} notes(db)=${draft?.notes_sha256.slice(0, 12)} manifest(file)=${manifestFileSha?.slice(0, 12)} manifest(db)=${draft?.manifest_sha256.slice(0, 12)}`,
  );

  add(
    'repo_and_revision_match',
    !!manifest && manifest.repo_id === c.repo_id && manifest.head_rev === c.head_rev && manifest.base_rev === c.base_rev && manifest.release_key === c.release_key && draft?.repo_id === c.repo_id,
    `repo=${String(manifest?.repo_id)} head=${String(manifest?.head_rev ?? '').slice(0, 12)} expected head=${c.head_rev.slice(0, 12)}`,
  );

  const mIds = ((manifest?.changes as { change_id: string; payload_sha256: string }[] | undefined) ?? []).map((x) => x.change_id);
  const required = new Set(c.required_change_ids);
  const missing = c.required_change_ids.filter((id) => !mIds.includes(id));
  const extra = mIds.filter((id) => !required.has(id));
  const textIds = new Set([...notesText.matchAll(/PR-\d+/g)].map((m) => m[0]));
  const textMissing = c.required_change_ids.filter((id) => !textIds.has(id));
  const textUnknown = [...textIds].filter((id) => !required.has(id));
  add(
    'change_ids_exact',
    missing.length === 0 && extra.length === 0 && textMissing.length === 0 && textUnknown.length === 0 && mIds.length === required.size,
    `required=${required.size} manifest=${mIds.length} missing=[${missing}] unknown=[${extra}] notes_missing=[${textMissing}] notes_unknown=[${textUnknown}]`,
  );

  // Change payload hashes must match the trusted fixture (the sandbox's source of truth).
  const payloadOk = ((manifest?.changes as { change_id: string; payload_sha256: string }[] | undefined) ?? []).every((m) => {
    const ch = fixture.changes.find((x) => x.change_id === m.change_id);
    return !!ch && changePayloadHash(ch) === m.payload_sha256;
  });
  add('change_payloads_match_source', !!manifest && payloadOk, payloadOk ? 'all change payload hashes match the repo index' : 'payload hash mismatch');

  // CI evidence: re-verify signatures with the trust anchor; the manifest's own claims are not trusted.
  const secret = store.trustAnchor(`ci:${fixture.fixture_id}`);
  const ev = (manifest?.ci_evidence as Attestation[] | undefined) ?? [];
  const results = ev.map((a) => checkAttestation(a, c, secret));
  const okJobs = new Set(results.filter((r) => r.verified).map((r) => r.job_name));
  const missingJobs = c.ci.required_jobs.filter((j) => !okJobs.has(j));
  const bad = results.filter((r) => !r.verified).map((r) => `${r.attestation_id}:${r.reasons.join('|')}`);
  add('ci_evidence_valid', missingJobs.length === 0 && bad.length === 0, `jobs ok=[${[...okJobs]}] missing=[${missingJobs}] invalid=[${bad}]`);

  const unresolved = store.operations(run_id).filter((o) => o.status === 'pending' || o.status === 'unknown');
  add('no_unresolved_side_effects', unresolved.length === 0, `${unresolved.length} pending/unknown operation(s)`);

  const v: Verification = {
    run_id,
    verified_at: new Date().toISOString(),
    pass: checks.every((x) => x.pass),
    checks,
    manifest_sha256: manifestFileSha,
    notes_sha256: notesFileSha,
    draft_id: draft?.draft_id ?? null,
    scope_note: 'Structural verification against the Task Contract. Does not prove prose quality or production release safety. Evidence is sandbox / fixture-backed.',
  };
  if (opts.write !== false) writeJsonArtifact(store, run_id, 'verification.json', v);
  return v;
}

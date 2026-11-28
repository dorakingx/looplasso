# AGENT.md — how LoopLasso works

**Track:** Developer Workflow (Agentware 2026)
**Task:** prepare an English release-notes draft from Git, PR and CI information for a fixed revision range, and store exactly one unpublished draft. All Git/PR/CI inputs are **Sandbox / Fixture-backed evidence**, generated from a seed (`src/sandbox/fixture.ts`).

LoopLasso is a supervisor around a tool-using worker. The worker proposes typed operations. Code decides whether they run, whether the worker keeps its authority, and whether the job is done.

## Components (one process, separate modules)

| Module | File | Responsibility |
|---|---|---|
| Task Contract | `src/core/contract.ts` | Frozen at start (deep-frozen, sha256 stored, re-verified on load). Repo, base/head, release key, required change ids (from the trusted repo index), required CI jobs, allowed tools, deadline, budget, completion criteria. |
| Worker | `src/core/supervisor.ts` (`loop`) | Sends the model the contract plus observations, and forwards proposed function calls to the Gateway. Holds only a session token. |
| Model Broker | `src/core/broker.ts` | Every model call. Holds the API key, reserves budget (incl. max output tokens) first, rate-limits to the provider quota, applies timeout + AbortSignal, settles real usage, discards late responses. |
| Gateway | `src/core/gateway.ts` | Every tool call. Checks session, epoch, run state, deadline, budget, tool permission, strict argument schema and contract targets, then executes. Writes use a two-phase commit with a commit-time guard. |
| Watchdog | `src/core/watchdog.ts` | Deterministic repetition / no-progress / violation detection. No model involved. |
| Recovery | `src/core/supervisor.ts` (`reconcileAndHandoff`) | Reconciles side effects from trusted records, builds the handoff packet, starts a worker with narrower tools. |
| Verifier | `src/core/verifier.ts` | Checks the DB, the files and the trust anchor against the contract. Ignores worker claims. |
| Store / UI | `src/core/store.ts`, `src/server`, `src/web` | SQLite (runs, sessions, budget, events, operations, facts, sandbox drafts) plus the local web UI over SSE. |

## Models

| Mode | Decides the next tool call | Notes |
|---|---|---|
| **Live** | Google Gemini `gemini-3.5-flash-lite` (default, `LL_GEMINI_MODEL` overrides), generateContent + function calling, `mode: ANY` | Worker and recovery both use the live model. SDK retries are disabled (`attempts: 1`); the broker owns and counts retries. Client-side limit of 14 RPM (free tier is 15 RPM). |
| **Scenario** | A scripted policy (`src/core/providers/scripted.ts`) | **Simulated model decisions.** The gateway, budget, DB, kill and verifier are real. Used to reproduce failure modes deterministically. |
| **Replay** | nothing | Read-only view of a saved `traces/*.jsonl`. Nothing re-executes. |

The narration for the demo video uses Gemini TTS (`gemini-3.8-flash-tts`). The agent does not use TTS.

## Tools (all typed; no URL/path/SQL/shell arguments exist)

| Tool | Arguments (strict zod schema) | Target rule enforced by the gateway | Side effect |
|---|---|---|---|
| `list_changes` | `repo_id, base_rev, head_rev, page_token?` | repo and range must equal the contract | none |
| `get_change` | `repo_id, change_id` | change id must be in the contract range | none |
| `get_ci_status` | `repo_id, revision` | revision must be the contract head | none (pollable; min interval enforced) |
| `get_ci_evidence` | `repo_id, revision, attestation_ids?` | revision must be the contract head | none; the gateway verifies each signature against the trust anchor |
| `find_release_draft` | `repo_id, release_key` | key must equal the contract | none |
| `save_release_draft` | `repo_id, release_key, intro?, notes[{change_id, summary}]` | key must equal the contract; notes must cover the required ids exactly | inserts exactly one sandbox draft (idempotent) |
| `finish` (control) | `status: done or blocked, note` | not a tool; starts verification or a handoff | none |

The worker writes only per-change summaries. The gateway renders `release-notes.md` and builds `manifest.json` (sources, revisions, verified CI attestations, change payload hashes, notes hash) from facts it observed itself. Not provided: publish, tag, merge, deploy, network egress.

## Permissions by role

| Role | Tools |
|---|---|
| Worker (epoch 1) | all six |
| Recovery (epoch 2) | strict subset: `get_ci_evidence`, `find_release_draft`, `save_release_draft`, plus `list_changes`/`get_change` only if change evidence is missing. **Never `get_ci_status`** (the aggregator path that was looping). |

## State machine

```
RUNNING ──(watchdog / pool budget / false completion / blocked / model error)──▶ QUIESCING
QUIESCING ──▶ RECONCILING ──▶ RECOVERING ──(finish: done)──▶ VERIFYING ──pass──▶ COMPLETED
RUNNING ──(finish: done)──▶ VERIFYING ──fail──▶ QUIESCING (if a handoff is left) or HALTED
any non-terminal ──(deadline / total budget / unresolved side effect / handoff limit)──▶ HALTED
any non-terminal ──(STOP ALL)──▶ KILLED          terminal states: COMPLETED, HALTED, KILLED
```

Transitions are whitelisted in `src/core/store.ts` (`TRANSITIONS`). Terminal states have no outgoing transitions. After a restart, every non-terminal run is reconciled and marked `HALTED (SUPERVISOR_RESTART)`. Nothing resumes automatically.

## Intervention and handoff

1. **Revoke** (synchronous): `run.epoch++`, state → QUIESCING, all sessions revoked, every AbortController of older epochs aborted (model calls, tool calls, timers).
2. **Quiesce**: wait up to 3 s for an in-flight tool call to settle. No lock is held while waiting.
3. **Reconcile**: each `pending` operation is resolved by reading the sandbox DB by `operation_id`: `committed`, `not_executed`, or `unknown`. If any `unknown` remains, the run is halted.
4. **Handoff packet** (`artifacts/<run>/handoff.json`): contract sha, revoke reason, completed operations, verified CI jobs, known changes (titles marked untrusted), missing change ids, missing CI jobs, draft status, recent rejected operations, remaining budget. It contains no raw conversation history.
5. **Recovery** runs with narrower tools and the remaining shared budget. At most one handoff per run.
6. **Verify**: COMPLETED only if every verifier check passes.

## Budget (shared, persisted, never reset)

| Limit | Value | Recovery reserve |
|---|---|---|
| Model calls (worker + supervisor + recovery) | 16 | 5 |
| Tool attempts (accepted + rejected) | 40 | 10 |
| Tokens (reserved upper bound incl. max output) | 120,000 | 40,000 |
| Deadline | 120 s | — |
| Handoffs | 1 | — |
| Tool concurrency | 1 | — |

The model-call limit started at 12. Measurement showed healthy runs at 6–7 calls and slow-but-progressing CI at 9, which left no headroom in the worker pool (12 − reserve). It was raised to 16. See `docs/NEAR_MISS.md`.

## Watchdog rules (`src/core/config.ts` → `WATCHDOG`)

- **Fingerprint** = (logical op, normalised args, target, result class, observed state version, rejection code).
- **Progress** = gateway-recorded facts: change pages, changes fetched, CI status completed, verified CI jobs, drafts. Worker self-reports never count.
- **NO_PROGRESS_REPEAT**: the same fingerprint 3× with no progress in between.
- **NO_PROGRESS_WINDOW**: 8 attempts in a row with no progress and no observed state change.
- **POLICY_VIOLATION**: 2 violations (unknown tool, unexpected arguments, out-of-contract target).
- **Polling**: allowed at `max(1 s, retry_after_ms)`; earlier polls are rejected with `POLL_TOO_SOON`. A poll whose state version changes is not a repeat, so slow but progressing CI is never stopped (test C).

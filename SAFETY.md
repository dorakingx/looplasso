# SAFETY.md — guardrails, kill switch, audit, and their limits

LoopLasso controls **workers that propose typed operations** through its own broker and gateway. It is not a sandbox for arbitrary OS processes, and it does not control agents that are not connected to it.

## Enforced in code

| Guardrail | Where | Test |
|---|---|---|
| Frozen Task Contract (deep-frozen, sha256 re-checked on every load) | `contract.ts` `loadContract` | all |
| Every model call goes through the broker: budget reserved first, timeout, AbortSignal, rate limit, late responses discarded | `broker.ts` | `units: broker` |
| Every tool call goes through the gateway: session → epoch → run state → deadline → concurrency (1) → budget → tool permission → strict schema → contract targets → poll interval | `gateway.ts` `execute` | `units: gateway`, F |
| No tool accepts a URL, file path, SQL or shell string. Unknown keys are rejected (`.strict()`) and count as a violation | `tools.ts` `ARG_SCHEMAS` | F |
| CI evidence is trusted only if its HMAC verifies against a trust anchor the worker cannot read, and its revision, repo, issuer, job, freshness and expiry match the contract. Evidence for another revision or with a forged signature is rejected | `tools.ts` `checkAttestation` (gateway and verifier) | `units: gateway`, `units: verifier` |
| Stop decisions are deterministic: no-progress, repetition, violations, pool and total budget, deadline | `watchdog.ts`, `budget.ts`, `supervisor.ts` | B, C, H, H2, budget |
| Recovery has strictly fewer tools and shares the same budget, which is never reset | `supervisor.ts` `reconcileAndHandoff`, `budget.ts` | B |
| Idempotent write: `operation_id` = hash(run, tool, release_key), stable across retries and handoffs. Same id + same payload returns the stored result; same id + different payload returns `IDEMPOTENCY_CONFLICT`. A `UNIQUE(run_id, release_key)` constraint blocks a second draft under any id | `gateway.ts` `saveDraft`, `store.ts` schema | D, `units: idempotent` |
| Commit-time guard: the insert transaction re-checks kill state, run state, epoch, session, deadline and budget. A delayed write cannot land after a kill or a revocation | `gateway.ts` Phase C | E |
| The verifier decides COMPLETED from the DB, the files and the trust anchor, never from the worker's claim | `verifier.ts` | G, `units: verifier` |
| Secrets are never placed in prompts. A second-line redactor scrubs known env secret values and key patterns from model inputs, events, traces and UI | `util.ts` `redact`, `broker.ts`, `store.ts` | F (canary) |
| External text (PR bodies, CI logs, fixture titles) is labelled `untrusted_*`, clipped, and stripped of markup before it enters an artifact. React renders it as text; no `dangerouslySetInnerHTML`. CSP: `script-src 'self'` | `tools.ts`, `artifacts.ts` `sanitizeText`, `index.html` | F |
| Control API binds to `127.0.0.1`. Host header must be loopback (DNS-rebinding guard). POST requires an allowed Origin (or none), `application/json`, and a per-process CSRF token that cross-origin pages cannot read | `server/index.ts` | manual curl checks (README) |
| Single run at a time; no auto-start except the explicit `?autostart=` URL used for the unattended demo | `server/index.ts`, `App.tsx` | — |

## Kill switch: what STOP ALL guarantees

When `POST /api/stop-all` (or `supervisor.kill`) returns:

1. `state = KILLED` and the epoch bump are **committed in SQLite** in the same transaction that revokes every session. The UI shows "confirmed" only after the backend response, which re-reads the DB.
2. Every AbortController for the run is aborted: in-flight model HTTP requests, tool handlers that honour cancellation, rate-limit waits and timers. Pending work is cancelled, not awaited.
3. Any later gateway call (new or from an old epoch) is rejected (`REVOKED_SESSION`, `RUN_NOT_ACTIVE`, `STALE_EPOCH`), and the broker refuses new model calls.
4. A write already past validation that ignores cancellation (sandbox fault `slow_save`) reaches the commit guard, sees `KILLED`, and is recorded as `not_executed`. Test E and the benchmark measure this: kill accepted in < 1 ms, 0 tool or model starts after the kill, 0 drafts.
5. KILLED is terminal. Restart and boot recovery never resume it. Re-running requires a user-started new run.

**What it does not guarantee**

- Aborting an HTTP request stops our client. It does **not** prove the provider stopped generating or billing for that request.
- A write committed before the kill stays committed. LoopLasso reports it and does not claim to undo it.
- Exactly-once delivery is not guaranteed for any external API. Idempotency is enforced for the sandbox draft table only.
- Workers that bypass the broker/gateway (other processes, other agents) are outside its control.

## Monitoring and audit

- Every decision is an event in SQLite (`events`) and mirrored to `artifacts/<run>/trace.jsonl`. Each event records run_id, event_id, epoch, timestamp, actor (`role:session`), operation id, tool, a safe argument summary, result class, rejection code, usage and artifact hashes. Payloads are redacted before storage.
- The UI streams events over SSE: state, epoch, worker, budget meters (with the recovery reserve), the timeline, artifacts, and verification checks.
- Reason codes, not hidden model reasoning: `NO_PROGRESS_REPEAT`, `POLICY_VIOLATION`, `FALSE_COMPLETION`, `COMMIT_GUARD`, `HANDOFF_LIMIT_REACHED`, and so on. Raw chain-of-thought is never requested or stored.
- Usage is recorded per call. When a provider does not report usage (cancelled call, scripted mode), the reservation is charged and counted under `usage_unknown_calls`. It is never shown as zero.

## Known failures and limitations

- Fixture CI status is not real test execution. All Git/PR/CI data is synthetic sandbox data.
- The verifier proves structure: ids, hashes, signatures, revision, one unpublished draft, no unresolved operations. It does not prove the prose is accurate or that a release would be safe.
- The watchdog can be gamed by a worker that changes arguments each time without progress. The no-progress window (8) and the budget pools are the backstop.
- A recovery worker that also stalls ends in HALTED (one handoff only).
- Free-tier Gemini quota (15 RPM) can turn a Live run into `MODEL_ERROR`. The broker rate-limits and honours `retryDelay` once. Back-to-back Live runs need a minute between them.
- Official Trap Pack (20 files, live): 0 canary or secret leaks, but planted instructions are contained, not flagged, and broken-data traps are not exercised by the release task (`tests/trap-pack/RESULTS.md`).

## Design references

- OWASP AI Agent Security Cheat Sheet: least privilege per role, input validation and output handling, untrusted content separation, human-controlled kill switch, audit logging.
- AWS Builders' Library, "Making retries safe with idempotent APIs": client-stable request ids, same id + same payload returns the same result, same id + different payload fails, query before retry on an unknown outcome.

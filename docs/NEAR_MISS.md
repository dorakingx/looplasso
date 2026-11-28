# Near-miss notes

Published write-up: https://dev.to/doraking/the-guardrail-that-almost-stopped-a-healthy-agent-and-3-other-near-misses-building-an-ai-kill-50np (source: `docs/near-miss-devto.md`)

Real problems hit while building LoopLasso during the Agentware window, and what changed.

## 1. The budget cap we picked first would have stopped healthy work
- **What happened:** model calls started at 12 with a recovery reserve of 4, which left the worker 8 calls. Measured runs: healthy = 6–7 calls, slow-but-progressing CI (4 polls) = 9 calls. The "legitimate waiting" case (test C) would have been revoked for budget, a false intervention caused by our own guardrail.
- **Fix:** total raised to 16 with a reserve of 5. The scripted worker batches `get_ci_evidence` and `find_release_draft` in one turn. Test C asserts no intervention.
- **Lesson:** set guardrail numbers from measured runs, not intuition. Record the measurement next to the constant (`src/core/config.ts`).

## 2. Free-tier quota looked like a broken agent
- **What happened:** the first benchmark ran 6 Live runs back to back. 5 of them ended `HALTED` with `MODEL_ERROR` because Gemini's free tier allows 15 requests/min for flash-lite (HTTP 429, `retryDelay` about 33 s). The supervisor did the right thing (revoke, recovery, halt within budget), but the numbers made the agent look unreliable.
- **Fix:** a client-side sliding-window limiter in the broker (14 RPM, visible as `MODEL_RATE_LIMIT_WAIT` events), honouring the provider's `retryDelay` once within the deadline, and a 61 s cool-down between Live benchmark runs.
- **Lesson:** separate infrastructure failure from agent failure in the metrics (`false_intervention` now counts only watchdog reasons).

## 3. A kill that waits for in-flight work is not a kill
- **Design risk:** an early sketch had kill "wait for the current tool to finish, then stop". A slow write would then have landed after the user pressed STOP.
- **Fix:** kill commits `KILLED` first and aborts everything without awaiting. The write path re-checks kill state, epoch and session inside the same transaction as the insert (commit guard). Test E injects a deliberately non-cancellable 3 s write and asserts 0 drafts and 0 tool/model starts after the kill.

## 4. A "done" claim is cheap
- **What happened:** the `liar` scenario declares done after listing changes. Without an independent verifier this would be COMPLETED.
- **Fix:** the verifier checks the files on disk, the DB row, the hash chain and the CI signatures against a trust anchor the worker never sees. A failed verification triggers a handoff, not completion.

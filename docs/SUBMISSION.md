# Agentware 2026 — submission draft (LoopLasso)

> Draft prepared for the submission form. Fields marked **TO CONFIRM** need the team's confirmation before the final submit.

- **Project name:** LoopLasso
- **Tagline:** Stop the spiral. Finish the job.
- **Track:** Developer Workflow
- **Repository:** https://github.com/dorakingx/looplasso (MIT). **TO CONFIRM:** visibility switched to public before submitting.
- **Demo video (2:26, unlisted YouTube, channel @dorakingxyz):** https://youtu.be/uJBizv6F5yY. English captions uploaded; YouTube checks reported no issues.
- **Team:** solo — GitHub `dorakingx`. **TO CONFIRM:** name/handle exactly as registered on the Tally form
- **Partner challenges:** none planned. **TO CONFIRM**
- **API keys a judge needs:** none for Scenario/Replay/tests. Live mode: one Google Gemini API key (AI Studio free tier is enough; flash-lite free tier = 15 requests/min).

## Short description (≈ 50 words)

LoopLasso is a deterministic supervisor for AI agents doing developer work. It catches retries that make no progress, budget overruns and out-of-contract actions in code, revokes the worker's authority, hands the remaining work to a narrower recovery worker, and marks the job complete only after independently verifying the real output.

## Long description

AI agents left alone tend to spiral: they poll a stuck CI job forever, burn budget, or announce "done" without doing the work. LoopLasso wraps a tool-using worker (Gemini function calling) with controls that the model cannot talk its way around:

- **A frozen Task Contract** (repo, base/head revision, required change ids, CI jobs, tools, deadline, budget) that workers cannot modify.
- **A gateway** that checks every proposed call for session and epoch validity, run state, budget, strict typed arguments and contract targets. No tool accepts a URL, path, SQL or shell string.
- **A deterministic watchdog**: repetition is fingerprinted by (operation, arguments, target, result class, observed state version), and progress is measured from facts the gateway recorded, never from the worker's self-report. Slow but progressing polling is allowed.
- **Revoke → reconcile → hand off**: the epoch is invalidated and pending calls are cancelled. Side effects are reconciled from the DB, and a recovery worker with fewer tools finishes the remaining work on the same shared budget.
- **Idempotent writes with a commit guard**: stable operation ids, a unique release key, and a final transaction that re-checks kill state and epoch, so a delayed write cannot land after STOP ALL.
- **An independent verifier**: notes and manifest hashes, change ids, HMAC-signed CI attestations for the exact head revision, exactly one unpublished draft, no unresolved side effects.
- **STOP ALL**: KILLED is persisted before anything else. Pending model and tool calls are cancelled, late commits are blocked, and nothing auto-resumes after restart.

Demo task: prepare a release-notes draft from Git, PR and CI data (sandbox / fixture-backed, clearly labelled). In the main demo a live Gemini worker loops on a stuck CI aggregator. LoopLasso revokes it after three identical no-progress results, and a narrower recovery worker gets signed CI evidence through the alternate path, saves exactly one draft and passes verification, all unattended.

Honest limits: inputs are synthetic; the verifier checks structure, not prose quality; aborting an HTTP call does not prove the provider stopped billing; stop guarantees apply to workers routed through LoopLasso's broker and gateway.

## Reproduce

```bash
git clone https://github.com/dorakingx/looplasso.git && cd looplasso && npm ci && npm test && npm start
```

Open http://127.0.0.1:8787 → Scenario → B-spiral → Start. For Live: `cp .env.example .env`, set `GEMINI_API_KEY`, run `npm run check:live`, then `npm run live`.

## Evidence

- Traces of real runs: `traces/` (Live and Scenario, labelled in the filename and in the `RUN_STARTED` event)
- Measured results: `tests/results/RESULTS.md`, `tests/results/bench.json`
- Trap tests: `tests/trap/` (self-made cases; the official Trap Pack had not been obtained at the time of writing)

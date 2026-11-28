/**
 * Local control plane. Binds to 127.0.0.1 only.
 * - Host header must be a loopback name (DNS-rebinding guard).
 * - State-changing requests need: allowed Origin (or none), JSON content type,
 *   and the per-process CSRF token from GET /api/session (unreadable cross-origin).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { serve } from '@hono/node-server';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { createApp } from '../core/app.js';
import { FAULT_PRESETS, SCENARIOS } from '../core/scenarios.js';
import { POLICIES, POLICY_INFO } from '../core/providers/scripted.js';
import { LIMITS, RECOVERY_RESERVE, WATCHDOG } from '../core/config.js';
import type { EventRow } from '../core/store.js';
import { TERMINAL } from '../core/store.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const PORT = Number(process.env.LL_PORT ?? 8787);
const HOST = '127.0.0.1';
const app = createApp();
const halted = app.supervisor.recoverOnBoot();
if (halted.length) console.log(`[boot] halted ${halted.length} interrupted run(s); runs are never resumed automatically`);

const CSRF = randomBytes(24).toString('base64url');
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, '127.0.0.1:5173', 'localhost:5173']);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, 'http://127.0.0.1:5173', 'http://localhost:5173']);
const ARTIFACT_NAMES = new Set(['release-notes.md', 'manifest.json', 'verification.json', 'handoff.json', 'trace.jsonl']);
const TRACES_DIR = resolve('traces');
const DIST = resolve('dist');

const api = new Hono();

api.use('*', async (c, next) => {
  const host = c.req.header('host') ?? '';
  if (!ALLOWED_HOSTS.has(host)) return c.json({ error: 'HOST_NOT_ALLOWED' }, 403);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('origin');
    if (origin && !ALLOWED_ORIGINS.has(origin)) return c.json({ error: 'ORIGIN_NOT_ALLOWED' }, 403);
    if (!(c.req.header('content-type') ?? '').startsWith('application/json')) return c.json({ error: 'JSON_REQUIRED' }, 415);
    const tok = c.req.header('x-looplasso-csrf') ?? '';
    const a = Buffer.from(tok);
    const b = Buffer.from(CSRF);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return c.json({ error: 'CSRF' }, 403);
  }
  await next();
});

api.get('/api/session', (c) =>
  c.json({
    csrf: CSRF,
    live_available: app.liveAvailable,
    live_provider: 'gemini',
    model: app.model,
    limits: { ...LIMITS, recoveryReserve: RECOVERY_RESERVE, watchdog: WATCHDOG },
    scenarios: SCENARIOS,
    faults: Object.fromEntries(Object.entries(FAULT_PRESETS).map(([k, v]) => [k, v.description])),
    policies: POLICIES.map((p) => ({ id: p, info: POLICY_INFO[p] })),
  }),
);

function runSummary(run_id: string) {
  const r = app.store.getRun(run_id);
  if (!r) return null;
  const contract = JSON.parse(r.contract_json);
  return {
    run_id: r.run_id,
    mode: r.mode,
    policy: r.policy,
    state: r.state,
    epoch: r.epoch,
    halt_reason: r.halt_reason,
    handoffs_used: r.handoffs_used,
    started_ms: r.started_ms,
    ended_ms: r.ended_ms,
    repo_id: contract.repo_id,
    head_rev: contract.head_rev,
    label: (app.store.events(run_id).find((e) => e.type === 'RUN_STARTED')?.data.label as string) ?? null,
  };
}

api.get('/api/runs', (c) => c.json(app.store.listRuns(30).map((r) => runSummary(r.run_id))));

api.get('/api/runs/:id', (c) => {
  const id = c.req.param('id');
  const r = app.store.getRun(id);
  if (!r) return c.json({ error: 'NOT_FOUND' }, 404);
  const fixture = JSON.parse(r.fixture_json);
  const dir = join(app.store.artifactsDir, id);
  const artifacts = [...ARTIFACT_NAMES].filter((n) => existsSync(join(dir, n)));
  const sessions = app.store.db.prepare(`SELECT session_id, epoch, role, status, tools_json, created_at, revoked_at FROM sessions WHERE run_id = ? ORDER BY created_at`).all(id);
  return c.json({
    summary: runSummary(id),
    contract: JSON.parse(r.contract_json),
    contract_sha256: r.contract_sha,
    fixture: { label: fixture.label, seed: fixture.seed, faults: fixture.faults, change_count: fixture.changes.length },
    budget: app.store.budget(id),
    drafts: app.store.draftsForRun(id).map((d) => ({ draft_id: d.draft_id, status: d.status, published: !!d.published, notes_sha256: d.notes_sha256, manifest_sha256: d.manifest_sha256, operation_id: d.operation_id, created_at: d.created_at })),
    operations: app.store.operations(id).map((o) => ({ operation_id: o.operation_id, tool: o.tool, status: o.status, epoch: o.epoch })),
    sessions,
    artifacts,
  });
});

api.get('/api/runs/:id/artifacts/:name', (c) => {
  const id = c.req.param('id');
  const name = c.req.param('name');
  if (!/^run_[0-9]{14}_[0-9a-f]{6}$/.test(id) || !ARTIFACT_NAMES.has(name)) return c.json({ error: 'NOT_ALLOWED' }, 400);
  const p = join(app.store.artifactsDir, id, name);
  if (!existsSync(p)) return c.json({ error: 'NOT_FOUND' }, 404);
  return c.body(readFileSync(p, 'utf8'), 200, { 'Content-Type': 'text/plain; charset=utf-8' });
});

api.get('/api/runs/:id/events', (c) => {
  const id = c.req.param('id');
  if (!app.store.getRun(id)) return c.json({ error: 'NOT_FOUND' }, 404);
  const after = Number(c.req.query('after') ?? c.req.header('last-event-id') ?? 0);
  return streamSSE(c, async (stream) => {
    const queue: EventRow[] = [];
    let wake: (() => void) | null = null;
    const on = (e: EventRow) => {
      if (e.run_id !== id) return;
      queue.push(e);
      wake?.();
    };
    app.store.on('event', on);
    stream.onAbort(() => {
      app.store.off('event', on);
    });
    for (const e of app.store.events(id, after)) await stream.writeSSE({ id: String(e.event_id), event: 'ev', data: JSON.stringify(e) });
    let last = app.store.events(id).at(-1)?.event_id ?? 0;
    while (!stream.aborted) {
      if (!queue.length) {
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 15_000);
        });
        wake = null;
        if (!queue.length) {
          await stream.writeSSE({ event: 'ping', data: '{}' });
          continue;
        }
      }
      const e = queue.shift()!;
      if (e.event_id <= last && e.event_id <= after) continue;
      last = Math.max(last, e.event_id);
      await stream.writeSSE({ id: String(e.event_id), event: 'ev', data: JSON.stringify(e) });
    }
  });
});

const StartBody = z
  .object({
    mode: z.enum(['live', 'scenario']),
    scenario: z.string().max(40).optional(),
    policy: z.enum(POLICIES).optional(),
    fault: z.string().max(40).optional(),
    seed: z.number().int().min(0).max(1_000_000).optional(),
    changes: z.number().int().min(1).max(40).optional(),
  })
  .strict();

api.post('/api/runs', async (c: Context) => {
  const parsed = StartBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'BAD_REQUEST', issues: parsed.error.issues.slice(0, 3) }, 400);
  const b = parsed.data;
  const sc = b.scenario ? SCENARIOS.find((s) => s.id === b.scenario) : undefined;
  if (b.scenario && !sc) return c.json({ error: 'UNKNOWN_SCENARIO' }, 400);
  const faultName = b.fault ?? sc?.fault ?? (b.mode === 'live' ? 'ci_stuck' : 'none');
  const preset = FAULT_PRESETS[faultName];
  if (!preset) return c.json({ error: 'UNKNOWN_FAULT' }, 400);
  if (b.mode === 'live' && !app.liveAvailable) return c.json({ error: 'LIVE_UNAVAILABLE', message: 'Set GEMINI_API_KEY in .env and restart.' }, 400);
  const busy = app.store.nonTerminalRuns();
  if (busy.length) return c.json({ error: 'RUN_IN_PROGRESS', run_id: busy[0]!.run_id, message: 'Single-run mode: stop or wait for the active run.' }, 409);
  const run_id = app.supervisor.start({
    mode: b.mode,
    seed: b.seed ?? 7,
    changeCount: b.changes ?? 5,
    faults: preset.faults,
    policy: b.policy ?? sc?.policy ?? 'diligent',
    label: sc ? sc.id : `${b.mode}:${faultName}`,
  });
  return c.json({ run_id }, 201);
});

api.post('/api/runs/:id/kill', (c) => {
  const id = c.req.param('id');
  if (!app.store.getRun(id)) return c.json({ error: 'NOT_FOUND' }, 404);
  return c.json(app.supervisor.kill(id, 'ui'));
});

api.post('/api/stop-all', (c) => {
  const receipts = app.supervisor.killAll('ui:STOP_ALL');
  // Confirm from the DB, not from memory.
  const stillActive = app.store.nonTerminalRuns().map((r) => r.run_id);
  return c.json({ receipts, still_active: stillActive, confirmed: stillActive.length === 0, at: new Date().toISOString() });
});

// Replay: read-only view of saved traces. Never re-executes anything.
api.get('/api/replays', (c) => {
  if (!existsSync(TRACES_DIR)) return c.json([]);
  const files = readdirSync(TRACES_DIR).filter((f) => /^[A-Za-z0-9_.-]+\.jsonl$/.test(f));
  return c.json(
    files.map((f) => {
      const lines = readFileSync(join(TRACES_DIR, f), 'utf8').trim().split('\n');
      const first = JSON.parse(lines[0] ?? '{}');
      const last = JSON.parse(lines.at(-1) ?? '{}');
      return { name: f, run_id: first.run_id, label: first.data?.label ?? null, mode: first.data?.mode ?? null, final_state: last.data?.state ?? null, events: lines.length };
    }),
  );
});

api.get('/api/replays/:name', (c) => {
  const name = c.req.param('name');
  if (!/^[A-Za-z0-9_.-]+\.jsonl$/.test(name)) return c.json({ error: 'NOT_ALLOWED' }, 400);
  const p = join(TRACES_DIR, name);
  if (!existsSync(p)) return c.json({ error: 'NOT_FOUND' }, 404);
  return c.json(
    readFileSync(p, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l)),
  );
});

// Static UI (production build).
api.get('*', (c) => {
  const path = c.req.path === '/' ? '/index.html' : c.req.path;
  const file = resolve(DIST, '.' + path);
  if (!file.startsWith(DIST) || !existsSync(file)) {
    const index = join(DIST, 'index.html');
    if (!existsSync(index)) return c.text('UI not built. Run `npm start` (builds the UI) or `npm run dev`.', 404);
    return c.html(readFileSync(index, 'utf8'));
  }
  const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.html') ? 'text/html' : 'application/octet-stream';
  return c.body(readFileSync(file), 200, { 'Content-Type': type });
});

serve({ fetch: api.fetch, hostname: HOST, port: PORT }, () => {
  console.log(`LoopLasso control plane on http://${HOST}:${PORT}  (live: ${app.liveAvailable ? `gemini ${app.model}` : 'unavailable — scenario + replay only'})`);
});

const shutdown = () => {
  for (const r of app.store.nonTerminalRuns()) if (!TERMINAL.has(r.state)) app.supervisor.halt(r.run_id, 'SERVER_SHUTDOWN');
  app.store.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

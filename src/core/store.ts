/**
 * Durable state: runs, sessions, budget, events, operations, facts, and the
 * sandbox release-draft table. Everything lives in one SQLite file so a draft
 * insert and the run-state / epoch / kill check commit in the same transaction.
 */
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { redactDeep } from './util.js';

export const RUN_STATES = ['RUNNING', 'QUIESCING', 'RECONCILING', 'RECOVERING', 'VERIFYING', 'COMPLETED', 'HALTED', 'KILLED'] as const;
export type RunState = (typeof RUN_STATES)[number];
export const TERMINAL: ReadonlySet<RunState> = new Set(['COMPLETED', 'HALTED', 'KILLED']);
/** States in which a worker session may act through the gateway. */
export const ACTIVE: ReadonlySet<RunState> = new Set(['RUNNING', 'RECOVERING']);

const TRANSITIONS: Record<RunState, RunState[]> = {
  RUNNING: ['QUIESCING', 'VERIFYING', 'HALTED', 'KILLED'],
  QUIESCING: ['RECONCILING', 'HALTED', 'KILLED'],
  RECONCILING: ['RECOVERING', 'VERIFYING', 'HALTED', 'KILLED'],
  RECOVERING: ['QUIESCING', 'VERIFYING', 'HALTED', 'KILLED'],
  VERIFYING: ['COMPLETED', 'QUIESCING', 'HALTED', 'KILLED'],
  COMPLETED: [],
  HALTED: [],
  KILLED: [],
};

export function canTransition(from: RunState, to: RunState): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface RunRow {
  run_id: string;
  mode: 'live' | 'scenario';
  state: RunState;
  epoch: number;
  contract_json: string;
  contract_sha: string;
  fixture_json: string;
  policy: string;
  handoffs_used: number;
  halt_reason: string | null;
  created_at: string;
  updated_at: string;
  started_ms: number;
  ended_ms: number | null;
}

export interface BudgetRow {
  run_id: string;
  model_calls_used: number;
  model_calls_inflight: number;
  tool_attempts_used: number;
  tokens_in: number;
  tokens_out: number;
  tokens_reserved: number;
  tokens_charged_unknown: number;
  usage_unknown_calls: number;
  cost_usd_est: number;
}

export interface EventRow {
  event_id: number;
  run_id: string;
  ts: string;
  ts_ms: number;
  epoch: number;
  type: string;
  actor: string;
  data: Record<string, unknown>;
}

export interface SessionRow {
  session_id: string;
  run_id: string;
  epoch: number;
  role: 'worker' | 'recovery';
  status: 'active' | 'revoked';
  tools_json: string;
}

export interface OperationRow {
  operation_id: string;
  run_id: string;
  epoch: number;
  tool: string;
  args_hash: string;
  status: 'pending' | 'committed' | 'rejected' | 'unknown' | 'not_executed';
  result_json: string | null;
}

export interface DraftRow {
  draft_id: string;
  run_id: string;
  repo_id: string;
  release_key: string;
  operation_id: string;
  payload_hash: string;
  notes_md: string;
  notes_sha256: string;
  manifest_json: string;
  manifest_sha256: string;
  status: string;
  published: number;
  created_at: string;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY, mode TEXT NOT NULL, state TEXT NOT NULL, epoch INTEGER NOT NULL,
  contract_json TEXT NOT NULL, contract_sha TEXT NOT NULL, fixture_json TEXT NOT NULL, policy TEXT NOT NULL,
  handoffs_used INTEGER NOT NULL DEFAULT 0, halt_reason TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_ms INTEGER NOT NULL, ended_ms INTEGER
);
CREATE TABLE IF NOT EXISTS trust_anchors (name TEXT PRIMARY KEY, secret TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS budgets (
  run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
  model_calls_used INTEGER NOT NULL DEFAULT 0, model_calls_inflight INTEGER NOT NULL DEFAULT 0,
  tool_attempts_used INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, tokens_reserved INTEGER NOT NULL DEFAULT 0,
  tokens_charged_unknown INTEGER NOT NULL DEFAULT 0, usage_unknown_calls INTEGER NOT NULL DEFAULT 0,
  cost_usd_est REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), epoch INTEGER NOT NULL,
  role TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL, tools_json TEXT NOT NULL,
  created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, ts TEXT NOT NULL, ts_ms INTEGER NOT NULL,
  epoch INTEGER NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL, data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, event_id);
CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, tool TEXT NOT NULL,
  args_hash TEXT NOT NULL, status TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS facts (
  run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, epoch INTEGER NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (run_id, kind, key)
);
CREATE TABLE IF NOT EXISTS sbx_release_drafts (
  draft_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, repo_id TEXT NOT NULL,
  release_key TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL,
  notes_md TEXT NOT NULL, notes_sha256 TEXT NOT NULL, manifest_json TEXT NOT NULL, manifest_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status = 'draft'), published INTEGER NOT NULL DEFAULT 0 CHECK (published = 0),
  created_at TEXT NOT NULL,
  UNIQUE (run_id, release_key)
);
CREATE TABLE IF NOT EXISTS sbx_ci_polls (run_id TEXT NOT NULL, revision TEXT NOT NULL, count INTEGER NOT NULL, last_ms INTEGER NOT NULL, PRIMARY KEY (run_id, revision));
`;

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

export class Store extends EventEmitter {
  readonly db: DatabaseSync;
  readonly artifactsDir: string;

  constructor(opts: { dbPath: string; artifactsDir: string }) {
    super();
    this.setMaxListeners(100);
    if (opts.dbPath !== ':memory:') mkdirSync(dirname(opts.dbPath), { recursive: true });
    mkdirSync(opts.artifactsDir, { recursive: true });
    this.artifactsDir = opts.artifactsDir;
    this.db = new DatabaseSync(opts.dbPath);
    this.db.exec(SCHEMA);
  }

  get isOpen(): boolean {
    return this.db.isOpen;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /** Run fn inside BEGIN IMMEDIATE … COMMIT. fn must be synchronous (no awaits inside a transaction). */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---------------------------------------------------------------- runs
  createRun(r: { run_id: string; mode: 'live' | 'scenario'; contract_json: string; contract_sha: string; fixture_json: string; policy: string; signingSecret: string; fixture_id: string }): void {
    const now = new Date();
    this.tx(() => {
      this.db
        .prepare(`INSERT INTO runs (run_id, mode, state, epoch, contract_json, contract_sha, fixture_json, policy, created_at, updated_at, started_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(r.run_id, r.mode, 'RUNNING', 1, r.contract_json, r.contract_sha, r.fixture_json, r.policy, now.toISOString(), now.toISOString(), now.getTime());
      this.db.prepare(`INSERT INTO budgets (run_id) VALUES (?)`).run(r.run_id);
      this.db.prepare(`INSERT OR REPLACE INTO trust_anchors (name, secret) VALUES (?, ?)`).run(`ci:${r.fixture_id}`, r.signingSecret);
    });
  }

  getRun(run_id: string): RunRow | undefined {
    return this.db.prepare(`SELECT * FROM runs WHERE run_id = ?`).get(run_id) as RunRow | undefined;
  }

  listRuns(limit = 50): RunRow[] {
    return this.db.prepare(`SELECT * FROM runs ORDER BY started_ms DESC LIMIT ?`).all(limit) as unknown as RunRow[];
  }

  nonTerminalRuns(): RunRow[] {
    return this.db.prepare(`SELECT * FROM runs WHERE state NOT IN ('COMPLETED','HALTED','KILLED')`).all() as unknown as RunRow[];
  }

  trustAnchor(name: string): string | undefined {
    const row = this.db.prepare(`SELECT secret FROM trust_anchors WHERE name = ?`).get(name) as { secret: string } | undefined;
    return row?.secret;
  }

  /**
   * Transition run state. Returns false (and changes nothing) if the run is not in
   * one of the expected states or the transition is illegal. Must be called inside
   * or outside a tx; it is a single statement.
   */
  transition(run_id: string, to: RunState, opts: { reason?: string; bumpEpoch?: boolean; from?: RunState[] } = {}): boolean {
    const run = this.getRun(run_id);
    if (!run) return false;
    if (opts.from && !opts.from.includes(run.state)) return false;
    if (!canTransition(run.state, to)) return false;
    const now = Date.now();
    this.db
      .prepare(`UPDATE runs SET state = ?, epoch = epoch + ?, halt_reason = COALESCE(?, halt_reason), updated_at = ?, ended_ms = ? WHERE run_id = ? AND state = ?`)
      .run(to, opts.bumpEpoch ? 1 : 0, opts.reason ?? null, new Date(now).toISOString(), TERMINAL.has(to) ? now : null, run_id, run.state);
    return true;
  }

  incHandoff(run_id: string): void {
    this.db.prepare(`UPDATE runs SET handoffs_used = handoffs_used + 1 WHERE run_id = ?`).run(run_id);
  }

  // ---------------------------------------------------------------- sessions
  createSession(run_id: string, role: 'worker' | 'recovery', epoch: number, tools: string[]): { session_id: string; token: string } {
    const session_id = `ses_${randomBytes(5).toString('hex')}`;
    const token = randomBytes(24).toString('base64url');
    this.db
      .prepare(`INSERT INTO sessions (session_id, run_id, epoch, role, token_hash, status, tools_json, created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(session_id, run_id, epoch, role, hashToken(token), 'active', JSON.stringify(tools), new Date().toISOString());
    return { session_id, token };
  }

  resolveSession(token: string): SessionRow | undefined {
    if (typeof token !== 'string' || token.length < 16) return undefined;
    return this.db.prepare(`SELECT session_id, run_id, epoch, role, status, tools_json FROM sessions WHERE token_hash = ?`).get(hashToken(token)) as SessionRow | undefined;
  }

  getSession(session_id: string): SessionRow | undefined {
    return this.db.prepare(`SELECT session_id, run_id, epoch, role, status, tools_json FROM sessions WHERE session_id = ?`).get(session_id) as SessionRow | undefined;
  }

  revokeSessions(run_id: string): number {
    const r = this.db.prepare(`UPDATE sessions SET status = 'revoked', revoked_at = ? WHERE run_id = ? AND status = 'active'`).run(new Date().toISOString(), run_id);
    return Number(r.changes);
  }

  // ---------------------------------------------------------------- budget
  budget(run_id: string): BudgetRow {
    return this.db.prepare(`SELECT * FROM budgets WHERE run_id = ?`).get(run_id) as unknown as BudgetRow;
  }

  // ---------------------------------------------------------------- events
  appendEvent(run_id: string, type: string, actor: string, data: Record<string, unknown> = {}): EventRow {
    const run = this.getRun(run_id);
    const epoch = run?.epoch ?? 0;
    const now = Date.now();
    const safe = redactDeep(data);
    const r = this.db
      .prepare(`INSERT INTO events (run_id, ts, ts_ms, epoch, type, actor, data_json) VALUES (?,?,?,?,?,?,?)`)
      .run(run_id, new Date(now).toISOString(), now, epoch, type, actor, JSON.stringify(safe));
    const ev: EventRow = { event_id: Number(r.lastInsertRowid), run_id, ts: new Date(now).toISOString(), ts_ms: now, epoch, type, actor, data: safe };
    try {
      const dir = join(this.artifactsDir, run_id);
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(ev) + '\n');
    } catch {
      /* trace file is a mirror of the DB; DB is authoritative */
    }
    this.emit('event', ev);
    return ev;
  }

  events(run_id: string, afterId = 0): EventRow[] {
    const rows = this.db.prepare(`SELECT * FROM events WHERE run_id = ? AND event_id > ? ORDER BY event_id`).all(run_id, afterId) as unknown as (Omit<EventRow, 'data'> & { data_json: string })[];
    return rows.map(({ data_json, ...r }) => ({ ...r, data: JSON.parse(data_json) }));
  }

  // ---------------------------------------------------------------- operations
  getOperation(operation_id: string): OperationRow | undefined {
    return this.db.prepare(`SELECT operation_id, run_id, epoch, tool, args_hash, status, result_json FROM operations WHERE operation_id = ?`).get(operation_id) as OperationRow | undefined;
  }

  upsertOperation(op: { operation_id: string; run_id: string; epoch: number; tool: string; args_hash: string; status: OperationRow['status']; result?: unknown }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO operations (operation_id, run_id, epoch, tool, args_hash, status, result_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(operation_id) DO UPDATE SET status = excluded.status, result_json = COALESCE(excluded.result_json, operations.result_json), epoch = excluded.epoch, updated_at = excluded.updated_at`,
      )
      .run(op.operation_id, op.run_id, op.epoch, op.tool, op.args_hash, op.status, op.result === undefined ? null : JSON.stringify(op.result), now, now);
  }

  operations(run_id: string): OperationRow[] {
    return this.db.prepare(`SELECT operation_id, run_id, epoch, tool, args_hash, status, result_json FROM operations WHERE run_id = ? ORDER BY created_at`).all(run_id) as unknown as OperationRow[];
  }

  // ---------------------------------------------------------------- facts (trusted observations recorded by the gateway)
  putFact(run_id: string, kind: string, key: string, value: unknown, epoch: number): void {
    this.db
      .prepare(`INSERT INTO facts (run_id, kind, key, value_json, epoch, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(run_id, kind, key) DO UPDATE SET value_json = excluded.value_json, epoch = excluded.epoch`)
      .run(run_id, kind, key, JSON.stringify(value), epoch, new Date().toISOString());
  }

  facts<T = unknown>(run_id: string, kind: string): { key: string; value: T; epoch: number }[] {
    const rows = this.db.prepare(`SELECT key, value_json, epoch FROM facts WHERE run_id = ? AND kind = ? ORDER BY created_at, key`).all(run_id, kind) as { key: string; value_json: string; epoch: number }[];
    return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value_json) as T, epoch: r.epoch }));
  }

  // ---------------------------------------------------------------- sandbox tables
  /** Each run owns an isolated sandbox namespace (its own fixture world). */
  draftByReleaseKey(run_id: string, release_key: string): DraftRow | undefined {
    return this.db.prepare(`SELECT * FROM sbx_release_drafts WHERE run_id = ? AND release_key = ?`).get(run_id, release_key) as DraftRow | undefined;
  }

  draftByOperation(operation_id: string): DraftRow | undefined {
    return this.db.prepare(`SELECT * FROM sbx_release_drafts WHERE operation_id = ?`).get(operation_id) as DraftRow | undefined;
  }

  draftsForRun(run_id: string): DraftRow[] {
    return this.db.prepare(`SELECT * FROM sbx_release_drafts WHERE run_id = ?`).all(run_id) as unknown as DraftRow[];
  }

  insertDraft(d: DraftRow): void {
    this.db
      .prepare(
        `INSERT INTO sbx_release_drafts (draft_id, run_id, repo_id, release_key, operation_id, payload_hash, notes_md, notes_sha256, manifest_json, manifest_sha256, status, published, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(d.draft_id, d.run_id, d.repo_id, d.release_key, d.operation_id, d.payload_hash, d.notes_md, d.notes_sha256, d.manifest_json, d.manifest_sha256, d.status, d.published, d.created_at);
  }

  bumpCiPoll(run_id: string, revision: string): { count: number; last_ms: number | null } {
    const prev = this.db.prepare(`SELECT count, last_ms FROM sbx_ci_polls WHERE run_id = ? AND revision = ?`).get(run_id, revision) as { count: number; last_ms: number } | undefined;
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO sbx_ci_polls (run_id, revision, count, last_ms) VALUES (?,?,1,?) ON CONFLICT(run_id, revision) DO UPDATE SET count = count + 1, last_ms = excluded.last_ms`)
      .run(run_id, revision, now);
    return { count: (prev?.count ?? 0) + 1, last_ms: prev?.last_ms ?? null };
  }
}

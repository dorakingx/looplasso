export interface Ev {
  event_id: number;
  run_id: string;
  ts: string;
  ts_ms: number;
  epoch: number;
  type: string;
  actor: string;
  data: Record<string, any>;
}

export interface Session {
  csrf: string;
  live_available: boolean;
  live_provider: string;
  model: string;
  limits: { modelCalls: number; toolAttempts: number; maxTotalTokens: number; deadlineMs: number; maxHandoffs: number; recoveryReserve: { modelCalls: number; toolAttempts: number; tokens: number }; watchdog: Record<string, number> };
  scenarios: { id: string; title: string; policy: string; fault: string; expect: string }[];
  faults: Record<string, string>;
  policies: { id: string; info: string }[];
}

export interface RunSummary {
  run_id: string;
  mode: 'live' | 'scenario';
  policy: string;
  state: string;
  epoch: number;
  halt_reason: string | null;
  handoffs_used: number;
  started_ms: number;
  ended_ms: number | null;
  repo_id: string;
  head_rev: string;
  label: string | null;
}

export interface RunDetail {
  summary: RunSummary;
  contract: any;
  contract_sha256: string;
  fixture: { label: string; seed: number; faults: Record<string, unknown>; change_count: number };
  budget: {
    model_calls_used: number;
    model_calls_inflight: number;
    tool_attempts_used: number;
    tokens_in: number;
    tokens_out: number;
    tokens_reserved: number;
    tokens_charged_unknown: number;
    usage_unknown_calls: number;
    cost_usd_est: number;
  };
  drafts: { draft_id: string; status: string; published: boolean; notes_sha256: string; manifest_sha256: string; operation_id: string }[];
  operations: { operation_id: string; tool: string; status: string; epoch: number }[];
  sessions: { session_id: string; epoch: number; role: string; status: string; tools_json: string }[];
  artifacts: string[];
}

let csrf = '';

export async function getSession(): Promise<Session> {
  const s = (await (await fetch('/api/session')).json()) as Session;
  csrf = s.csrf;
  return s;
}

export async function getJSON<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json() as Promise<T>;
}

export async function post<T>(url: string, body: unknown = {}): Promise<T> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LoopLasso-CSRF': csrf }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message ?? j.error ?? `HTTP ${r.status}`);
  return j as T;
}

export async function getText(url: string): Promise<string> {
  const r = await fetch(url);
  return r.text();
}

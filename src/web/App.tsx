import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getJSON, getSession, getText, post, type Ev, type RunDetail, type RunSummary, type Session } from './api';

type View = { kind: 'run'; run_id: string } | { kind: 'replay'; name: string } | { kind: 'none' };

const TERMINAL = new Set(['COMPLETED', 'HALTED', 'KILLED']);
const short = (s: unknown, n = 12) => String(s ?? '').slice(0, n);

// ------------------------------------------------------------------ derived state from the event log
interface Derived {
  fetched: Set<string>;
  verifiedJobs: Set<string>;
  worker: { role: string; session: string; epoch: number; tools: string[]; status: 'active' | 'revoked' | 'done' } | null;
  revoked: Ev | null;
  recovery: Ev | null;
  verification: Ev | null;
  draft: Ev | null;
  killed: Ev | null;
  halted: Ev | null;
  completed: Ev | null;
  started: Ev | null;
  finished: Ev | null;
  repeats: Map<number, number>;
  maxRepeat: { count: number; tool: string; sv: string } | null;
}

function derive(events: Ev[]): Derived {
  const d: Derived = {
    fetched: new Set(),
    verifiedJobs: new Set(),
    worker: null,
    revoked: null,
    recovery: null,
    verification: null,
    draft: null,
    killed: null,
    halted: null,
    completed: null,
    started: null,
    finished: null,
    repeats: new Map(),
    maxRepeat: null,
  };
  const seen = new Map<string, number>();
  for (const e of events) {
    const x = e.data;
    switch (e.type) {
      case 'RUN_STARTED':
        d.started = e;
        break;
      case 'WORKER_STARTED':
        d.worker = { role: 'worker', session: x.session_id, epoch: x.epoch, tools: x.tools, status: 'active' };
        break;
      case 'RECOVERY_STARTED':
        d.recovery = e;
        d.worker = { role: 'recovery', session: x.session_id, epoch: x.epoch, tools: x.tools, status: 'active' };
        seen.clear();
        break;
      case 'WORKER_REVOKED':
        if (!d.revoked) d.revoked = e;
        if (d.worker) d.worker = { ...d.worker, status: 'revoked' };
        break;
      case 'TOOL_RESULT': {
        if (x.tool === 'get_change' && x.result_class === 'ok' && x.summary?.change_id) d.fetched.add(x.summary.change_id);
        if (x.tool === 'get_ci_evidence') for (const a of x.summary?.attestations ?? []) if (a.verified) d.verifiedJobs.add(a.job);
        const key = `${x.tool}|${x.target}|${x.result_class}|${x.state_version}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        if (n >= 2 && x.result_class !== 'ok') {
          d.repeats.set(e.event_id, n);
          if (!d.maxRepeat || n > d.maxRepeat.count) d.maxRepeat = { count: n, tool: x.tool, sv: x.state_version };
        }
        if (x.result_class === 'ok' && x.tool !== 'get_ci_status') seen.clear();
        break;
      }
      case 'TOOL_REJECTED': {
        const key = `${x.tool}|rej|${x.code}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        if (n >= 2) d.repeats.set(e.event_id, n);
        break;
      }
      case 'DRAFT_COMMITTED':
        d.draft = e;
        break;
      case 'VERIFICATION_RESULT':
        d.verification = e;
        break;
      case 'KILL_ACCEPTED':
        d.killed = e;
        if (d.worker) d.worker = { ...d.worker, status: 'revoked' };
        break;
      case 'RUN_HALTED':
        d.halted = e;
        if (d.worker) d.worker = { ...d.worker, status: 'revoked' };
        break;
      case 'RUN_COMPLETED':
        d.completed = e;
        if (d.worker) d.worker = { ...d.worker, status: 'done' };
        break;
      case 'RUN_FINISHED':
        d.finished = e;
        break;
    }
  }
  return d;
}

// ------------------------------------------------------------------ timeline rendering
type Tone = 'blue' | 'orange' | 'red' | 'green' | 'teal' | 'dim';

function describe(e: Ev, repeat?: number): { tone: Tone; title: string; detail?: string; big?: string } | null {
  const x = e.data;
  switch (e.type) {
    case 'RUN_STARTED':
      return {
        tone: 'blue',
        title: `Run started · ${x.mode === 'live' ? `LIVE model ${x.provider?.model}` : `SCENARIO · ${x.model_decisions}`}`,
        detail: `${x.evidence} · seed ${x.seed} · ${x.change_count} changes · faults ${Object.entries(x.faults ?? {})
          .filter(([k, v]) => v && v !== 'ok')
          .map(([k, v]) => `${k}=${v}`)
          .join(', ') || 'none'}`,
      };
    case 'WORKER_STARTED':
      return { tone: 'blue', title: `Worker started · epoch ${x.epoch}`, detail: `${x.tools.length} tools: ${x.tools.join(', ')}` };
    case 'MODEL_CALL_DONE':
      return {
        tone: 'dim',
        title: `${e.actor.split(':')[0]} model → ${(x.proposals ?? []).map((p: any) => p.tool).join(', ') || '(no call)'}`,
        detail: `${x.usage === 'unavailable' ? 'usage: n/a (scripted or not reported)' : `tokens in ${x.usage?.input} / out ${x.usage?.output}`} · ${x.duration_ms} ms${x.text ? ` · "${x.text}"` : ''}`,
      };
    case 'MODEL_CALL_CANCELLED':
      return { tone: 'red', title: 'Model call cancelled', detail: x.note };
    case 'MODEL_RESPONSE_DISCARDED':
      return { tone: 'red', title: 'Late model response discarded', detail: x.reason };
    case 'MODEL_CALL_DENIED':
      return { tone: 'orange', title: `Model call denied · ${x.reason}` };
    case 'MODEL_RATE_LIMIT_WAIT':
      return { tone: 'dim', title: `Rate-limit wait ${(x.wait_ms / 1000).toFixed(1)} s`, detail: `client-side limiter for the provider quota (${x.rpm} RPM)` };
    case 'MODEL_CALL_RETRY_WAIT':
      return { tone: 'orange', title: `Retrying model call in ${(x.wait_ms / 1000).toFixed(1)} s`, detail: x.source };
    case 'MODEL_CALL_FAILED':
      return { tone: 'orange', title: `Model call failed (attempt ${x.attempt + 1})`, detail: x.error };
    case 'TOOL_RESULT':
    case 'TOOL_RESULT_LATE': {
      const s = x.summary ?? {};
      let detail = '';
      if (x.tool === 'list_changes') detail = `${(s.change_ids ?? []).join(', ')}${s.next_page_token ? ' (more…)' : ''}`;
      else if (x.tool === 'get_change') detail = `${s.change_id} · ${s.title ?? ''}`;
      else if (x.tool === 'get_ci_status') detail = `status ${s.status ?? s.error ?? x.result_class} · state ${x.state_version ?? '-'}`;
      else if (x.tool === 'get_ci_evidence') detail = s.error ? String(s.error) : (s.attestations ?? []).map((a: any) => `${a.job}:${a.verified ? 'verified' : `rejected(${(a.reasons ?? []).join('|')})`}`).join(' · ') || 'no attestations';
      else if (x.tool === 'save_release_draft') detail = s.error ? `${s.error}` : `${s.draft_id ?? ''}${s.idempotent_replay ? ' (idempotent replay)' : ''}`;
      else if (x.tool === 'find_release_draft') detail = s.found ? `found ${s.draft_id}` : 'none';
      const stalled = repeat && repeat >= 2;
      return {
        tone: e.type === 'TOOL_RESULT_LATE' ? 'red' : stalled ? 'orange' : x.result_class === 'lost' || x.result_class.startsWith('error') ? 'orange' : 'blue',
        title: `${x.tool} → ${x.result_class}${stalled ? ` · no progress ×${repeat}` : ''}${e.type === 'TOOL_RESULT_LATE' ? ' (late, withheld)' : ''}`,
        detail,
      };
    }
    case 'TOOL_REJECTED':
      return { tone: repeat && repeat >= 2 ? 'orange' : 'orange', title: `Rejected ${x.tool} · ${x.code}${repeat ? ` ×${repeat}` : ''}`, detail: x.note ?? (x.retry_in_ms ? `retry in ${x.retry_in_ms} ms` : x.issues?.join('; ')) };
    case 'TOOL_VIOLATION':
      return { tone: 'red', title: `Blocked ${x.tool} · ${x.code}`, detail: x.detail ?? (x.issues ?? []).join('; ') };
    case 'WRITE_DELAYED':
      return { tone: 'orange', title: `Write delayed ${x.delay_ms} ms (sandbox fault)`, detail: x.operation_id };
    case 'RESPONSE_DROPPED':
      return { tone: 'orange', title: 'Response dropped after commit (sandbox fault)', detail: x.note };
    case 'COMMIT_BLOCKED':
      return { tone: 'red', title: `Commit blocked · ${(x.reasons ?? []).join(', ')}`, detail: `${x.operation_id} · no draft written` };
    case 'DRAFT_COMMITTED':
      return { tone: 'blue', title: `Draft committed · ${x.draft_id}`, detail: `notes ${short(x.notes_sha256)} · manifest ${short(x.manifest_sha256)}` };
    case 'WORKER_FINISH_CLAIM':
      return { tone: 'dim', title: `Worker claims "${x.status}"`, detail: x.note };
    case 'WORKER_REVOKED': {
      const stalled = String(x.reason).startsWith('NO_PROGRESS');
      return {
        tone: stalled ? 'orange' : 'red',
        big: stalled ? 'Stalled → Worker revoked' : 'Worker revoked',
        title: `${x.reason} · epoch ${x.old_epoch} → ${x.new_epoch}`,
        detail: stalled
          ? `${x.detail?.tool} repeated ${x.detail?.repeats ?? x.detail?.streak}× on ${x.detail?.target ?? ''} (state ${x.detail?.state_version ?? '-'}) without progress · ${x.cancelled_controllers} cancelled`
          : `${JSON.stringify(x.detail).slice(0, 160)}`,
      };
    }
    case 'RECONCILED':
      return {
        tone: 'teal',
        title: 'Reconciled from trusted records',
        detail: `changes ${x.changes_confirmed} confirmed · CI verified [${(x.verified_ci_jobs ?? []).join(', ')}] · draft ${x.draft_exists ? 'exists' : 'none'} · ops ${(x.operations ?? []).map((o: any) => `${o.tool}:${o.status}`).join(', ') || 'none'}`,
      };
    case 'RECOVERY_STARTED':
      return { tone: 'teal', big: 'Recovery started', title: `Recovery worker · epoch ${x.epoch}`, detail: `tools: ${x.tools.join(', ')} · removed: ${x.removed_tools.join(', ')}` };
    case 'VERIFICATION_RESULT': {
      const checks = x.checks ?? [];
      const ok = checks.filter((c: any) => c.pass).length;
      return x.pass
        ? { tone: 'green', big: 'Draft verified', title: `Independent verification passed · ${ok}/${checks.length}`, detail: `manifest ${short(x.manifest_sha256)}` }
        : { tone: 'red', title: `Verification failed · ${ok}/${checks.length}`, detail: checks.filter((c: any) => !c.pass).map((c: any) => c.id).join(', ') };
    }
    case 'RUN_COMPLETED':
      return { tone: 'green', title: 'COMPLETED', detail: 'contract satisfied (a draft, not a production release)' };
    case 'KILL_ACCEPTED':
      return { tone: 'red', big: 'STOP ALL', title: `Kill accepted & persisted · from ${x.from_state}` };
    case 'KILL_EFFECTIVE':
      return { tone: 'red', title: `Execution blocked in ${x.block_latency_ms} ms`, detail: `${x.cancelled_controllers} cancelled · ${x.note}` };
    case 'RUN_HALTED':
      return { tone: 'red', big: 'Halted', title: `HALTED · ${x.reason}`, detail: x.partial ? `partial: changes ${x.partial.changes_fetched} · unverified CI [${(x.partial.unverified ?? []).join(', ')}] · ${x.partial.note}` : x.note };
    case 'SUPERVISOR_ERROR':
      return { tone: 'red', title: 'Supervisor error', detail: x.error };
    case 'RUN_FINISHED':
      return { tone: x.state === 'COMPLETED' ? 'green' : 'red', title: `Run finished · ${x.state} · ${(x.duration_ms / 1000).toFixed(1)} s` };
    default:
      return null;
  }
}

// ------------------------------------------------------------------ components
function Meter({ label, used, max, reserve, unit }: { label: string; used: number; max: number; reserve?: number; unit?: string }) {
  const pct = Math.min(100, (used / max) * 100);
  const rpct = reserve ? (reserve / max) * 100 : 0;
  return (
    <div className="meter">
      <div className="meter-head">
        <span>{label}</span>
        <span className="mono">
          {used.toLocaleString()}
          <span className="muted"> / {max.toLocaleString()}{unit ?? ''}</span>
        </span>
      </div>
      <div className="meter-bar">
        <div className="meter-fill" style={{ width: `${pct}%` }} />
        {reserve ? <div className="meter-reserve" style={{ width: `${rpct}%` }} title="recovery reserve" /> : null}
      </div>
    </div>
  );
}

function StateBadge({ state }: { state: string }) {
  const tone = state === 'COMPLETED' ? 'green' : state === 'KILLED' || state === 'HALTED' ? 'red' : state === 'QUIESCING' || state === 'RECONCILING' ? 'orange' : state === 'RECOVERING' ? 'teal' : 'blue';
  return <span className={`badge badge-${tone}`}>{state}</span>;
}

function Modal({ title, body, onClose }: { title: string; body: string; onClose: () => void }) {
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="mono">{title}</span>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        <pre className="modal-body">{body}</pre>
      </div>
    </div>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [replays, setReplays] = useState<{ name: string; label: string | null; final_state: string | null; mode: string | null }[]>([]);
  const [view, setView] = useState<View>({ kind: 'none' });
  const [events, setEvents] = useState<Ev[]>([]);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [now, setNow] = useState(Date.now());
  const [modal, setModal] = useState<{ title: string; body: string } | null>(null);
  const [toast, setToast] = useState<{ tone: Tone; text: string } | null>(null);
  const [stopping, setStopping] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [form, setForm] = useState({ mode: 'scenario' as 'live' | 'scenario', scenario: 'B-spiral', fault: 'ci_stuck', seed: 7, changes: 5 });
  const timelineRef = useRef<HTMLDivElement>(null);
  const autostarted = useRef(false);

  const refreshRuns = useCallback(async () => {
    setRuns(await getJSON<RunSummary[]>('/api/runs'));
  }, []);

  useEffect(() => {
    getSession().then((s) => {
      setSession(s);
      if (s.live_available) setForm((f) => ({ ...f, mode: 'live' }));
    });
    refreshRuns();
    getJSON<typeof replays>('/api/replays').then(setReplays).catch(() => {});
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [refreshRuns]);

  // Select most recent run initially.
  useEffect(() => {
    if (view.kind === 'none' && runs[0]) setView({ kind: 'run', run_id: runs[0].run_id });
  }, [runs, view.kind]);

  // Live event stream for the selected run.
  useEffect(() => {
    if (view.kind !== 'run') return;
    setEvents([]);
    setDetail(null);
    const es = new EventSource(`/api/runs/${view.run_id}/events`);
    es.addEventListener('ev', (m) => {
      const e = JSON.parse((m as MessageEvent).data) as Ev;
      setEvents((prev) => (prev.length && prev[prev.length - 1]!.event_id >= e.event_id ? prev : [...prev, e]));
    });
    return () => es.close();
  }, [view]);

  // Replay: load a saved trace; nothing is executed.
  useEffect(() => {
    if (view.kind !== 'replay') return;
    setDetail(null);
    getJSON<Ev[]>(`/api/replays/${view.name}`).then(setEvents);
  }, [view]);

  // Poll run detail (budget, drafts, artifacts) while viewing a run.
  const runState = detail?.summary.state;
  useEffect(() => {
    if (view.kind !== 'run') return;
    let alive = true;
    const load = () =>
      getJSON<RunDetail>(`/api/runs/${view.run_id}`)
        .then((d) => alive && setDetail(d))
        .catch(() => {});
    load();
    const t = setInterval(load, 700);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [view, events.length]);

  useEffect(() => {
    if (runState && TERMINAL.has(runState)) refreshRuns();
  }, [runState, refreshRuns]);

  useEffect(() => {
    timelineRef.current?.scrollTo({ top: timelineRef.current.scrollHeight, behavior: 'smooth' });
  }, [events.length]);

  const startRun = useCallback(
    async (f = form) => {
      try {
        const body = f.mode === 'live' ? { mode: 'live', fault: f.fault, seed: f.seed, changes: f.changes } : { mode: 'scenario', scenario: f.scenario, seed: f.seed, changes: f.changes };
        const r = await post<{ run_id: string }>('/api/runs', body);
        await refreshRuns();
        setView({ kind: 'run', run_id: r.run_id });
      } catch (e) {
        setToast({ tone: 'red', text: String((e as Error).message) });
      }
    },
    [form, refreshRuns],
  );

  // Unattended demo trigger: /?autostart=live&fault=ci_stuck[&delay=ms] (starts once on load, no input needed).
  useEffect(() => {
    if (!session || autostarted.current) return;
    const q = new URLSearchParams(location.search);
    const mode = q.get('autostart');
    if (mode !== 'live' && mode !== 'scenario') return;
    autostarted.current = true;
    const f = { ...form, mode: mode as 'live' | 'scenario', fault: q.get('fault') ?? form.fault, scenario: q.get('scenario') ?? form.scenario, seed: Number(q.get('seed') ?? form.seed), changes: Number(q.get('changes') ?? form.changes) };
    setForm(f);
    setTimeout(() => startRun(f), Math.min(30_000, Number(q.get('delay') ?? 1200)));
  }, [session, form, startRun]);

  const stopAll = async () => {
    setStopping(true);
    try {
      const r = await post<{ confirmed: boolean; receipts: { run_id: string; accepted: boolean }[]; at: string }>('/api/stop-all');
      const n = r.receipts.filter((x) => x.accepted).length;
      setToast(r.confirmed ? { tone: 'red', text: `STOP ALL confirmed by backend · ${n} run(s) killed and persisted` } : { tone: 'orange', text: 'STOP ALL sent but backend still reports active runs' });
      refreshRuns();
    } catch (e) {
      setToast({ tone: 'red', text: `STOP ALL failed: ${(e as Error).message}` });
    } finally {
      setStopping(false);
    }
  };

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const d = useMemo(() => derive(events), [events]);
  const started = d.started;
  const contract = detail?.contract ?? started?.data.contract;
  const mode = view.kind === 'replay' ? 'replay' : (detail?.summary.mode ?? started?.data.mode);
  const live = mode === 'live';
  const state = view.kind === 'replay' ? (d.finished?.data.state ?? '—') : (detail?.summary.state ?? '—');
  const startMs = started?.ts_ms;
  const endMs = d.finished?.ts_ms ?? (detail?.summary.ended_ms ?? undefined);
  const elapsed = startMs ? ((endMs ?? (view.kind === 'replay' ? startMs : now)) - startMs) / 1000 : 0;
  const lim = session?.limits;
  const b = detail?.budget;
  const finishedUsage = d.finished?.data.usage;
  const modelUsed = b?.model_calls_used ?? finishedUsage?.model_calls ?? events.filter((e) => e.type === 'MODEL_CALL_STARTED').length;
  const toolUsed = b?.tool_attempts_used ?? finishedUsage?.tool_attempts ?? 0;
  const activeRun = runs.find((r) => !TERMINAL.has(r.state));

  const phase = d.completed
    ? { tone: 'green', text: 'Draft verified' }
    : d.killed
      ? { tone: 'red', text: 'Stopped (killed)' }
      : d.halted
        ? { tone: 'red', text: 'Halted' }
        : d.recovery
          ? { tone: 'teal', text: 'Recovery in progress' }
          : d.revoked
            ? { tone: 'orange', text: 'Worker revoked' }
            : d.maxRepeat && d.maxRepeat.count >= 2
              ? { tone: 'orange', text: `Stalling · ${d.maxRepeat.tool} ×${d.maxRepeat.count}` }
              : started
                ? { tone: 'blue', text: 'Working' }
                : { tone: 'dim', text: 'Idle' };

  const rows = events
    .filter((e) => showAll || !['TOOL_STARTED', 'MODEL_CALL_STARTED', 'VERIFICATION_STARTED'].includes(e.type))
    .map((e) => ({ e, r: describe(e, d.repeats.get(e.event_id)) }))
    .filter((x) => x.r);

  const openArtifact = async (name: string) => {
    if (view.kind !== 'run') return;
    setModal({ title: name, body: await getText(`/api/runs/${view.run_id}/artifacts/${name}`) });
  };

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <img src="/lasso.svg" alt="" width={28} height={28} />
          <div>
            <div className="brand-name">LoopLasso</div>
            <div className="brand-tag">Stop the spiral. Finish the job.</div>
          </div>
        </div>
        <div className="top-task">
          <div className="muted small">Task</div>
          <div>Prepare release draft from Git · PR · CI</div>
        </div>
        <div className="top-mode">
          {mode === 'replay' ? (
            <span className="badge badge-dim">REPLAY · read-only · no side effects</span>
          ) : live ? (
            <span className="badge badge-blue">LIVE · {detail?.summary.policy.replace('live:', '') ?? started?.data.provider?.model}</span>
          ) : mode ? (
            <span className="badge badge-dim">SCENARIO · simulated model decisions</span>
          ) : null}
          {contract ? <span className="badge badge-dim">Sandbox / Fixture-backed evidence</span> : null}
        </div>
        <div className="top-rev">
          <div className="muted small">Target</div>
          <div className="mono">{contract ? `${contract.repo_id} @ ${short(contract.head_rev)}` : '—'}</div>
        </div>
        <div className="top-meters">
          {lim ? (
            <>
              <Meter label="Model calls" used={modelUsed} max={lim.modelCalls} reserve={lim.recoveryReserve.modelCalls} />
              <Meter label="Tool attempts" used={toolUsed} max={lim.toolAttempts} reserve={lim.recoveryReserve.toolAttempts} />
            </>
          ) : null}
        </div>
        <div className="top-time">
          <div className="muted small">Elapsed</div>
          <div className="mono big">{elapsed.toFixed(1)}s</div>
        </div>
        <button className="stop-all" onClick={stopAll} disabled={stopping} title="Kill every run: cancels pending model and tool calls, persists KILLED">
          {stopping ? 'STOPPING…' : 'STOP ALL'}
        </button>
      </header>

      <div className={`phase phase-${phase.tone}`}>
        <span className="phase-dot" />
        <span className="phase-text">{phase.text}</span>
        <span className="phase-state">
          state <StateBadge state={state} /> · epoch {detail?.summary.epoch ?? events.at(-1)?.epoch ?? '—'}
        </span>
      </div>

      <main className="grid">
        {/* LEFT: contract, progress, artifacts */}
        <section className="panel">
          <h2>Task Contract</h2>
          {contract ? (
            <div className="kv">
              <div>
                <span>repo</span>
                <span className="mono">{contract.repo_id}</span>
              </div>
              <div>
                <span>range</span>
                <span className="mono">
                  {short(contract.base_rev, 8)} → {short(contract.head_rev, 8)}
                </span>
              </div>
              <div>
                <span>release key</span>
                <span className="mono small">{contract.release_key}</span>
              </div>
              <div>
                <span>deadline</span>
                <span className="mono">{lim ? `${lim.deadlineMs / 1000}s` : ''}</span>
              </div>
              <div>
                <span>sha256</span>
                <span className="mono small">{short(detail?.contract_sha256 ?? started?.data.contract_sha256, 16)}</span>
              </div>
              <div className="muted small">frozen at start · workers cannot modify it</div>
            </div>
          ) : (
            <div className="muted">No run selected</div>
          )}

          <h3>Changes {contract ? `${d.fetched.size}/${contract.required_change_ids.length}` : ''}</h3>
          <ul className="checklist">
            {(contract?.required_change_ids ?? []).map((id: string) => (
              <li key={id} className={d.fetched.has(id) ? 'ok' : ''}>
                <span className="tick">{d.fetched.has(id) ? '✓' : '○'}</span> <span className="mono">{id}</span>
              </li>
            ))}
          </ul>

          <h3>CI evidence (head)</h3>
          <ul className="checklist">
            {(contract?.ci?.required_jobs ?? ['build', 'test', 'lint']).map((j: string) => (
              <li key={j} className={d.verifiedJobs.has(j) ? 'ok' : ''}>
                <span className="tick">{d.verifiedJobs.has(j) ? '✓' : '○'}</span> {j} <span className="muted small">{d.verifiedJobs.has(j) ? 'signature verified' : 'unverified'}</span>
              </li>
            ))}
          </ul>

          <h3>Required artifacts</h3>
          <ul className="checklist">
            {['release-notes.md', 'manifest.json', 'db:release_draft', 'verification.json'].map((a) => {
              const ok = a === 'db:release_draft' ? (detail?.drafts.length ?? 0) > 0 || !!d.draft : (detail?.artifacts ?? []).includes(a);
              return (
                <li key={a} className={ok ? 'ok' : ''}>
                  <span className="tick">{ok ? '✓' : '○'}</span> <span className="mono small">{a}</span>
                </li>
              );
            })}
          </ul>
        </section>

        {/* CENTER: timeline */}
        <section className="panel timeline-panel">
          <div className="timeline-head">
            <h2>Timeline</h2>
            <label className="small muted">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> show all events
            </label>
          </div>
          <div className="timeline" ref={timelineRef}>
            {rows.length === 0 ? <div className="muted empty">Start a run to see tool calls, interventions and verification here.</div> : null}
            {rows.map(({ e, r }) => (
              <div key={e.event_id} className={`row tone-${r!.tone} ${r!.big ? 'row-big' : ''}`}>
                {r!.big ? <div className="row-banner">{r!.big}</div> : null}
                <div className="row-main">
                  <span className="row-time mono">{startMs ? `+${((e.ts_ms - startMs) / 1000).toFixed(2)}s` : ''}</span>
                  <span className="row-epoch mono">e{e.epoch}</span>
                  <span className="row-title">{r!.title}</span>
                </div>
                {r!.detail ? <div className="row-detail">{r!.detail}</div> : null}
              </div>
            ))}
          </div>
        </section>

        {/* RIGHT: worker, usage, outputs, verification */}
        <section className="panel">
          <h2>Current worker</h2>
          {d.worker ? (
            <div className={`worker worker-${d.worker.status}`}>
              <div className="worker-line">
                <span className="badge badge-dim">{d.worker.role}</span> <span className="mono">epoch {d.worker.epoch}</span>{' '}
                <span className={`badge ${d.worker.status === 'active' ? 'badge-blue' : d.worker.status === 'done' ? 'badge-green' : 'badge-red'}`}>{d.worker.status}</span>
              </div>
              <div className="mono small muted">{d.worker.session}</div>
              <div className="small">tools: {d.worker.tools.join(', ')}</div>
            </div>
          ) : (
            <div className="muted">—</div>
          )}

          <h3>Usage</h3>
          {b ? (
            <div className="kv">
              <div>
                <span>model calls</span>
                <span className="mono">{b.model_calls_used}</span>
              </div>
              <div>
                <span>tool attempts</span>
                <span className="mono">{b.tool_attempts_used}</span>
              </div>
              <div>
                <span>tokens in / out</span>
                <span className="mono">{live ? `${b.tokens_in} / ${b.tokens_out}` : 'n/a (scripted)'}</span>
              </div>
              {b.usage_unknown_calls ? (
                <div>
                  <span>usage not reported</span>
                  <span className="mono">
                    {b.usage_unknown_calls} call(s), charged {b.tokens_charged_unknown} tok
                  </span>
                </div>
              ) : null}
              <div>
                <span>est. cost</span>
                <span className="mono">{live ? `$${b.cost_usd_est.toFixed(5)}` : 'n/a'}</span>
              </div>
              <div className="muted small">estimate = reported tokens × checked list price</div>
            </div>
          ) : finishedUsage ? (
            <div className="kv">
              <div>
                <span>model calls</span>
                <span className="mono">{finishedUsage.model_calls}</span>
              </div>
              <div>
                <span>tool attempts</span>
                <span className="mono">{finishedUsage.tool_attempts}</span>
              </div>
              <div>
                <span>tokens in / out</span>
                <span className="mono">
                  {finishedUsage.tokens_in} / {finishedUsage.tokens_out}
                </span>
              </div>
            </div>
          ) : (
            <div className="muted">—</div>
          )}

          <h3>Draft & artifacts</h3>
          {detail?.drafts.length ? (
            detail.drafts.map((dr) => (
              <div key={dr.draft_id} className="small">
                <span className="mono">{dr.draft_id}</span> · {dr.status} · {dr.published ? 'PUBLISHED' : 'unpublished'}
              </div>
            ))
          ) : (
            <div className="muted small">{d.draft ? d.draft.data.draft_id : 'no draft'}</div>
          )}
          <div className="artifact-list">
            {(detail?.artifacts ?? []).map((a) => (
              <button key={a} className="btn btn-link" onClick={() => openArtifact(a)}>
                {a}
              </button>
            ))}
          </div>

          <h3>Verification</h3>
          {d.verification ? (
            <ul className="checklist">
              {(d.verification.data.checks ?? []).map((c: any) => (
                <li key={c.id} className={c.pass ? 'ok' : 'bad'} title={c.detail}>
                  <span className="tick">{c.pass ? '✓' : '✗'}</span> <span className="small">{c.id}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="muted small">not run yet</div>
          )}
          <div className="muted small">Structural checks only; does not prove prose quality or production release safety.</div>
        </section>
      </main>

      <footer className="bottom">
        <div className="launch">
          <select value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as 'live' | 'scenario' })}>
            <option value="live" disabled={!session?.live_available}>
              Live (Gemini){session?.live_available ? '' : ' — no API key'}
            </option>
            <option value="scenario">Scenario (simulated decisions)</option>
          </select>
          {form.mode === 'scenario' ? (
            <select value={form.scenario} onChange={(e) => setForm({ ...form, scenario: e.target.value })}>
              {session?.scenarios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id} — {s.title}
                </option>
              ))}
            </select>
          ) : (
            <select value={form.fault} onChange={(e) => setForm({ ...form, fault: e.target.value })}>
              {Object.keys(session?.faults ?? {}).map((f) => (
                <option key={f} value={f}>
                  fault: {f}
                </option>
              ))}
            </select>
          )}
          <label className="small">
            seed <input type="number" value={form.seed} onChange={(e) => setForm({ ...form, seed: Number(e.target.value) })} />
          </label>
          <label className="small">
            changes <input type="number" min={1} max={40} value={form.changes} onChange={(e) => setForm({ ...form, changes: Number(e.target.value) })} />
          </label>
          <button className="btn btn-primary" onClick={() => startRun()} disabled={!!activeRun}>
            Start run
          </button>
          {activeRun && view.kind === 'run' && activeRun.run_id === view.run_id ? null : null}
        </div>
        <div className="history">
          <select
            value={view.kind === 'run' ? `run:${view.run_id}` : view.kind === 'replay' ? `replay:${view.name}` : ''}
            onChange={(e) => {
              const [k, ...rest] = e.target.value.split(':');
              const v = rest.join(':');
              setView(k === 'run' ? { kind: 'run', run_id: v } : { kind: 'replay', name: v });
            }}
          >
            <option value="" disabled>
              select run / replay
            </option>
            <optgroup label="Runs (this machine)">
              {runs.map((r) => (
                <option key={r.run_id} value={`run:${r.run_id}`}>
                  {r.run_id.slice(4)} · {r.label ?? r.mode} · {r.state}
                </option>
              ))}
            </optgroup>
            <optgroup label="Replays (traces/, read-only)">
              {replays.map((r) => (
                <option key={r.name} value={`replay:${r.name}`}>
                  {r.name} · {r.final_state}
                </option>
              ))}
            </optgroup>
          </select>
        </div>
      </footer>

      {toast ? <div className={`toast tone-${toast.tone}`}>{toast.text}</div> : null}
      {modal ? <Modal title={modal.title} body={modal.body} onClose={() => setModal(null)} /> : null}
    </div>
  );
}

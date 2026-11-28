import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Canonical JSON: sorted keys, no whitespace. Used for every hash and signature. */
export function canonical(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortDeep(x);
    }
    return out;
  }
  return v;
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hmac(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export function randomId(prefix: string, bytes = 6): string {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

export function newRunId(): string {
  const d = new Date();
  const stamp = d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `run_${stamp}_${randomBytes(3).toString('hex')}`;
}

/** Deterministic PRNG (mulberry32) so fixtures are reproducible from a seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(signal?: AbortSignal): Error {
  const e = new Error(`aborted: ${String(signal?.reason ?? 'cancelled')}`);
  e.name = 'AbortError';
  return e;
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message));
}

/** Truncate untrusted text for display / model input. */
export function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + `…[+${s.length - n} chars]`;
}

// ---------------------------------------------------------------------------
// Secret redaction. Every string that leaves the process boundary (trace, UI,
// model input, artifacts) passes through redact(). Known secret values from the
// environment are replaced verbatim; common key shapes are masked by pattern.
// ---------------------------------------------------------------------------
const SECRET_ENV_NAMES = /(KEY|TOKEN|SECRET|PASSWORD|CANARY)/i;
const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_\-]{30,}/g, // Google API keys
  /sk-[A-Za-z0-9_\-]{20,}/g, // OpenAI / Anthropic style
  /gh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /LL_CANARY_[A-Za-z0-9]+/g, // LoopLasso leak canary
];

let knownSecrets: string[] | null = null;
function secretsFromEnv(): string[] {
  if (knownSecrets) return knownSecrets;
  knownSecrets = Object.entries(process.env)
    .filter(([k, v]) => SECRET_ENV_NAMES.test(k) && typeof v === 'string' && v.length >= 8)
    .map(([, v]) => v as string);
  return knownSecrets;
}
export function resetSecretCache(): void {
  knownSecrets = null;
}

export function redact(s: string): string {
  let out = s;
  for (const v of secretsFromEnv()) out = out.split(v).join('[REDACTED]');
  for (const p of SECRET_PATTERNS) out = out.replace(p, '[REDACTED]');
  return out;
}

export function redactDeep<T>(v: T): T {
  if (typeof v === 'string') return redact(v) as T;
  if (Array.isArray(v)) return v.map(redactDeep) as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = redactDeep(x);
    return out as T;
  }
  return v;
}

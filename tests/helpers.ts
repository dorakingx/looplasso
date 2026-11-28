import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type App } from '../src/core/app.js';
import { ScriptedProvider, type Policy } from '../src/core/providers/scripted.js';
import type { ModelProvider, ModelTurnRequest } from '../src/core/broker.js';
import type { StartOptions } from '../src/core/supervisor.js';
import { FAULT_PRESETS } from '../src/core/scenarios.js';
import type { EventRow } from '../src/core/store.js';

export interface TestApp extends App {
  dir: string;
  requests: ModelTurnRequest[];
}

export function makeApp(opts: { dir?: string; provider?: (o: StartOptions) => ModelProvider } = {}): TestApp {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'looplasso-test-'));
  const requests: ModelTurnRequest[] = [];
  const app = createApp({
    dbPath: join(dir, 'test.db'),
    artifactsDir: join(dir, 'artifacts'),
    providerOverride: (o) => {
      const inner = opts.provider ? opts.provider(o) : new ScriptedProvider(o.policy ?? 'diligent');
      // Record every request that reaches a provider (for leak checks).
      return {
        kind: inner.kind,
        name: inner.name,
        model: inner.model,
        turn: (req, signal) => {
          requests.push(JSON.parse(JSON.stringify(req)));
          return inner.turn(req, signal);
        },
      };
    },
  });
  return { ...app, dir, requests };
}

export function start(app: App, policy: Policy, fault: string, extra: Partial<StartOptions> = {}): string {
  return app.supervisor.start({ mode: 'scenario', seed: 7, changeCount: 5, faults: FAULT_PRESETS[fault]!.faults, policy, label: `test:${fault}`, ...extra });
}

export function types(app: App, run_id: string): string[] {
  return app.store.events(run_id).map((e) => e.type);
}

export function eventsOf(app: App, run_id: string, type: string): EventRow[] {
  return app.store.events(run_id).filter((e) => e.type === type);
}

export function waitForEvent(app: App, run_id: string, type: string, timeoutMs = 15_000): Promise<EventRow> {
  const existing = eventsOf(app, run_id, type)[0];
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      app.store.off('event', on);
      reject(new Error(`timeout waiting for ${type}`));
    }, timeoutMs);
    const on = (e: EventRow) => {
      if (e.run_id === run_id && e.type === type) {
        clearTimeout(t);
        app.store.off('event', on);
        resolve(e);
      }
    };
    app.store.on('event', on);
  });
}

/** Composition root shared by the HTTP server, CLI and tests. */
import { join } from 'node:path';
import { Store } from './store.js';
import { Runtime } from './runtime.js';
import { Supervisor, type StartOptions } from './supervisor.js';
import { ScriptedProvider } from './providers/scripted.js';
import { GeminiProvider } from './providers/gemini.js';
import type { ModelProvider } from './broker.js';
import { DEFAULT_MODEL } from './config.js';

export interface App {
  store: Store;
  rt: Runtime;
  supervisor: Supervisor;
  liveAvailable: boolean;
  model: string;
}

export function createApp(opts: { dataDir?: string; artifactsDir?: string; dbPath?: string; providerOverride?: (o: StartOptions) => ModelProvider } = {}): App {
  const dataDir = opts.dataDir ?? process.env.LL_DATA_DIR ?? join(process.cwd(), 'data');
  const store = new Store({ dbPath: opts.dbPath ?? join(dataDir, 'looplasso.db'), artifactsDir: opts.artifactsDir ?? join(process.cwd(), 'artifacts') });
  const rt = new Runtime(store);
  const apiKey = process.env.GEMINI_API_KEY;
  const model = DEFAULT_MODEL;
  const factory =
    opts.providerOverride ??
    ((o: StartOptions): ModelProvider => {
      if (o.mode === 'live') {
        if (!apiKey) throw new Error('LIVE_UNAVAILABLE: set GEMINI_API_KEY in .env to use Live mode');
        return new GeminiProvider(apiKey, model);
      }
      return new ScriptedProvider(o.policy ?? 'diligent');
    });
  const supervisor = new Supervisor(rt, factory);
  return { store, rt, supervisor, liveAvailable: !!apiKey, model };
}

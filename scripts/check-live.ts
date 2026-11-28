/**
 * Live readiness check: confirms the key works and the configured model exists,
 * using one tiny function-calling request. Prints token usage; never prints the key.
 *   npm run check:live
 */
import { existsSync } from 'node:fs';
import { GoogleGenAI, FunctionCallingConfigMode } from '@google/genai';

if (existsSync('.env')) process.loadEnvFile('.env');
const key = process.env.GEMINI_API_KEY;
const model = process.env.LL_GEMINI_MODEL || 'gemini-3.5-flash-lite';
if (!key) {
  console.log('GEMINI_API_KEY not set — Live mode unavailable. Scenario and Replay still work.');
  process.exit(1);
}
const ai = new GoogleGenAI({ apiKey: key, httpOptions: { timeout: 30_000, retryOptions: { attempts: 1 } } });
try {
  const pager = await ai.models.list({ config: { pageSize: 200 } });
  const names: string[] = [];
  for await (const m of pager) if (m.name) names.push(m.name.replace('models/', ''));
  const flash = names.filter((n) => /flash/.test(n) && !/tts|image|audio|live|embedding/.test(n));
  console.log(`models visible: ${names.length}; flash text models: ${flash.slice(0, 12).join(', ')}`);
  console.log(`configured model "${model}" ${names.includes(model) ? 'is available' : 'NOT in list'}`);
  const tts = names.filter((n) => /tts/.test(n));
  console.log(`tts models: ${tts.join(', ') || 'none'}`);
} catch (e) {
  console.log(`model list failed: ${String((e as Error).message).slice(0, 200)}`);
}
const t0 = Date.now();
const r = await ai.models.generateContent({
  model,
  contents: 'Call ping with value 42.',
  config: {
    tools: [{ functionDeclarations: [{ name: 'ping', parametersJsonSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] } }] }],
    toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
    maxOutputTokens: 256,
  },
});
console.log(`function call: ${JSON.stringify(r.functionCalls)}  usage: ${JSON.stringify(r.usageMetadata)}  ${Date.now() - t0} ms`);

/**
 * Narration with Gemini TTS (Interactions API). Reads media/script.json:
 *   { "voice": "Charon", "style": "...", "segments": [{ "id": "s01", "text": "..." }] }
 * Writes media/audio/<id>.wav (24 kHz mono 16-bit) and media/audio/durations.json.
 * Skips segments whose text has not changed since the last run (hash cache).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';

if (existsSync('.env')) process.loadEnvFile('.env');
const key = process.env.GEMINI_API_KEY;
if (!key) {
  console.error('GEMINI_API_KEY not set');
  process.exit(1);
}
const model = process.env.LL_TTS_MODEL ?? 'gemini-3.8-flash-tts';
const script = JSON.parse(readFileSync('media/script.json', 'utf8')) as { voice: string; style: string; segments: { id: string; text: string; style?: string }[] };
mkdirSync('media/audio', { recursive: true });
const cachePath = 'media/audio/cache.json';
const cache: Record<string, string> = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {};
const ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta', retryOptions: { attempts: 1 }, timeout: 90_000 } });
const durations: Record<string, number> = {};
let usage = { input: 0, output: 0 };

for (const seg of script.segments) {
  const style = seg.style ?? script.style;
  const h = createHash('sha256').update(`${model}|${script.voice}|${style}|${seg.text}`).digest('hex');
  const out = `media/audio/${seg.id}.wav`;
  if (cache[seg.id] !== h || !existsSync(out)) {
    for (let attempt = 0; ; attempt++) {
      try {
        const it = (await (ai as unknown as { interactions: { create: (x: unknown) => Promise<any> } }).interactions.create({
          model,
          input: [{ type: 'user_input', content: [{ type: 'text', text: seg.text, annotations: [{ type: 'speech_metadata', style }] }] }],
          response_format: { type: 'audio' },
          generation_config: { speech_config: [{ voice: script.voice }] },
        })) as { output_audio?: { data: string }; usage?: { total_input_tokens?: number; total_output_tokens?: number } };
        if (!it.output_audio?.data) throw new Error('no audio returned');
        writeFileSync(out, Buffer.from(it.output_audio.data, 'base64'));
        usage = { input: usage.input + (it.usage?.total_input_tokens ?? 0), output: usage.output + (it.usage?.total_output_tokens ?? 0) };
        cache[seg.id] = h;
        writeFileSync(cachePath, JSON.stringify(cache, null, 2));
        break;
      } catch (e) {
        const msg = String((e as Error).message).replace(/AIza[0-9A-Za-z_-]+/g, '[R]');
        const m = /retry in ([\d.]+)s/i.exec(msg);
        if (attempt >= 3) throw new Error(`TTS failed for ${seg.id}: ${msg.slice(0, 300)}`);
        const wait = m ? Math.ceil(Number(m[1]) * 1000) + 500 : 5000;
        console.log(`  ${seg.id}: retry in ${wait} ms (${msg.slice(0, 80)})`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  const d = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString().trim());
  durations[seg.id] = d;
  console.log(`${seg.id}  ${d.toFixed(2)}s  ${seg.text.slice(0, 70)}`);
}
writeFileSync('media/audio/durations.json', JSON.stringify({ model, voice: script.voice, durations, usage_this_run: usage }, null, 2));
console.log(`total ${Object.values(durations).reduce((a, b) => a + b, 0).toFixed(1)}s · tokens this run in/out ${usage.input}/${usage.output}`);

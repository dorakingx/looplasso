/**
 * Unattended screen capture of the demo (headless Chrome, CDP screencast frames).
 * The server must already be running on 127.0.0.1:8787.
 *
 *   tsx scripts/record-demo.ts --part main   # Live run with the CI fault, Start → verified, no input during the run
 *   tsx scripts/record-demo.ts --part kill   # separate run: STOP ALL clicked during a delayed write
 *   tsx scripts/record-demo.ts --part card --file media/cards/title.html --seconds 8
 *
 * Output: media/raw/<part>/frames/*.jpg + frames.txt (ffmpeg concat list) + meta.json.
 */
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, type Page } from 'playwright-core';

const { values } = parseArgs({
  options: {
    part: { type: 'string', default: 'main' },
    seed: { type: 'string', default: '7' },
    fault: { type: 'string', default: 'ci_stuck' },
    file: { type: 'string' },
    seconds: { type: 'string', default: '6' },
    delay: { type: 'string', default: '1200' },
    'post-wait': { type: 'string', default: '2500' },
    'walk-step': { type: 'string', default: '650' },
    'modal-ms': { type: 'string', default: '5000' },
    chrome: { type: 'string', default: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  },
});
const BASE = 'http://127.0.0.1:8787';
const part = values.part;
const outDir = resolve('media/raw', part === 'card' ? `card-${(values.file ?? 'x').split('/').pop()!.replace('.html', '')}` : part);
if (existsSync(outDir)) rmSync(outDir, { recursive: true });
mkdirSync(join(outDir, 'frames'), { recursive: true });

const browser = await chromium.launch({ executablePath: values.chrome, headless: true, args: ['--hide-scrollbars', '--force-color-profile=srgb'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark' });
const page = await ctx.newPage();
const frames: { file: string; t: number }[] = [];
const cdp = await ctx.newCDPSession(page);
let n = 0;
cdp.on('Page.screencastFrame', async (f: { data: string; sessionId: number; metadata: { timestamp?: number } }) => {
  const file = `f${String(n++).padStart(5, '0')}.jpg`;
  writeFileSync(join(outDir, 'frames', file), Buffer.from(f.data, 'base64'));
  frames.push({ file, t: (f.metadata.timestamp ?? Date.now() / 1000) * 1000 });
  await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
});

async function api<T>(path: string): Promise<T> {
  const r = await fetch(BASE + path);
  return r.json() as Promise<T>;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function latestRun(): Promise<{ run_id: string; state: string } | undefined> {
  return (await api<{ run_id: string; state: string }[]>('/api/runs'))[0];
}
async function waitTerminal(run_id: string, timeoutMs = 170_000): Promise<string> {
  const t0 = Date.now();
  for (;;) {
    const r = (await api<{ run_id: string; state: string }[]>('/api/runs')).find((x) => x.run_id === run_id);
    if (r && ['COMPLETED', 'HALTED', 'KILLED'].includes(r.state)) return r.state;
    if (Date.now() - t0 > timeoutMs) return r?.state ?? 'UNKNOWN';
    await sleep(300);
  }
}
async function scrollTimeline(p: Page, to: 'top' | 'bottom', steps = 12, pause = 180) {
  for (let i = 0; i < steps; i++) {
    await p.evaluate(([dir]) => {
      const el = document.querySelector('.timeline');
      if (el) el.scrollBy({ top: dir === 'top' ? -260 : 260, behavior: 'smooth' });
    }, [to]);
    await sleep(pause);
  }
}

const marks: Record<string, number> = {};
const mark = (k: string) => (marks[k] = Date.now());
const meta: Record<string, unknown> = { part };
if (part !== 'card') await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1440, maxHeight: 900, everyNthFrame: 1 });

if (part === 'card') {
  // Static card: one full-resolution screenshot held for --seconds.
  await page.goto('file://' + resolve(values.file!));
  await sleep(600);
  mark('card_start');
  const t = Date.now();
  await page.screenshot({ path: join(outDir, 'frames', 'card.jpg'), type: 'jpeg', quality: 95 });
  frames.push({ file: 'card.jpg', t });
  await sleep(Number(values.seconds) * 1000);
} else {
  const before = (await latestRun())?.run_id;
  const url =
    part === 'main'
      ? `${BASE}/?autostart=live&fault=${values.fault}&seed=${values.seed}&delay=${values.delay}`
      : `${BASE}/?autostart=live&fault=slow_save&seed=${values.seed}&delay=${values.delay}`;
  mark('page_open');
  await page.goto(url);
  // Wait for the autostarted run to appear (the page starts it ~1.2 s after load).
  let run_id = '';
  for (let i = 0; i < 160 && !run_id; i++) {
    const r = await latestRun();
    if (r && r.run_id !== before) run_id = r.run_id;
    else await sleep(250);
  }
  meta.run_id = run_id;
  mark('run_seen');

  if (part === 'kill') {
    // Wait until the delayed write is in flight, then press STOP ALL (scripted click for the recording).
    await page.waitForSelector('text=Write delayed', { timeout: 150_000 });
    mark('write_delayed_seen');
    await sleep(700);
    mark('stop_click');
    await page.click('button.stop-all');
    await page.waitForSelector('text=STOP ALL confirmed', { timeout: 10_000 }).catch(() => {});
    mark('stop_confirmed');
    meta.final_state = await waitTerminal(run_id, 20_000);
    await sleep(4500); // the 3 s delayed write reaches its commit guard
    mark('after_guard');
    await scrollTimeline(page, 'bottom', 4);
    await sleep(2500);
    // Reload: state is read back from the backend, still KILLED, nothing resumed.
    mark('reload');
    await page.reload();
    await sleep(3500);
    await scrollTimeline(page, 'bottom', 6);
    await sleep(2500);
  } else {
    meta.final_state = await waitTerminal(run_id);
    mark('run_terminal');
    await sleep(Number(values['post-wait']));
    // Post-run walkthrough (the run itself was not touched).
    await scrollTimeline(page, 'top', 14, 120);
    await sleep(1200);
    mark('walk_start');
    await scrollTimeline(page, 'bottom', 18, Number(values['walk-step']));
    mark('walk_end');
    await sleep(1500);
    const notesBtn = page.locator('button.btn-link', { hasText: 'release-notes.md' });
    if (await notesBtn.count()) {
      mark('notes_open');
      await notesBtn.first().click();
      await sleep(Number(values['modal-ms']));
      await page.locator('.modal-head .btn').click();
      await sleep(800);
    }
    const verBtn = page.locator('button.btn-link', { hasText: 'verification.json' });
    if (await verBtn.count()) {
      mark('verification_open');
      await verBtn.first().click();
      await sleep(Number(values['modal-ms']));
      await page.locator('.modal-head .btn').click();
      await sleep(1500);
    }
  }
}

if (part !== 'card') await cdp.send('Page.stopScreencast');
mark('end');
await sleep(300);
await browser.close();

// ffmpeg concat list with per-frame durations (frames arrive only when pixels change).
const lines: string[] = [];
for (let i = 0; i < frames.length; i++) {
  const cur = frames[i]!;
  const next = frames[i + 1]?.t ?? marks.end!;
  lines.push(`file 'frames/${cur.file}'`);
  lines.push(`duration ${Math.max(0.001, (next - cur.t) / 1000).toFixed(3)}`);
}
if (frames.length) lines.push(`file 'frames/${frames.at(-1)!.file}'`);
writeFileSync(join(outDir, 'frames.txt'), lines.join('\n') + '\n');
meta.first_frame_ms = frames[0]?.t;
meta.marks = Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, v - (frames[0]?.t ?? v)]));
meta.frames = frames.length;
meta.duration_s = frames.length ? (marks.end! - frames[0]!.t) / 1000 : 0;
writeFileSync(join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
console.log(JSON.stringify(meta));

#!/usr/bin/env python3
"""Assemble the demo video from recorded segments, Gemini TTS narration and captions.

Input: media/timeline.json
  {"segments": [
     {"name": "title", "src": "media/raw/card-title", "narration": [{"id": "s01", "at": 0.5}], "min": 6, "pad_end": 0.6},
     {"name": "main",  "src": "media/raw/main", "narration": [{"id": "s02", "at": 1.0}, ...], "label": "LIVE · gemini-3.5-flash-lite · unattended · real time"}
  ]}
Narration text comes from media/script.json; audio from media/audio/<id>.wav.
Output: media/out/looplasso-demo.mp4, media/out/looplasso-demo.srt
No frames are dropped or reordered inside a segment; a segment may only be extended
by holding its last frame (tpad) so narration can finish.
"""
import json, os, re, subprocess, textwrap
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
W, H, FPS = 1440, 900, 30
BAND = 140  # caption/label band below the screen recording
CH = H + BAND
OUT = 'media/out'
os.makedirs(OUT, exist_ok=True)
os.makedirs('media/build', exist_ok=True)

timeline = json.load(open('media/timeline.json'))
script = {s['id']: s for s in json.load(open('media/script.json'))['segments']}


def dur(path):
    return float(subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path]).decode().strip())


def run(cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


FONT = '/System/Library/Fonts/HelveticaNeue.ttc'


def font(size, bold=False):
    try:
        return ImageFont.truetype(FONT, size, index=1 if bold else 0)
    except Exception:
        return ImageFont.load_default()


def caption_png(text, path):
    img = Image.new('RGBA', (W, 100), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    f = font(30)
    lines = textwrap.wrap(text, 78)[:2]
    widths = [d.textlength(l, font=f) for l in lines]
    bw = int(max(widths) + 48)
    bh = 44 * len(lines) + 22
    x0 = (W - bw) // 2
    y0 = (100 - bh) // 2
    d.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=12, fill=(22, 30, 50, 255))
    for i, l in enumerate(lines):
        d.text(((W - widths[i]) / 2, y0 + 12 + i * 44), l, font=f, fill=(240, 244, 252, 255))
    img.save(path)


def label_png(text, path):
    f = font(19, bold=True)
    tmp = ImageDraw.Draw(Image.new('RGBA', (10, 10)))
    tw = tmp.textlength(text, font=f)
    img = Image.new('RGBA', (int(tw + 30), 32), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, tw + 29, 31], radius=8, fill=(242, 181, 68, 255))
    d.text((15, 5), text, font=f, fill=(10, 15, 28, 255))
    img.save(path)


def chunks(text):
    # Split into caption-sized pieces on sentence / clause boundaries.
    parts = re.split(r'(?<=[.!?;:])\s+', text.strip())
    out = []
    for p in parts:
        while len(p) > 150:
            cut = p.rfind(',', 0, 150)
            cut = cut if cut > 60 else p.rfind(' ', 0, 150)
            out.append(p[: cut + 1].strip())
            p = p[cut + 1 :].strip()
        if p:
            out.append(p)
    return out


def srt_time(t):
    ms = int(round(t * 1000))
    return f'{ms // 3600000:02}:{ms % 3600000 // 60000:02}:{ms % 60000 // 1000:02},{ms % 1000:03}'


seg_files, captions, audio_events = [], [], []
t_global = 0.0
for i, seg in enumerate(timeline['segments']):
    src = seg['src']
    raw = f'media/build/seg{i:02}_raw.mp4'
    rec_len = json.load(open(f'{src}/meta.json'))['duration_s']
    run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', f'{src}/frames.txt', '-t', f'{rec_len:.3f}', '-vf', f'fps={FPS},scale={W}:{H}:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', raw])
    vlen = dur(raw)
    narr_end = 0.0
    for n in seg.get('narration', []):
        a = f"media/audio/{n['id']}.wav"
        d = dur(a)
        start = n['at']
        audio_events.append((t_global + start, a))
        # captions: distribute the clip duration over chunks by character count
        cs = chunks(script[n['id']]['text'])
        total = sum(len(c) for c in cs)
        t = start
        for c in cs:
            cd = d * len(c) / total
            captions.append((t_global + t, t_global + t + cd, c))
            t += cd
        narr_end = max(narr_end, start + d)
    target = max(vlen, narr_end + seg.get('pad_end', 0.5), seg.get('min', 0))
    out = f'media/build/seg{i:02}.mp4'
    if target > vlen + 0.02:
        run(['ffmpeg', '-y', '-i', raw, '-vf', f'tpad=stop_mode=clone:stop_duration={target - vlen:.3f}', '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', out])
    else:
        os.replace(raw, out)
    seg['t0'] = t_global
    seg['len'] = dur(out)
    seg_files.append(out)
    t_global += seg['len']
    print(f"{seg['name']:10} video {vlen:6.2f}s narration end {narr_end:6.2f}s -> {seg['len']:6.2f}s (t0 {seg['t0']:.2f})")

# concat video
with open('media/build/concat.txt', 'w') as f:
    for s in seg_files:
        f.write(f"file '{os.path.abspath(s)}'\n")
run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', 'media/build/concat.txt', '-c', 'copy', 'media/build/video.mp4'])
total = dur('media/build/video.mp4')

# narration track
inputs, filters = [], []
for k, (t, a) in enumerate(audio_events):
    inputs += ['-i', a]
    ms = int(t * 1000)
    filters.append(f'[{k}:a]aresample=48000,adelay={ms}|{ms}[a{k}]')
mix = ''.join(f'[a{k}]' for k in range(len(audio_events)))
fc = ';'.join(filters) + f';{mix}amix=inputs={len(audio_events)}:normalize=0,apad,atrim=0:{total:.3f},loudnorm=I=-16:TP=-1.5:LRA=11[aout]'
run(['ffmpeg', '-y', *inputs, '-filter_complex', fc, '-map', '[aout]', '-ac', '2', '-ar', '48000', 'media/build/narration.wav'])

# caption + label overlays
ov_inputs, ov_filters, last = [], [f"[0:v]pad={W}:{CH}:0:0:color=0x05080f[vp]"], 'vp'
idx = 1
for j, (a, b, text) in enumerate(captions):
    p = f'media/build/cap{j:03}.png'
    caption_png(text, p)
    ov_inputs += ['-i', p]
    ov_filters.append(f"[{last}][{idx}:v]overlay=0:{H + 36}:enable='between(t,{a:.3f},{b:.3f})'[v{idx}]")
    last = f'v{idx}'
    idx += 1
for seg in timeline['segments']:
    if not seg.get('label'):
        continue
    p = f"media/build/label_{seg['name']}.png"
    label_png(seg['label'], p)
    ov_inputs += ['-i', p]
    ov_filters.append(f"[{last}][{idx}:v]overlay=24:{H + 4}:enable='between(t,{seg['t0']:.3f},{seg['t0'] + seg['len']:.3f})'[v{idx}]")
    last = f'v{idx}'
    idx += 1
final = f'{OUT}/looplasso-demo.mp4'
run(['ffmpeg', '-y', '-i', 'media/build/video.mp4', *ov_inputs, '-i', 'media/build/narration.wav', '-filter_complex', ';'.join(ov_filters), '-map', f'[{last}]', '-map', f'{idx}:a',
     '-c:v', 'libx264', '-crf', '20', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-shortest', final])

with open(f'{OUT}/looplasso-demo.srt', 'w') as f:
    for j, (a, b, text) in enumerate(captions, 1):
        f.write(f'{j}\n{srt_time(a)} --> {srt_time(b)}\n{text}\n\n')
json.dump({'segments': [{k: v for k, v in s.items() if k in ('name', 't0', 'len', 'label')} for s in timeline['segments']], 'total_s': dur(final)}, open(f'{OUT}/build-report.json', 'w'), indent=2)
print(f'final {final}: {dur(final):.2f}s')

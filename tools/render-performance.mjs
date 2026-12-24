#!/usr/bin/env node
// render-performance.mjs — deterministic 343 performance from an audio file.
//
//   node tools/render-performance.mjs --audio song.mp3 --out perf.webm \
//     --seed 343 --boost 1.3 [--url https://343.casuconsulto.click/embed.html]
//     [--chrome "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
//     [--width 1920] [--height 1080] [--spectrum-secs 40] [--beat-secs 20]
//     [--images dir] [--log perf.json] [--duration secs] [--coverage full|v1]
//     [--dry-run [secs]]
//
// how determinism works: one seed drives everything this script controls —
//   * Math.random inside the engine page is replaced (before any page script
//     runs) with a seeded PRNG, so auto-vj scene/fx choices repeat;
//   * the performance schedule is a pure function of (seed, song duration,
//     parameters), built by buildSchedule() below: every conductor decision
//     is drawn from seeded streams in a fixed order as a function of song
//     time. --dry-run prints that schedule without launching chrome;
//   * the audio file is the only other input: it is actually played, an
//     AnalyserNode reads it, and the frequency bins are fed to the engine
//     as its audio source, so the performance genuinely responds to the song.
// same audio + same seed + same parameters = same performance schedule and
// same auto-vj choices. different seed = different performance of the song.
// honest limit: capture is realtime (canvas.captureStream + MediaRecorder),
// so frame timing can jitter between runs; the decisions repeat, the exact
// frame boundaries may not. no dependencies: node >= 21 (global WebSocket),
// headless chrome driven over CDP.
//
// coverage (default full): v1 only set autovj + spectrum/beat alternation +
// gain perturbation, mouse off — so the beat/generative random pool (27 fx,
// rotate excluded by design) was the whole show: brief default-param flashes,
// no latching, no scenes, no brushes, fixed mosh/speed/stem vols. the full
// conductor additionally rotates, all seeded and logged:
//   * a shuffled deck of all 28 fx envelopes, dealt one trigger at a time
//     (rotate included, deliberately, never in the random beat pool), with
//     occasional latched windows + intensity/decay variation on the ten fx
//     the studio inspector exposes;
//   * the four DSL scene presets, one per song quarter (seeded order),
//     returning to generative auto-vj after each;
//   * all 13 active mouse modes (smear/xray/ripple + 10 brushes) with a
//     seeded synthetic pointer path, clicks, strength/radius/mirror;
//   * reactivity spectrum-weighted with pulse and calm windows;
//   * mosh and speed seeded walks, lfo on with depth/target rotation,
//     ascii palette/color/layout/scatter/tone/cell rotation, fade styles,
//     stem volume walks, solo/mute windows, stem swaps, glitch bursts.
// the engine's own beat/generative fx picks stay engine-random (seeded via
// Math.random) and are not individually logged; the conductor's logged
// actions are the provable coverage floor. --coverage v1 reproduces the
// original v1 behaviour. every run writes a performance log JSON (default
// <out>.performance.json) with each seeded decision and its song time.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

// ---------------------------------------------------------------------------
// schedule builder: pure, seeded, duration-aware. serialized into the page
// (buildSchedule.toString()) and also run directly for --dry-run, so the
// schedule the log proves is the schedule that executed.
// ---------------------------------------------------------------------------
function buildSchedule(seed, duration, opts) {
  const FX_ALL = ['chroma', 'scanlines', 'jpeg', 'dither', 'pixelsort', 'ascii',
    'vhs', 'crt', 'bitcrush', 'slitscan', 'blur', 'channelsmear', 'chromadrift',
    'edges', 'ghostascii', 'grayscale', 'invert', 'lcd', 'mirror', 'moire',
    'noise', 'pixelate', 'rotate', 'rowecho', 'scan', 'sinewarp',
    'blockdisplace', 'bitplane'];
  // the ten fx the studio inspector (select-active-fx) exposes for
  // intensity/decay/latch; the other 18 trigger at envelope defaults
  // (the DSL scenes latch crt/vhs/bitcrush, all in this set anyway).
  const FX_INSPECTOR = FX_ALL.slice(0, 10);
  const MOUSE_MODES = ['smear', 'xray', 'ripple', 'brush-ascii', 'brush-chroma',
    'brush-scanlines', 'brush-jpeg', 'brush-dither', 'brush-pixelsort',
    'brush-vhs', 'brush-crt', 'brush-bitcrush', 'brush-slitscan'];
  const SCENES = [
    { name: 'cyberpunk', dur: 24 }, { name: 'vhs_ghost', dur: 20 },
    { name: 'glitchstorm', dur: 16 }, { name: 'canibus_flow', dur: 30 }];
  const ASCII_PALETTES = ['glitche-70', 'glitche-katakana', 'glitche-math',
    'glitche-blocks', 'glitche-hex', 'glitche-punctuated', 'classic-10',
    'moshe-liturgical', 'moshe-braille', 'glitche-matrix'];
  const D = Math.max(10, duration);
  const actions = [];
  const push = (t, kind, detail) => {
    if (t < D - 0.5) actions.push(Object.assign({ t: +t.toFixed(2), kind }, detail || {}));
  };
  // one seeded stream per lane, so lanes never perturb each other
  const lane = (salt) => {
    let s = (seed ^ salt) >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  };
  const shuffle = (rnd, arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // --- gain perturbation around boost (v1 lane, same stream/order) ---
  {
    const rnd = lane(0x9e3779b9);
    let t = 0;
    while (t < D) {
      push(t, 'gain', { gain: +(opts.boost * (0.92 + rnd() * 0.35)).toFixed(3) });
      t += 12 + rnd() * 12;
    }
  }

  // --- reactivity: spectrum-weighted alternation with beat (v1), plus a
  // seeded pulse window and a calm window in full coverage ---
  {
    const rnd = lane(0x85ebca6b);
    const segments = [];
    let t = 0, mode = 'spectrum';
    while (t < D) {
      const len = (mode === 'spectrum' ? opts.spectrumSecs : opts.beatSecs) * (0.8 + rnd() * 0.4);
      segments.push({ t, mode });
      t += len;
      mode = mode === 'spectrum' ? 'beat' : 'spectrum';
    }
    if (opts.coverage === 'full' && D >= 90) {
      const insert = (at, len, m) => {
        segments.push({ t: at, mode: m }, { t: at + len, mode: 'spectrum' });
      };
      insert(D * (0.30 + rnd() * 0.12), 15 + rnd() * 8, 'pulse');
      insert(D * (0.66 + rnd() * 0.12), 11 + rnd() * 7, 'calm');
      segments.sort((a, b) => a.t - b.t);
    }
    let last = null;
    for (const seg of segments) {
      if (seg.mode !== last) { push(seg.t, 'reactivity', { mode: seg.mode }); last = seg.mode; }
    }
  }

  if (opts.coverage !== 'full') {
    return actions.sort((a, b) => a.t - b.t);
  }

  // --- fx deck: shuffled all-28, dealt one trigger at a time. interval is
  // sized so the deck completes inside the song; reshuffle on exhaustion
  // without repeating the boundary fx. every ~5th inspector fx latches
  // for a seeded window instead of flashing. ---
  {
    const rnd = lane(0xc2b2ae35);
    const interval = clamp(D / 48, 2.5, 5.5);
    // rotate is dealt separately at deliberate seeded moments (below),
    // never as a deck card that might land once or three times by luck
    const DECK = FX_ALL.filter(fx => fx !== 'rotate');
    let deck = shuffle(rnd, DECK);
    let idx = 0, count = 0;
    const latchUntil = {}; // fx -> song time its latch window ends
    for (let t = 3; t < D - 2; t += interval * (0.8 + rnd() * 0.45), count++) {
      if (idx >= deck.length) {
        const lastFx = deck[deck.length - 1];
        deck = shuffle(rnd, DECK);
        if (deck[0] === lastFx) [deck[0], deck[1]] = [deck[1], deck[0]];
        idx = 0;
      }
      const fx = deck[idx++];
      const detail = { fx };
      if (FX_INSPECTOR.includes(fx)) {
        detail.intensity = +(0.55 + rnd() * 0.45).toFixed(2);
        detail.decay = +(1.5 + rnd() * 6).toFixed(1);
      }
      push(t, 'fx-trigger', detail);
      if (FX_INSPECTOR.includes(fx) && rnd() < 0.45 &&
          !(latchUntil[fx] > t)) {
        const hold = 9 + rnd() * 8;
        if (t + hold < D - 3) {
          latchUntil[fx] = t + hold;
          push(t + 0.1, 'fx-latch', { fx, on: true });
          push(t + hold, 'fx-latch', { fx, on: false });
        }
      }
    }
    // deliberate quarter-turns: two seeded moments (three on long songs),
    // each paired with a glitch burst
    const turns = D > 300 ? 3 : 2;
    for (let i = 0; i < turns; i++) {
      const t = D * ((i + 0.5) / turns) + (rnd() - 0.5) * D * 0.12;
      push(t, 'fx-trigger', { fx: 'rotate', deliberate: true });
      push(t, 'burst', { why: 'rotate' });
    }
    push(D - 2.5, 'fx-clear', {});
  }
  // --- scenes: seeded order, one per song quarter, then back to
  // generative. short songs get fewer scenes rather than truncated ones. ---
  {
    const rnd = lane(0x27d4eb2f);
    const order = shuffle(rnd, SCENES);
    const n = clamp(Math.floor(D / 45), 1, 4);
    for (let i = 0; i < n; i++) {
      const scene = order[i];
      const quarter = D / n;
      const latest = Math.max(2, quarter - scene.dur - 3);
      const start = i * quarter + 2 + rnd() * Math.max(0, latest - 2);
      push(start, 'scene', { scene: scene.name, dur: scene.dur });
      push(start, 'burst', { why: 'scene-start' });
      push(start + scene.dur, 'scene-end', { scene: scene.name });
    }
  }

  // --- mouse: every active mode gets a window, seeded order, synthetic
  // lissajous path + clicks. path params ride the window action; the
  // executor moves the pointer continuously inside the window. ---
  {
    const rnd = lane(0x165667b1);
    const modes = shuffle(rnd, MOUSE_MODES);
    const win = clamp(D / modes.length, 8, 20);
    modes.forEach((mode, i) => {
      const start = 2 + i * win;
      if (start >= D - 2) return;
      push(start, 'mouse-mode', {
        mode,
        strength: +(0.7 + rnd() * 0.9).toFixed(2),
        radius: +(0.14 + rnd() * 0.26).toFixed(2),
        mirror: [0, 0, 1, 2, 3][Math.floor(rnd() * 5)],
        path: {
          a: +(1 + rnd() * 2).toFixed(2), b: +(1 + rnd() * 2).toFixed(2),
          phase: +(rnd() * Math.PI * 2).toFixed(2),
          speed: +(0.25 + rnd() * 0.5).toFixed(2),
          ampX: +(0.22 + rnd() * 0.2).toFixed(2),
          ampY: +(0.18 + rnd() * 0.2).toFixed(2),
        },
      });
      let ct = start + 2 + rnd() * 3;
      while (ct < Math.min(start + win, D - 1)) {
        push(ct, 'mouse-click', { x: +(0.15 + rnd() * 0.7).toFixed(2), y: +(0.15 + rnd() * 0.7).toFixed(2) });
        ct += 3.5 + rnd() * 3;
      }
    });
  }

  // --- mosh + speed seeded walks (embed options) ---
  {
    const rnd = lane(0xd3a2646c);
    let t = 1;
    while (t < D - 4) {
      push(t, 'mosh', { mosh: +(0.12 + rnd() * 0.5 + (rnd() > 0.85 ? 0.15 : 0)).toFixed(2) });
      t += 10 + rnd() * 8;
    }
    t = 6;
    while (t < D - 8) {
      push(t, 'speed', { speed: +(0.7 + rnd() * 0.9).toFixed(2) });
      t += 16 + rnd() * 10;
    }
    push(D - 5, 'speed', { speed: 1.0 });
  }

  // --- ascii surface rotation: palettes and color modes cycle through
  // shuffled decks (color 5/6 included — generative only reaches 0-4),
  // layout/scatter/tone/cell seeded. paired with an ascii trigger every
  // other step so the change is actually seen. ---
  {
    const rnd = lane(0xfd7046c5);
    const palettes = shuffle(rnd, ASCII_PALETTES.map((_, i) => i));
    const colors = shuffle(rnd, [0, 1, 2, 3, 4, 5, 6]);
    const layouts = shuffle(rnd, [0, 1, 2, 1]);
    const step = clamp(D / 12, 6, 22);
    let i = 0;
    for (let t = 5; t < D - 3; t += step * (0.85 + rnd() * 0.3), i++) {
      push(t, 'ascii-params', {
        paletteIndex: palettes[i % palettes.length],
        palette: ASCII_PALETTES[palettes[i % palettes.length]],
        colorMode: colors[i % colors.length],
        layout: layouts[i % layouts.length],
        scatter: +(0.1 + rnd() * 0.85).toFixed(2),
        toneFocus: Math.floor(rnd() * 3),
        cellSize: Math.round(9 + rnd() * 15),
        trigger: i % 2 === 0,
      });
    }
  }

  // --- fade styles, lfo depth/target, stem dynamics, bursts ---
  {
    const rnd = lane(0xb55a4f09);
    const fades = shuffle(rnd, [0, 1, 2, 3, 4, 0, 1, 2, 3]);
    const fadeStep = clamp(D / fades.length, 8, 30);
    fades.forEach((style, i) => push(4 + i * fadeStep, 'fade-style', { style }));

    const targets = shuffle(rnd, ['all', 'mosh', 'stems', 'glitch', 'all', 'stems']);
    const lfoStep = clamp(D / targets.length, 10, 45);
    targets.forEach((target, i) => push(2 + i * lfoStep, 'lfo',
      { enabled: true, target, depth: +(0.25 + rnd() * 0.55).toFixed(2) }));

    let t = 8;
    while (t < D - 4) {
      push(t, 'stem-vols', { vols: [
        +(0.6 + rnd() * 0.4).toFixed(2),
        +(0.25 + rnd() * 0.75).toFixed(2),
        +(0.25 + rnd() * 0.75).toFixed(2)] });
      t += 12 + rnd() * 8;
    }
    // two solo windows + one mute window, seeded stems/times
    for (let i = 0; i < 2; i++) {
      const start = D * (0.18 + i * 0.45 + rnd() * 0.15);
      const hold = 8 + rnd() * 6;
      if (start + hold < D - 3) {
        push(start, 'stem-solo', { stem: 1 + Math.floor(rnd() * 3), on: true });
        push(start + hold, 'stem-solo', { stem: 0, on: false, clearAll: true });
      }
    }
    {
      const start = D * (0.4 + rnd() * 0.2);
      if (start + 6 < D - 3) {
        const stem = 1 + Math.floor(rnd() * 3);
        push(start, 'stem-mute', { stem, on: true });
        push(start + 5, 'stem-mute', { stem, on: false });
      }
    }
    t = 14;
    while (t < D - 4) {
      push(t, 'stem-swap', { stem: 1 + Math.floor(rnd() * 3) });
      t += 16 + rnd() * 10;
    }
    t = 12 + rnd() * 10;
    while (t < D - 3) {
      push(t, 'burst', { why: 'seeded' });
      t += 20 + rnd() * 15;
    }
  }

  return actions.sort((a, b) => a.t - b.t);
}

// coverage summary from executed log entries (conductor actions only)
function summarizeCoverage(entries) {
  const distinct = (kind, key) => [...new Set(
    entries.filter(e => e.kind === kind && e.ok).map(e => e[key]))];
  return {
    fxTriggered: distinct('fx-trigger', 'fx'),
    fxLatched: distinct('fx-latch', 'fx'),
    scenes: distinct('scene', 'scene'),
    mouseModes: distinct('mouse-mode', 'mode'),
    reactivity: distinct('reactivity', 'mode'),
    asciiPalettes: distinct('ascii-params', 'palette'),
    asciiColorModes: distinct('ascii-params', 'colorMode'),
    asciiLayouts: distinct('ascii-params', 'layout'),
    fadeStyles: distinct('fade-style', 'style'),
    lfoTargets: distinct('lfo', 'target'),
    actionsExecuted: entries.filter(e => e.ok).length,
    actionsFailed: entries.filter(e => !e.ok).length,
  };
}

// ---------------------------------------------------------------------------
// cli
// ---------------------------------------------------------------------------
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const key = a.replace(/^--/, '');
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) args[key] = true;
  else { args[key] = next; i++; }
}
const seed = parseInt(args.seed || '343', 10);
const boost = parseFloat(args.boost || '1.3');
const coverage = args.coverage === 'v1' ? 'v1' : 'full';
const spectrumSecs = parseFloat(args['spectrum-secs'] || '40');
const beatSecs = parseFloat(args['beat-secs'] || '20');
const schedOpts = { boost, spectrumSecs, beatSecs, coverage };

if (args['dry-run'] !== undefined) {
  const dur = parseFloat(args['dry-run'] === true ? '254.73' : args['dry-run']);
  const schedule = buildSchedule(seed, dur, schedOpts);
  console.log(JSON.stringify({
    seed, boost, coverage, duration: dur,
    schedule, coverageSummary: summarizeCoverage(
      schedule.map(a => Object.assign({ ok: true }, a))),
  }, null, 2));
  process.exit(0);
}

const audioPath = path.resolve(args.audio || '');
const outPath = path.resolve(args.out || 'performance.webm');
const logPath = path.resolve(args.log || (outPath + '.performance.json'));
const baseUrl = args.url || 'https://343.casuconsulto.click/embed.html';
const imagesDir = args.images ? path.resolve(args.images) : null;
const imageFiles = imagesDir ? fs.readdirSync(imagesDir).filter(f=>/\.(jpe?g|png|webp)$/i.test(f)).sort() : [];
const width = parseInt(args.width || '1920', 10);
const height = parseInt(args.height || '1080', 10);
const maxDuration = args.duration ? parseFloat(args.duration) : 0;
const chrome = args.chrome || (process.platform === 'win32'
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'google-chrome');
if (!args.audio || !fs.existsSync(audioPath)) { console.error('need --audio <file>'); process.exit(2); }

// --- local server: serves the audio (CORS) and receives the recording ---
let uploadResolve;
const uploaded = new Promise(r => uploadResolve = r);
let perfLog = null;
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') { res.end('ok'); return; }
  if (req.url === '/song') {
    res.setHeader('Content-Type', 'audio/mpeg');
    fs.createReadStream(audioPath).pipe(res);
  } else if (req.url === '/upload' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { fs.writeFileSync(outPath, Buffer.concat(chunks)); res.end('ok'); uploadResolve(); });
  } else if (req.url === '/log' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { perfLog = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* keep null */ }
      res.end('ok');
    });
  } else if (req.url.startsWith('/img/')) {
    const f = imageFiles[parseInt(req.url.slice(5), 10)];
    if (f) { res.setHeader('Content-Type', 'image/jpeg');
      fs.createReadStream(path.join(imagesDir, f)).pipe(res); }
    else { res.statusCode = 404; res.end(); }
  } else if (req.url.startsWith('/error')) {
    console.error('page error:', decodeURIComponent(req.url.slice(7)));
    res.end('ok'); uploadResolve();
  } else { res.statusCode = 404; res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// --- launch headless chrome with CDP ---
const profile = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', '343-perf-'));
const proc = spawn(chrome, [
  '--headless=new', `--window-size=${width},${height}`,
  '--autoplay-policy=no-user-gesture-required',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-dev-shm-usage', '--disable-web-security',
  '--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  proc.stderr.on('data', d => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) resolve(m[1]);
  });
  proc.on('exit', c => reject(new Error('chrome exited ' + c + ' ' + buf.slice(-400))));
  setTimeout(() => reject(new Error('no devtools ws: ' + buf.slice(-400))), 30000);
});

// --- minimal CDP client ---
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let msgId = 0; const pending = new Map();
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Fetch.requestPaused') {
    // replace the engine's image manifest with the custom set; the seeded
    // Math.random override makes which piece shows when repeat per seed
    const manifest = { images: imageFiles.map((f, i) => ({
      filename: f, path: `http://127.0.0.1:${port}/img/${i}`,
      orientation: 'square', ratio: 1, width: 1000, height: 1000 })) };
    cdp('Fetch.fulfillRequest', {
      requestId: m.params.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' },
        { name: 'Access-Control-Allow-Origin', value: '*' }],
      body: Buffer.from(JSON.stringify(manifest)).toString('base64'),
    }, m.sessionId);
  }
});
const cdp = (method, params = {}, sessionId) => new Promise(resolve => {
  const id = ++msgId; pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
const { result: { targetId } } = await cdp('Target.createTarget', { url: 'about:blank' });
const { result: { sessionId } } = await cdp('Target.attachToTarget', { targetId, flatten: true });
const send = (method, params) => cdp(method, params, sessionId);
await send('Page.enable');
if (imageFiles.length) {
  await send('Fetch.enable', { patterns: [{ urlPattern: '*manifest.json*' }] });
  console.log('custom images:', imageFiles.length);
}
await send('Runtime.enable');
// seed Math.random in the page before any engine script runs
await send('Page.addScriptToEvaluateOnNewDocument', { source: `
  (() => { let s = ${seed} >>> 0;
    Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  })();` });
// full coverage starts the pointer in smear (conductor rotates modes);
// v1 keeps the original mouse=off. lfo explicitly on in full (it is the
// engine default too — v1 had it on without knowing). fx pool stays the
// default 27: rotate is conductor-dealt, never random-beat spam.
const mouse0 = coverage === 'full' ? 'smear' : 'off';
const url = `${baseUrl}?autovj=1&gain=${boost}&reactivity=spectrum&mouse=${mouse0}` +
  (coverage === 'full' ? '&lfo=1' : '');
console.log('navigating', url, 'seed', seed, 'boost', boost, 'coverage', coverage);
await send('Page.navigate', { url });
await new Promise(r => setTimeout(r, 6000)); // engine boot + image manifest

// --- injected performance: play the song, feed bins, run the seeded
// schedule against embed options + studio DOM + synthetic pointer, record ---
const inject = `
(async () => {
  const SEED = ${seed}, PORT = ${port}, MAXDUR = ${maxDuration};
  const SCHED_OPTS = ${JSON.stringify(schedOpts)};
  const buildSchedule = ${buildSchedule.toString()};
  const send = msg => window.dispatchEvent(new MessageEvent('message',
    { data: Object.assign({ type: '343-viz' }, msg), origin: location.origin }));
  const setOpt = opts => send(Object.assign({ cmd: 'set' }, opts));
  const $ = id => document.getElementById(id);
  const fire = (el, type) => { if (el) el.dispatchEvent(new Event(type, { bubbles: true })); };
  const setVal = (el, v, type) => { if (!el) return false; el.value = v; fire(el, type || 'input'); return true; };

  const blob = await (await fetch('http://127.0.0.1:' + PORT + '/song')).blob();
  const audio = new Audio(URL.createObjectURL(blob));
  await new Promise(r => audio.addEventListener('loadedmetadata', r, { once: true }));
  const songDuration = audio.duration;
  const duration = MAXDUR > 0 ? Math.min(MAXDUR, songDuration) : songDuration;
  // schedule is built for the full song even on a capped test render, so a
  // short test executes the true opening of the performance
  const schedule = buildSchedule(SEED, songDuration, SCHED_OPTS);
  const log = [];
  const ctx = new AudioContext();
  const src = ctx.createMediaElementSource(audio);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.82;
  const dest = ctx.createMediaStreamDestination();
  src.connect(analyser); analyser.connect(dest); analyser.connect(ctx.destination);
  const bins = new Uint8Array(analyser.frequencyBinCount);
  (function feed() {
    analyser.getByteFrequencyData(bins);
    send({ cmd: 'audio', data: Array.from(bins) });
    requestAnimationFrame(feed);
  })();
  const canvas = document.querySelector('canvas');
  const stream = new MediaStream([
    ...canvas.captureStream(30).getVideoTracks(),
    ...dest.stream.getAudioTracks()]);
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream,
    { mimeType: mime, videoBitsPerSecond: 16000000 });
  const chunks = []; rec.ondataavailable = e => chunks.push(e.data);
  const stopped = new Promise(r => rec.onstop = r);

  // --- conductor executor ---
  let mousePath = null; // current window path params + start time
  const soloState = { 1: false, 2: false, 3: false };
  const muteState = { 1: false, 2: false, 3: false };
  const latchState = {};
  function pointerAt(x, y, type) {
    const rect = canvas.getBoundingClientRect();
    window.dispatchEvent(new PointerEvent(type, {
      pointerType: 'mouse', bubbles: true,
      clientX: rect.left + x * rect.width,
      clientY: rect.top + y * rect.height,
    }));
  }
  function execute(a) {
    switch (a.kind) {
      case 'gain': setOpt({ gain: a.gain }); return true;
      case 'reactivity': setOpt({ reactivity: a.mode }); return true;
      case 'mosh': setOpt({ mosh: a.mosh }); return true;
      case 'speed': setOpt({ speed: a.speed }); return true;
      case 'burst': send({ cmd: 'burst' }); return true;
      case 'fx-trigger': {
        if (a.intensity !== undefined) {
          setVal($('select-active-fx'), a.fx, 'change');
          setVal($('fx-param-intensity'), a.intensity);
          setVal($('fx-param-decay'), a.decay);
        }
        const tile = document.querySelector('.btn-fx-tile[data-fx="' + a.fx + '"]');
        if (!tile) return false;
        tile.click();
        return true;
      }
      case 'fx-latch': {
        if (!!latchState[a.fx] === a.on) return true;
        setVal($('select-active-fx'), a.fx, 'change');
        const btn = $('btn-fx-latch');
        if (!btn) return false;
        btn.click();
        latchState[a.fx] = a.on;
        return true;
      }
      case 'fx-clear': {
        const btn = $('btn-fx-clear-all');
        if (btn) btn.click();
        for (const k in latchState) latchState[k] = false;
        return !!btn;
      }
      case 'scene': {
        setVal($('select-seq-presets'), a.scene, 'change');
        const btn = $('btn-seq-preset-load');
        if (!btn) return false;
        btn.click(); // parse + reset + play; sequencer takes director over
        return true;
      }
      case 'scene-end': {
        // back to generative; sequencer.play() cleared director autonomy
        // and the scene set fade/mosh — restore all three explicitly
        setOpt({ vjmode: 'generative' });
        const chk = $('check-director');
        if (chk && !chk.checked) { chk.checked = true; fire(chk, 'change'); }
        return true;
      }
      case 'mouse-mode': {
        setOpt({ mouse: a.mode });
        setVal($('param-mouse-strength'), a.strength);
        setVal($('param-mouse-radius'), a.radius);
        setVal($('side-select-mouse-mirror'), String(a.mirror), 'change');
        mousePath = Object.assign({ start: audio.currentTime }, a.path);
        return true;
      }
      case 'mouse-click': {
        pointerAt(a.x, a.y, 'pointermove');
        pointerAt(a.x, a.y, 'pointerdown');
        setTimeout(() => pointerAt(a.x, a.y, 'pointerup'), 120);
        return true;
      }
      case 'ascii-params': {
        setVal($('select-active-fx'), 'ascii', 'change');
        const ok = [
          setVal($('opt-ascii-layout'), String(a.layout), 'change'),
          setVal($('opt-ascii-scatter'), a.scatter),
          setVal($('opt-ascii-focus'), String(a.toneFocus), 'change'),
          setVal($('opt-ascii-color'), String(a.colorMode), 'change'),
          setVal($('opt-ascii-palette'), String(a.paletteIndex), 'change'),
          setVal($('opt-ascii-cell'), a.cellSize),
        ].every(Boolean);
        if (a.trigger) {
          const tile = document.querySelector('.btn-fx-tile[data-fx="ascii"]');
          if (tile) tile.click();
        }
        return ok;
      }
      case 'fade-style': return setVal($('select-fade-style'), String(a.style), 'change');
      case 'lfo': {
        const chk = $('check-lfo');
        if (chk && chk.checked !== a.enabled) { chk.checked = a.enabled; fire(chk, 'change'); }
        setVal($('param-lfo-depth'), a.depth);
        return setVal($('select-lfo-dest'), a.target, 'change');
      }
      case 'stem-vols':
        return a.vols.map((v, i) => setVal($('stem-' + (i + 1) + '-vol'), v)).every(Boolean);
      case 'stem-solo': {
        if (a.clearAll) {
          for (let i = 1; i <= 3; i++) {
            if (soloState[i]) {
              document.querySelector('.btn-solo[data-stem="' + i + '"]').click();
              soloState[i] = false;
            }
          }
          return true;
        }
        if (soloState[a.stem] === a.on) return true;
        document.querySelector('.btn-solo[data-stem="' + a.stem + '"]').click();
        soloState[a.stem] = a.on;
        return true;
      }
      case 'stem-mute': {
        if (muteState[a.stem] === a.on) return true;
        document.querySelector('.btn-mute[data-stem="' + a.stem + '"]').click();
        muteState[a.stem] = a.on;
        return true;
      }
      case 'stem-swap': {
        const btn = document.querySelector('.btn-swap[data-stem="' + a.stem + '"]');
        if (btn) btn.click();
        return !!btn;
      }
      default: return false;
    }
  }

  let next = 0;
  const sched = setInterval(() => {
    const t = audio.currentTime;
    while (next < schedule.length && schedule[next].t <= t) {
      const a = schedule[next++];
      let ok = false, err = null;
      try { ok = execute(a); } catch (e) { err = String(e && e.message || e); }
      log.push(Object.assign({}, a, { at: +t.toFixed(2), ok, err }));
    }
    if (mousePath) {
      const dt = t - mousePath.start;
      const x = 0.5 + mousePath.ampX * Math.sin(dt * mousePath.speed * Math.PI * 2 * mousePath.a + mousePath.phase);
      const y = 0.5 + mousePath.ampY * Math.sin(dt * mousePath.speed * Math.PI * 2 * mousePath.b);
      pointerAt(x, y, 'pointermove');
    }
  }, 100);

  rec.start(1000);
  await audio.play();
  await new Promise(r => {
    const check = setInterval(() => {
      if (audio.ended || audio.currentTime >= duration) { clearInterval(check); r(); }
    }, 200);
  });
  await new Promise(r => setTimeout(r, 1200));
  clearInterval(sched); rec.stop(); await stopped;
  await fetch('http://127.0.0.1:' + PORT + '/log', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songDuration, renderedDuration: duration, mime, schedule, log }),
  });
  await fetch('http://127.0.0.1:' + PORT + '/upload',
    { method: 'POST', body: new Blob(chunks, { type: 'video/webm' }) });
  return 'done';
})()`;
const dbg = await send('Runtime.evaluate', { expression:
  "JSON.stringify({href:location.href,title:document.title,canvases:document.querySelectorAll('canvas').length,body:document.body.innerHTML.slice(0,300)})",
  returnByValue: true });
console.log('page:', dbg.result?.result?.value);
const evalRes = await send('Runtime.evaluate',
  { expression: inject, awaitPromise: true, returnByValue: true });
if (evalRes.result?.exceptionDetails) {
  console.error('inject failed', JSON.stringify(evalRes.result.exceptionDetails).slice(0, 600));
}
await Promise.race([uploaded, new Promise(r => setTimeout(r, 60000))]);
ws.close(); proc.kill(); server.close();
const size = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
console.log('wrote', outPath, size, 'bytes');
if (perfLog) {
  const full = {
    seed, boost, coverage, spectrumSecs, beatSecs,
    songDuration: perfLog.songDuration,
    renderedDuration: perfLog.renderedDuration,
    mime: perfLog.mime,
    images: imageFiles.length,
    note: 'conductor actions are the provable coverage floor; engine beat/generative fx picks are seeded via Math.random but not individually logged',
    coverageSummary: summarizeCoverage(perfLog.log),
    schedule: perfLog.schedule,
    executed: perfLog.log,
  };
  fs.writeFileSync(logPath, JSON.stringify(full, null, 2));
  console.log('wrote', logPath, JSON.stringify(full.coverageSummary));
} else {
  console.error('no performance log received from page');
}
process.exit(size > 100000 ? 0 : 1);

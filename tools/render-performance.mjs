#!/usr/bin/env node
// render-performance.mjs — deterministic 343 performance from an audio file.
//
//   node tools/render-performance.mjs --audio song.mp3 --out perf.webm \
//     --seed 343 --boost 1.3 [--url https://343.casuconsulto.click/embed/]
//     [--chrome "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
//     [--width 1920] [--height 1080] [--spectrum-secs 40] [--beat-secs 20]
//
// how determinism works: one seed drives everything this script controls —
//   * Math.random inside the engine page is replaced (before any page script
//     runs) with a seeded PRNG, so auto-vj scene/fx choices repeat;
//   * the reactivity schedule (spectrum-weighted alternation with beat) and
//     every gain perturbation are drawn from the same seeded stream, in a
//     fixed order, as a function of song time;
//   * the audio file is the only other input: it is actually played, an
//     AnalyserNode reads it, and the frequency bins are fed to the engine
//     as its audio source, so the performance genuinely responds to the song.
// same audio + same seed + same parameters = same performance schedule and
// same auto-vj choices. different seed = different performance of the song.
// honest limit: capture is realtime (canvas.captureStream + MediaRecorder),
// so frame timing can jitter between runs; the decisions repeat, the exact
// frame boundaries may not. no dependencies: node >= 21 (global WebSocket),
// headless chrome driven over CDP.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const audioPath = path.resolve(args.audio || '');
const outPath = path.resolve(args.out || 'performance.webm');
const seed = parseInt(args.seed || '343', 10);
const boost = parseFloat(args.boost || '1.3');
const baseUrl = args.url || 'https://343.casuconsulto.click/embed.html';
const imagesDir = args.images ? path.resolve(args.images) : null;
const imageFiles = imagesDir ? fs.readdirSync(imagesDir).filter(f=>/\.(jpe?g|png|webp)$/i.test(f)).sort() : [];
const width = parseInt(args.width || '1920', 10);
const height = parseInt(args.height || '1080', 10);
const spectrumSecs = parseFloat(args['spectrum-secs'] || '40');
const beatSecs = parseFloat(args['beat-secs'] || '20');
const chrome = args.chrome || (process.platform === 'win32'
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'google-chrome');
if (!args.audio || !fs.existsSync(audioPath)) { console.error('need --audio <file>'); process.exit(2); }

// --- local server: serves the audio (CORS) and receives the recording ---
let uploadResolve;
const uploaded = new Promise(r => uploadResolve = r);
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
const url = `${baseUrl}?autovj=1&gain=${boost}&reactivity=spectrum&mouse=off`;
console.log('navigating', url, 'seed', seed, 'boost', boost);
await send('Page.navigate', { url });
await new Promise(r => setTimeout(r, 6000)); // engine boot + image manifest

// --- injected performance: play the song, feed bins, seeded schedule, record ---
const inject = `
(async () => {
  const SEED = ${seed}, BOOST = ${boost}, PORT = ${port};
  const SPECTRUM_SECS = ${spectrumSecs}, BEAT_SECS = ${beatSecs};
  let s = (SEED ^ 0x9e3779b9) >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const send = msg => window.dispatchEvent(new MessageEvent('message',
    { data: Object.assign({ type: '343-viz' }, msg), origin: location.origin }));
  const blob = await (await fetch('http://127.0.0.1:' + PORT + '/song')).blob();
  const audio = new Audio(URL.createObjectURL(blob));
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
  const rec = new MediaRecorder(stream,
    { mimeType: 'video/webm;codecs=vp9,opus', videoBitsPerSecond: 16000000 });
  const chunks = []; rec.ondataavailable = e => chunks.push(e.data);
  const stopped = new Promise(r => rec.onstop = r);
  // seeded schedule: spectrum-weighted alternation, gain perturbed around boost
  let nextSwitch = SPECTRUM_SECS, mode = 'spectrum', nextPerturb = 0;
  const sched = setInterval(() => {
    const t = audio.currentTime;
    if (t >= nextPerturb) {
      send({ cmd: 'set', gain: +(BOOST * (0.92 + rnd() * 0.35)).toFixed(3) });
      nextPerturb = t + 12 + rnd() * 12;
    }
    if (t >= nextSwitch) {
      mode = mode === 'spectrum' ? 'beat' : 'spectrum';
      send({ cmd: 'set', reactivity: mode });
      nextSwitch = t + (mode === 'spectrum' ? SPECTRUM_SECS : BEAT_SECS) * (0.8 + rnd() * 0.4);
    }
  }, 250);
  rec.start(1000);
  await audio.play();
  await new Promise(r => audio.addEventListener('ended', r, { once: true }));
  await new Promise(r => setTimeout(r, 1200));
  clearInterval(sched); rec.stop(); await stopped;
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
process.exit(size > 100000 ? 0 : 1);

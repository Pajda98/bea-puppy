'use strict';
// Chůvička: poslouchá mikrofon a hlásí serveru začátek/konec kňučení.
// Základní detekce: hlasitost v pásmu 300–4000 Hz vůči průběžně měřenému pozadí.
// Navíc: krátká nahrávka každé epizody, minutové hlasitosti pro graf noci, živý poslech,
// uklidňování šumem / hlasem na dálku a volitelně rozpoznání zvuků modelem YAMNet.
const $ = (s) => document.querySelector(s);

const CFG = {
  frameMs: 100,
  windowFrames: 30, // posuvné okno 3 s
  startRatio: 0.3, // ≥30 % hlasitých rámců v okně → začátek kňučení
  endQuietSec: 45, // ticho tak dlouho → konec epizody
  heartbeatSec: 20,
  clipSec: 15, // délka nahrávky od začátku kňučení
  preArmSec: 6, // nahrávání začne už při prvním hlasitém zvuku; bez epizody se zahodí
};

let pin = localStorage.getItem('bea.pin') || '';
let sens = Number(localStorage.getItem('bea.nanny.sens') || 15);
let smartOn = localStorage.getItem('bea.nanny.smart') === '1';
let ctx, stream, src, analyser, buf, timer, hbTimer, wakeLock;
let running = false;
let baseline = null; // dB pozadí
let calib = [];
let win = [];
let episode = null; // {start, lastLoud, active, peak, id, kinds}
let lastLevel = null;
let loudSinceHb = 0, framesSinceHb = 0;
let minute = null; // {ts, sum, max, loud, n}
let pendingMinutes = [];

const pinBox = () => { $('#loginBox').classList.toggle('hidden', !!pin); $('#main').classList.toggle('hidden', !pin); };
pinBox();
$('#savePin').onclick = () => { pin = $('#pin').value.trim(); localStorage.setItem('bea.pin', pin); pinBox(); };

function authFail(status) {
  if (status !== 401 && status !== 429) return;
  pin = ''; localStorage.removeItem('bea.pin');
  stop(); pinBox();
  alert(status === 429 ? 'Příliš mnoho špatných pokusů, zkus to později.' : 'Špatný PIN');
}

async function post(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-pin': pin }, body: JSON.stringify(body) });
    $('#net').style.color = r.ok ? '#4f9d69' : '#d1495b';
    authFail(r.status);
    return r.ok ? r.json().catch(() => ({})) : null;
  } catch {
    $('#net').style.color = '#d1495b';
    return null;
  }
}
async function postBlob(path, blob) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': blob.type || 'audio/webm', 'x-pin': pin }, body: blob });
    return r.ok ? r.json().catch(() => ({})) : null;
  } catch { return null; }
}

function addLog(text) {
  const d = new Date();
  const li = document.createElement('li');
  li.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}  ${text}`;
  $('#log').prepend(li);
  while ($('#log').children.length > 50) $('#log').lastChild.remove();
}

// formát nahrávek: WebM/Opus (Android), jinak MP4 (iPhone)
const REC_TYPE = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';

async function start(auto = false) {
  if (running) return;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (e) {
    if (auto) { addLog('Po restartu nejde mikrofon – klepni na Začít poslouchat'); return; }
    localStorage.removeItem('bea.nanny.on');
    alert('Bez mikrofonu to nepůjde: ' + e.message + '\n(Stránka musí běžet přes https.)');
    return;
  }
  running = true;
  localStorage.setItem('bea.nanny.on', '1');
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  src = ctx.createMediaStreamSource(stream);
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 300;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 4000;
  analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  buf = new Float32Array(analyser.fftSize);
  src.connect(hp); hp.connect(lp); lp.connect(analyser);

  baseline = null; calib = []; win = []; episode = null; minute = null;
  $('#start').classList.add('hidden');
  $('#live').classList.remove('hidden');
  $('#state').textContent = 'Měřím pozadí…';
  addLog('Začínám poslouchat');
  timer = setInterval(frame, CFG.frameMs);
  hbTimer = setInterval(heartbeat, CFG.heartbeatSec * 1000);
  heartbeat();
  requestWakeLock();
  pollCommands();
  if (smartOn) Smart.enable();
  checkSuspended();
}

async function stop() {
  if (!running) return;
  running = false;
  localStorage.removeItem('bea.nanny.on');
  clearInterval(timer); clearInterval(hbTimer);
  if (episode) await endEpisode();
  Clip.cancel(); Live.stop(); Soothe.stop(); Smart.detach();
  stream?.getTracks().forEach((t) => t.stop());
  ctx?.close();
  wakeLock?.release().catch(() => {}); wakeLock = null; stopWakeVideo();
  await post('/api/nanny/heartbeat', { listening: false });
  $('#start').classList.remove('hidden');
  $('#live').classList.add('hidden');
  $('#resume').classList.add('hidden');
  addLog('Zastaveno');
}

// Po obnovení stránky se poslech spustí sám. Prohlížeč ale může zvuk pozastavit,
// dokud se na stránku neklepne – pak ukážeme velké tlačítko.
function checkSuspended() {
  setTimeout(() => {
    if (running && ctx.state === 'suspended') $('#resume').classList.remove('hidden');
  }, 1500);
}
$('#resume').onclick = async () => { await ctx?.resume(); $('#resume').classList.add('hidden'); };

function frame() {
  if (ctx.state === 'suspended') { ctx.resume().catch(() => {}); return; }
  if (ctx.state !== 'running') return;
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
  lastLevel = db;
  const t = Date.now();

  // kalibrace prvních 5 s
  if (baseline == null) {
    calib.push(db);
    if (calib.length >= 50) {
      calib.sort((a, b) => a - b);
      baseline = Math.max(-75, calib[Math.floor(calib.length / 2)]);
      $('#state').textContent = 'Ticho';
      addLog(`Pozadí ${baseline.toFixed(0)} dB`);
    }
    draw(db);
    return;
  }

  const threshold = baseline + sens;
  const loud = db > threshold;
  trackMinute(t, db, loud);
  framesSinceHb++; if (loud) loudSinceHb++;

  // Během uklidňování hraje telefon sám – mikrofon by slyšel vlastní šum, detekce stojí.
  if (Soothe.active) { draw(db); return; }

  // pozadí se pomalu přizpůsobuje (jen když je ticho)
  if (!loud && !episode) baseline = Math.max(-75, baseline * 0.998 + db * 0.002);
  if (loud) { Clip.arm(); Smart.wake(t); }

  win.push(loud);
  if (win.length > CFG.windowFrames) win.shift();
  const ratio = win.filter(Boolean).length / win.length;

  if (!episode && ratio >= CFG.startRatio && win.length === CFG.windowFrames) {
    const verdict = Smart.verdict(t);
    if (verdict === 'other') {
      if (t - (frame.lastIgnored || 0) > 30000) { addLog('Jiný zvuk (ne pes) – nehlásím'); frame.lastIgnored = t; }
    } else if (verdict !== 'wait') {
      startEpisode(t, db, verdict);
    }
  }
  if (episode) {
    if (loud) {
      episode.lastLoud = t;
      episode.active += CFG.frameMs / 1000;
      episode.peak = Math.max(episode.peak, db - baseline);
    } else if (t - episode.lastLoud > CFG.endQuietSec * 1000) {
      endEpisode();
    }
  }
  draw(db);
}

async function startEpisode(t, db, kind) {
  const e = { start: t - 3000, lastLoud: t, active: 0, peak: db - baseline, id: null, kinds: { whine: 0, bark: 0, other: 0 } };
  episode = e;
  $('#state').textContent = kind === 'bark' ? 'Štěká!' : 'Kňučí!';
  $('#state').classList.add('cry');
  addLog(kind === 'bark' ? 'Štěkání začalo' : 'Kňučení začalo');
  Clip.keep();
  const r = await post('/api/nanny/cry', { phase: 'start', kind: kind === 'whine' || kind === 'bark' ? kind : undefined });
  e.id = r?.id || null;
  Clip.attach(e);
}

async function endEpisode() {
  const e = episode;
  episode = null;
  win = [];
  const duration = Math.max(1, (e.lastLoud - e.start) / 1000);
  $('#state').textContent = 'Ticho';
  $('#state').classList.remove('cry');
  const k = e.kinds;
  const kind = k.whine + k.bark === 0 ? (k.other ? 'other' : undefined) : k.bark > k.whine ? 'bark' : 'whine';
  const what = kind === 'bark' ? 'Štěkání' : kind === 'other' ? 'Zvuk' : 'Kňučení';
  addLog(`${what} skončilo (${duration >= 60 ? Math.round(duration / 60) + ' min' : Math.round(duration) + ' s'})`);
  await post('/api/nanny/cry', { phase: 'end', duration, active: e.active, peak: e.peak, kind });
}

// ---------- minutové hlasitosti pro graf noci ----------
function trackMinute(t, db, loud) {
  const m0 = Math.floor(t / 60000) * 60000;
  if (minute && minute.ts !== m0) {
    if (minute.n > 50) pendingMinutes.push([minute.ts, minute.sum / minute.n, minute.max, (minute.loud / minute.n) * 100, baseline]);
    pendingMinutes = pendingMinutes.slice(-180);
    minute = null;
  }
  if (!minute) minute = { ts: m0, sum: 0, max: -120, loud: 0, n: 0 };
  minute.sum += db; minute.max = Math.max(minute.max, db); minute.n++; if (loud) minute.loud++;
}

// ---------- nahrávka epizody ----------
const Clip = {
  rec: null, chunks: [], armedAt: 0, kept: false, ev: null, timer: null,
  arm() {
    if (this.rec || !REC_TYPE || !stream) return;
    try { this.rec = new MediaRecorder(stream, { mimeType: REC_TYPE, audioBitsPerSecond: 32000 }); } catch { return; }
    this.chunks = []; this.kept = false; this.ev = null; this.armedAt = Date.now();
    this.rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.rec.onstop = () => this.finish();
    this.rec.start(1000);
    // bez epizody do pár vteřin se nahrávka zahodí
    this.timer = setTimeout(() => { if (!this.kept) this.cancel(); }, CFG.preArmSec * 1000);
  },
  keep() {
    if (!this.rec) this.arm();
    if (!this.rec) return;
    this.kept = true;
    clearTimeout(this.timer);
    const left = Math.max(3000, this.armedAt + (CFG.clipSec + 3) * 1000 - Date.now());
    this.timer = setTimeout(() => this.rec?.state === 'recording' && this.rec.stop(), left);
  },
  attach(ev) { this.ev = ev; if (this.done) this.upload(); },
  cancel() { clearTimeout(this.timer); this.kept = false; if (this.rec?.state === 'recording') this.rec.stop(); this.rec = null; this.chunks = []; },
  finish() {
    const rec = this.rec;
    this.rec = null;
    if (!this.kept || !rec) return;
    this.blob = new Blob(this.chunks, { type: REC_TYPE.split(';')[0] });
    this.done = true;
    if (this.ev) this.upload();
  },
  async upload() {
    const ev = this.ev, blob = this.blob;
    this.done = false; this.blob = null; this.ev = null; this.kept = false;
    // id epizody může chvíli trvat (síť) – počkáme
    for (let i = 0; i < 20 && !ev.id; i++) await new Promise((r) => setTimeout(r, 500));
    if (!ev.id || !blob) return;
    const ok = await postBlob(`/api/nanny/clip?event=${ev.id}`, blob);
    addLog(ok ? `Nahrávka uložena (${Math.round(blob.size / 1024)} kB)` : 'Nahrávku se nepodařilo odeslat');
  },
};

// ---------- příkazy z appky (long-poll) ----------
async function pollCommands() {
  while (running) {
    try {
      const r = await fetch('/api/nanny/commands', { headers: { 'x-pin': pin } });
      if (r.status === 401 || r.status === 429) { authFail(r.status); return; }
      if (!r.ok) throw new Error(r.status);
      const { commands } = await r.json();
      for (const c of commands) handleCommand(c);
    } catch {
      await new Promise((res) => setTimeout(res, 5000));
    }
  }
}
function handleCommand(c) {
  if (c.type === 'soothe') Soothe.play(c.kind, c.minutes, c.vol);
  else if (c.type === 'soothe-vol') Soothe.setVol(c.vol);
  else if (c.type === 'soothe-stop') Soothe.stop(true);
  else if (c.type === 'live') Live.start(c.id);
  else if (c.type === 'live-stop') Live.stop(c.id);
}

// ---------- živý poslech ----------
const Live = {
  rec: null, id: null,
  start(id) {
    this.stop();
    if (!REC_TYPE || !stream) return;
    this.id = id;
    try { this.rec = new MediaRecorder(stream, { mimeType: REC_TYPE, audioBitsPerSecond: 32000 }); } catch { return; }
    const rec = this.rec;
    rec.ondataavailable = async (e) => {
      if (!e.data.size || this.id !== id) return;
      const r = await postBlob(`/api/live/chunk?id=${id}`, e.data);
      if (r?.stop) this.stop(id);
    };
    rec.start(1000);
    $('#liveTag').classList.remove('hidden');
    addLog('Někdo poslouchá na dálku');
  },
  stop(id) {
    if (id && id !== this.id) return;
    if (this.rec?.state === 'recording') this.rec.stop();
    if (this.rec) addLog('Poslech na dálku skončil');
    this.rec = null; this.id = null;
    $('#liveTag').classList.add('hidden');
  },
};

// ---------- uklidňování: hnědý šum, klidná hudba nebo nahraný hlas ----------

// Klidná klavírní hudba, generovaná přímo v prohlížeči: 60 BPM (klidový tep psa),
// jednoduchá melodie v pentatonice, žádné skoky v hlasitosti. Smyčka 64 s.
async function renderMusic(sr) {
  const beat = 1, bars = 16, len = bars * 4 * beat + 0.5;
  const oc = new OfflineAudioContext(1, Math.ceil(sr * len), sr);
  const lp = oc.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 1800; lp.connect(oc.destination);
  const hz = (m) => 440 * 2 ** ((m - 69) / 12);
  const note = (m, t, dur, vel) => {
    const g = oc.createGain(); g.connect(lp);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vel, t + 0.02);
    g.gain.setTargetAtTime(0, t + 0.02, Math.max(0.4, dur / 2.5));
    const end = Math.min(len, t + dur * 3 + 1);
    for (const [k, a] of [[1, 1], [2, 0.3], [3, 0.1], [4, 0.04]]) {
      const o = oc.createOscillator(); o.frequency.value = hz(m) * k;
      const og = oc.createGain(); og.gain.value = a;
      o.connect(og); og.connect(g); o.start(t); o.stop(end);
    }
  };
  // C – Am – F – G – C – Am – F – C, každý akord 2 takty
  const chords = [[48, 52, 55], [45, 48, 52], [41, 45, 48], [43, 47, 50], [48, 52, 55], [45, 48, 52], [41, 45, 48], [48, 52, 55]];
  const scale = [64, 67, 69, 72, 74, 76, 79];
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let idx = 3;
  chords.forEach((ch, ci) => {
    const t0 = ci * 8 * beat;
    // rozložený akord v basu: kořen, kvinta, oktáva, kvinta
    [ch[0], ch[2], ch[0] + 12, ch[2]].forEach((m, i) => note(m, t0 + i * 2 * beat, 2 * beat, i ? 0.10 : 0.14));
    if (ci === chords.length - 1) { note(72, t0, 6 * beat, 0.16); return; } // závěr na tónice
    let t = 0;
    while (t < 8) {
      const dur = t === 0 || rnd() < 0.5 ? 2 : rnd() < 0.5 ? 1 : 4;
      if (t > 0 && rnd() < 0.2) { t += 1; continue; } // nádech
      if (t === 0) { // na začátku akordu nejbližší akordový tón
        const tones = scale.map((m, i) => [i, m]).filter(([, m]) => ch.some((c) => (m - c) % 12 === 0));
        idx = tones.reduce((b, x) => Math.abs(x[0] - idx) < Math.abs(b[0] - idx) ? x : b)[0];
      } else idx = Math.max(0, Math.min(scale.length - 1, idx + [-1, -1, 1, 1, 0, -2, 2][Math.floor(rnd() * 7)]));
      const d = Math.min(dur, 8 - t);
      note(scale[idx], t0 + t * beat, d * beat, 0.13 + rnd() * 0.04);
      t += d;
    }
  });
  return oc.startRendering();
}

const Soothe = {
  active: null, node: null, gain: null, timer: null, until: 0, tick: null, music: null,
  async play(kind, minutes = 10, volPct = 50) {
    this.stop();
    if (!ctx || ctx.state === 'closed') return;
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const g = ctx.createGain();
    g.gain.value = 0;
    g.connect(ctx.destination);
    let node;
    if (kind === 'voice') {
      try {
        const r = await fetch('/api/voice', { headers: { 'x-pin': pin } });
        if (!r.ok) throw new Error(r.status);
        const audio = await ctx.decodeAudioData(await r.arrayBuffer());
        // hlas se opakuje s pauzou 4 s
        const pad = ctx.createBuffer(1, Math.round(audio.length + ctx.sampleRate * 4), ctx.sampleRate);
        const resampled = audio.getChannelData(0);
        pad.getChannelData(0).set(resampled.subarray(0, Math.min(resampled.length, pad.length)));
        node = ctx.createBufferSource(); node.buffer = pad; node.loop = true;
      } catch { addLog('Hlas se nepodařilo načíst, pouštím šum'); kind = 'noise'; }
    }
    if (kind === 'music') {
      try {
        if (!this.music || this.music.sampleRate !== ctx.sampleRate) this.music = await renderMusic(ctx.sampleRate);
        node = ctx.createBufferSource(); node.buffer = this.music; node.loop = true; node.loopEnd = 64;
      } catch { addLog('Hudbu se nepodařilo připravit, pouštím šum'); kind = 'noise'; }
    }
    if (kind === 'noise') {
      const len = ctx.sampleRate * 4;
      const b = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = b.getChannelData(0);
      let last = 0;
      for (let i = 0; i < len; i++) { last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02; d[i] = last * 3.5; }
      node = ctx.createBufferSource(); node.buffer = b; node.loop = true;
    }
    node.connect(g);
    node.start();
    // náběh pozvolna (kvadraticky – ucho vnímá hlasitost logaritmicky), hudba potichu
    // volPct: 50 % = výchozí hlasitost, 100 % = dvojnásobek
    const [base, fade] = { music: [0.35, 30], noise: [0.5, 20], voice: [1, 3] }[kind];
    const vol = base * (volPct || 50) / 50;
    this.base = base; this.fadeEnd = ctx.currentTime + fade;
    // po krocích lineárních rampách (dají se přerušit při vypnutí, na rozdíl od setValueCurveAtTime)
    g.gain.setValueAtTime(0, ctx.currentTime);
    for (let i = 1; i <= 16; i++) g.gain.linearRampToValueAtTime(vol * (i / 16) ** 2, ctx.currentTime + fade * i / 16);
    this.node = node; this.gain = g; this.active = kind;
    this.until = Date.now() + minutes * 60000;
    this.timer = setTimeout(() => this.stop(true), minutes * 60000);
    this.tick = setInterval(() => this.show(), 15000);
    this.show();
    addLog(`Pouštím ${SOOTHE_NAME[kind]} (${minutes} min)`);
    heartbeat();
  },
  // změna hlasitosti za běhu – plynule, během náběhu se jen přenastaví cíl náběhu
  setVol(volPct) {
    if (!this.gain || !volPct) return;
    const g = this.gain.gain, now = ctx.currentTime, target = this.base * volPct / 50;
    g.cancelScheduledValues(now); g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(target, now + Math.max(2, this.fadeEnd - now));
    addLog(`Hlasitost uklidnění ${volPct} %`);
  },
  stop(log) {
    clearTimeout(this.timer); clearInterval(this.tick);
    if (this.node) {
      const { node, gain } = this;
      try { gain.gain.cancelScheduledValues(ctx.currentTime); gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime); gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 6); } catch {}
      setTimeout(() => { try { node.stop(); node.disconnect(); gain.disconnect(); } catch {} }, 6200);
      if (log) addLog('Uklidňování skončilo');
    }
    const was = this.active;
    this.node = null; this.gain = null; this.active = null;
    // po uklidnění chvíli nehlásit – dozvuk by spustil epizodu
    win = [];
    this.show();
    if (was && running) heartbeat();
  },
  show() {
    const el = $('#soothing');
    el.classList.toggle('hidden', !this.active);
    if (this.active) $('#soothingText').textContent = `Hraje ${SOOTHE_NAME[this.active]} · ještě ${Math.max(1, Math.round((this.until - Date.now()) / 60000))} min`;
  },
};
const SOOTHE_NAME = { noise: 'šum', music: 'klidná hudba', voice: 'tvůj hlas' };
$('#soothingStop').onclick = () => Soothe.stop(true);

// ---------- chytré rozpoznání zvuků (YAMNet, běží jen při hlasitém zvuku) ----------
// Indexy tříd AudioSet v modelu YAMNet
const YAM = { bark: [69, 70, 71, 73, 74], whine: [21, 72, 75] };
const Smart = {
  model: null, loading: false, proc: null, ring: null, pos: 0, busy: false, lastLoud: 0, results: [],
  async enable() {
    if (!running) return;
    this.attach();
    if (this.model || this.loading) return;
    this.loading = true;
    $('#smartState').textContent = 'načítám model (16 MB)…';
    try {
      if (!window.tf) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/vendor/tf-4.22.0.min.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
      try { await tf.setBackend('webgl'); } catch { await tf.setBackend('cpu'); }
      await tf.ready();
      this.model = await tf.loadGraphModel('/models/yamnet/model.json');
      $('#smartState').textContent = `zapnuto (${tf.getBackend()})`;
      addLog('Chytré rozpoznávání zapnuto');
    } catch (e) {
      $('#smartState').textContent = 'nepodařilo se načíst';
      addLog('Model se nepodařilo načíst: ' + (e.message || e));
    }
    this.loading = false;
  },
  attach() {
    if (this.proc || !ctx) return;
    this.ring = new Float32Array(Math.round(ctx.sampleRate));
    this.pos = 0;
    this.proc = ctx.createScriptProcessor(4096, 1, 1);
    this.proc.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      for (let i = 0; i < d.length; i++) { this.ring[this.pos] = d[i]; this.pos = (this.pos + 1) % this.ring.length; }
    };
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(this.proc); this.proc.connect(mute); mute.connect(ctx.destination);
  },
  detach() {
    try { this.proc?.disconnect(); } catch {}
    this.proc = null; this.results = [];
  },
  disable() { this.detach(); $('#smartState').textContent = 'vypnuto'; },
  on() { return smartOn && !!this.model && !!this.proc; },
  wake(t) {
    this.lastLoud = t;
    if (this.on() && !this.busy) this.classify();
  },
  async classify() {
    this.busy = true;
    try {
      // poslední 1 s, převzorkovat na 16 kHz
      const n = this.ring.length, out = new Float32Array(16000), step = n / 16000;
      for (let i = 0; i < 16000; i++) out[i] = this.ring[(this.pos + Math.floor(i * step)) % n];
      const t0 = performance.now();
      const scores = tf.tidy(() => {
        const res = this.model.predict(tf.tensor1d(out));
        const s = Array.isArray(res) ? res[0] : res;
        return s.mean(0);
      });
      const arr = await scores.data();
      scores.dispose();
      const pick = (idx) => Math.max(...idx.map((i) => arr[i]));
      const bark = pick(YAM.bark), whine = pick(YAM.whine);
      const label = whine >= 0.08 && whine >= bark * 0.7 ? 'whine' : bark >= 0.1 ? 'bark' : 'other';
      const t = Date.now();
      this.results.push({ t, label });
      this.results = this.results.filter((r) => t - r.t < 6000);
      if (episode) episode.kinds[label]++;
      $('#smartState').textContent = `${{ whine: 'kňučení', bark: 'štěkání', other: 'jiný zvuk' }[label]} · ${Math.round(performance.now() - t0)} ms`;
    } catch (e) {
      console.warn(e);
    }
    // na slabých telefonech nejvýš 2× za sekundu
    setTimeout(() => { this.busy = false; }, 500);
  },
  // 'whine' | 'bark' | 'other' | 'wait' (model ještě nic neřekl) | undefined (rozpoznávání vypnuté)
  verdict(t) {
    if (!this.on()) return undefined;
    const recent = this.results.filter((r) => t - r.t < 4000);
    if (!recent.length) return t - this.lastLoud < 1500 && this.busy ? 'wait' : undefined;
    const dog = recent.filter((r) => r.label !== 'other');
    if (!dog.length) return 'other';
    return dog.filter((r) => r.label === 'bark').length > dog.length / 2 ? 'bark' : 'whine';
  },
};
$('#smart').checked = smartOn;
$('#smart').onchange = () => {
  smartOn = $('#smart').checked;
  localStorage.setItem('bea.nanny.smart', smartOn ? '1' : '0');
  if (smartOn) Smart.enable(); else Smart.disable();
};

function draw(db) {
  const pct = (v) => Math.max(0, Math.min(100, ((v + 90) / 80) * 100)); // −90…−10 dB
  $('#lvl').style.width = pct(db) + '%';
  $('#lvl').style.background = baseline != null && db > baseline + sens ? '#d1495b' : '#4f9d69';
  if (baseline != null) $('#thr').style.left = pct(baseline + sens) + '%';
  $('#db').textContent = db.toFixed(0) + ' dB';
  $('#base').textContent = baseline != null ? 'pozadí ' + baseline.toFixed(0) + ' dB' : 'měřím…';
  $('#darkState').textContent = Soothe.active ? 'uklidňuji' : episode ? 'kňučí' : 'ticho';
}

async function heartbeat() {
  if (!running) return;
  let battery = null, charging = null;
  try {
    if (navigator.getBattery) { const b = await navigator.getBattery(); battery = b.level; charging = b.charging; }
  } catch {}
  const minutes = pendingMinutes.slice();
  const activity = framesSinceHb ? loudSinceHb / framesSinceHb : null;
  loudSinceHb = 0; framesSinceHb = 0;
  const r = await post('/api/nanny/heartbeat', {
    listening: true, level: lastLevel, battery, charging, activity: Soothe.active ? null : activity,
    soothing: Soothe.active, smart: Smart.on(), minutes, canLive: !!REC_TYPE,
  });
  if (r) pendingMinutes = pendingMinutes.filter((m) => m[0] > (r.lastMinute || 0));
  // nová verze na serveru → obnovit stránku (poslech se po obnovení spustí sám), ale ne uprostřed dění
  if (r?.build) {
    heartbeat.build ??= r.build;
    if (r.build !== heartbeat.build && !episode && !Live.id && !Soothe.active && !pendingMinutes.length) location.reload();
  }
  $('#battery').textContent = battery != null ? `${Math.round(battery * 100)} %${charging ? ' ⚡' : ''}` : '';
}

// ---------- obrazovka nesmí zhasnout ----------
// iOS zámek obrazovky občas sám uvolní (notifikace, ovládací centrum, přepnutí aplikace),
// proto ho po uvolnění a každou minutu obnovujeme. Když Wake Lock API chybí nebo selže,
// záložně hraje neviditelné ztlumené video (přehrávané video drží displej rozsvícený).
let wlBusy = false, wlLost = false, wlVideo = null;
async function requestWakeLock() {
  if (wlBusy || !running || document.hidden) return;
  if (wakeLock && !wakeLock.released) return;
  wlBusy = true;
  try {
    if (!('wakeLock' in navigator)) throw new Error('unsupported');
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      if (!running) return;
      wlLost = true;
      setTimeout(requestWakeLock, 1000);
    });
    if (wlLost) { addLog('Obrazovka: zámek obnoven'); wlLost = false; }
    stopWakeVideo();
    $('#wlWarn').classList.add('hidden');
  } catch {
    $('#wlWarn').classList.toggle('hidden', await startWakeVideo());
  } finally { wlBusy = false; }
}
async function startWakeVideo() {
  try {
    if (!wlVideo) {
      const c = document.createElement('canvas');
      c.width = c.height = 2;
      const g = c.getContext('2d');
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.loop = true;
      v.style.cssText = 'position:fixed;width:1px;height:1px;opacity:.01;pointer-events:none;bottom:0;left:0';
      v.srcObject = c.captureStream(1);
      // video musí mít měnící se snímky, jinak ho iOS bere jako stojící
      let f = 0; v._tick = setInterval(() => { g.fillStyle = f++ % 2 ? '#000' : '#010101'; g.fillRect(0, 0, 2, 2); }, 1000);
      document.body.appendChild(v);
      wlVideo = v;
    }
    await wlVideo.play();
    return true;
  } catch { return false; }
}
function stopWakeVideo() {
  if (!wlVideo) return;
  clearInterval(wlVideo._tick); wlVideo.pause(); wlVideo.srcObject = null; wlVideo.remove(); wlVideo = null;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && running) requestWakeLock();
});
setInterval(requestWakeLock, 60000);
// klepnutí je uživatelské gesto – některé prohlížeče bez něj zámek ani video nepovolí
document.addEventListener('pointerdown', () => { if (running && (!wakeLock || wakeLock.released)) requestWakeLock(); });

$('#sens').value = sens;
$('#sensV').textContent = sens + ' dB';
$('#sens').oninput = () => {
  sens = Number($('#sens').value);
  $('#sensV').textContent = sens + ' dB';
  localStorage.setItem('bea.nanny.sens', sens);
};
$('#start').onclick = () => start();
$('#stop').onclick = stop;
$('#darkBtn').onclick = () => { $('#dark').style.display = 'flex'; };
$('#dark').onclick = () => { $('#dark').style.display = 'none'; ctx?.resume?.(); };

// obnovit poslech po znovunačtení stránky
if (pin && localStorage.getItem('bea.nanny.on') === '1') start(true);

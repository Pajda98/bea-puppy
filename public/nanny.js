'use strict';
// Chůvička: poslouchá mikrofon a hlásí serveru začátek/konec kňučení.
// Detekce je záměrně jednoduchá: hlasitost v pásmu 300–4000 Hz vůči průběžně měřenému pozadí.
const $ = (s) => document.querySelector(s);

const CFG = {
  frameMs: 100,
  windowFrames: 30, // posuvné okno 3 s
  startRatio: 0.3, // ≥30 % hlasitých rámců v okně → začátek kňučení
  endQuietSec: 45, // ticho tak dlouho → konec epizody
  heartbeatSec: 20,
};

let pin = localStorage.getItem('bea.pin') || '';
let sens = Number(localStorage.getItem('bea.nanny.sens') || 15);
let ctx, stream, analyser, buf, timer, hbTimer, wakeLock;
let baseline = null; // dB pozadí
let calib = [];
let win = [];
let episode = null; // {start, lastLoud, active, peak}
let lastLevel = null;

const pinBox = () => { $('#loginBox').classList.toggle('hidden', !!pin); $('#main').classList.toggle('hidden', !pin); };
pinBox();
$('#savePin').onclick = () => { pin = $('#pin').value.trim(); localStorage.setItem('bea.pin', pin); pinBox(); };

async function post(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-pin': pin }, body: JSON.stringify(body) });
    $('#net').style.color = r.ok ? '#4f9d69' : '#d1495b';
    if (r.status === 401) { pin = ''; localStorage.removeItem('bea.pin'); stop(); pinBox(); alert('Špatný PIN'); }
    return r.ok;
  } catch {
    $('#net').style.color = '#d1495b';
    return false;
  }
}

function addLog(text) {
  const d = new Date();
  const li = document.createElement('li');
  li.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}  ${text}`;
  $('#log').prepend(li);
  while ($('#log').children.length > 50) $('#log').lastChild.remove();
}

async function start() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (e) {
    alert('Bez mikrofonu to nepůjde: ' + e.message + '\n(Stránka musí běžet přes https.)');
    return;
  }
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = ctx.createMediaStreamSource(stream);
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 300;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 4000;
  analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  buf = new Float32Array(analyser.fftSize);
  src.connect(hp); hp.connect(lp); lp.connect(analyser);

  baseline = null; calib = []; win = []; episode = null;
  $('#start').classList.add('hidden');
  $('#live').classList.remove('hidden');
  $('#state').textContent = 'Měřím pozadí…';
  addLog('Začínám poslouchat');
  timer = setInterval(frame, CFG.frameMs);
  hbTimer = setInterval(heartbeat, CFG.heartbeatSec * 1000);
  heartbeat();
  requestWakeLock();
}

async function stop() {
  clearInterval(timer); clearInterval(hbTimer);
  if (episode) await endEpisode();
  stream?.getTracks().forEach((t) => t.stop());
  ctx?.close();
  wakeLock?.release().catch(() => {});
  await post('/api/nanny/heartbeat', { listening: false });
  $('#start').classList.remove('hidden');
  $('#live').classList.add('hidden');
  addLog('Zastaveno');
}

function frame() {
  if (ctx.state === 'suspended') ctx.resume();
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
  lastLevel = db;

  // kalibrace prvních 5 s
  if (baseline == null) {
    calib.push(db);
    if (calib.length >= 50) {
      calib.sort((a, b) => a - b);
      baseline = Math.max(-75, calib[Math.floor(calib.length / 2)]);
      $('#state').textContent = 'Ticho 😴';
      addLog(`Pozadí ${baseline.toFixed(0)} dB`);
    }
    draw(db);
    return;
  }

  const threshold = baseline + sens;
  const loud = db > threshold;
  // pozadí se pomalu přizpůsobuje (jen když je ticho)
  if (!loud && !episode) baseline = Math.max(-75, baseline * 0.998 + db * 0.002);

  win.push(loud);
  if (win.length > CFG.windowFrames) win.shift();
  const ratio = win.filter(Boolean).length / win.length;
  const t = Date.now();

  if (!episode && ratio >= CFG.startRatio && win.length === CFG.windowFrames) {
    episode = { start: t - 3000, lastLoud: t, active: 0, peak: db - baseline };
    $('#state').textContent = 'Kňučí 🔊';
    $('#state').classList.add('cry');
    addLog('Kňučení začalo');
    post('/api/nanny/cry', { phase: 'start' });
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

async function endEpisode() {
  const e = episode;
  episode = null;
  win = [];
  const duration = Math.max(1, (e.lastLoud - e.start) / 1000);
  $('#state').textContent = 'Ticho 😴';
  $('#state').classList.remove('cry');
  addLog(`Kňučení skončilo (${duration >= 60 ? Math.round(duration / 60) + ' min' : Math.round(duration) + ' s'})`);
  await post('/api/nanny/cry', { phase: 'end', duration, active: e.active, peak: e.peak });
}

function draw(db) {
  const pct = (v) => Math.max(0, Math.min(100, ((v + 90) / 80) * 100)); // −90…−10 dB
  $('#lvl').style.width = pct(db) + '%';
  $('#lvl').style.background = baseline != null && db > baseline + sens ? '#d1495b' : '#4f9d69';
  if (baseline != null) $('#thr').style.left = pct(baseline + sens) + '%';
  $('#db').textContent = db.toFixed(0) + ' dB';
  $('#base').textContent = baseline != null ? 'pozadí ' + baseline.toFixed(0) + ' dB' : 'měřím…';
  $('#darkState').textContent = episode ? 'kňučí' : 'ticho';
}

async function heartbeat() {
  let battery = null;
  try { if (navigator.getBattery) battery = (await navigator.getBattery()).level; } catch {}
  post('/api/nanny/heartbeat', { listening: true, level: lastLevel, battery });
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      $('#wlWarn').classList.add('hidden');
    } else $('#wlWarn').classList.remove('hidden');
  } catch { $('#wlWarn').classList.remove('hidden'); }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && timer) requestWakeLock();
});

$('#sens').value = sens;
$('#sensV').textContent = sens + ' dB';
$('#sens').oninput = () => {
  sens = Number($('#sens').value);
  $('#sensV').textContent = sens + ' dB';
  localStorage.setItem('bea.nanny.sens', sens);
};
$('#start').onclick = start;
$('#stop').onclick = stop;
$('#darkBtn').onclick = () => { $('#dark').style.display = 'flex'; };
$('#dark').onclick = () => { $('#dark').style.display = 'none'; };

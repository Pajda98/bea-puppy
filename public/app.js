'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const LABELS = {
  wake: ['wake', 'Vzbudila se'], sleep: ['sleep', 'Usnula'], pee: ['pee', 'Čůrání'], poop: ['poop', 'Kakání'],
  accident: ['accident', 'Nehoda mimo podložku'], eat: ['eat', 'Jídlo'], treat: ['treat', 'Pamlsek'], play: ['play', 'Hra'], train: ['train', 'Trénink'],
  leave: ['leave', 'Odešli jsme'], return: ['home', 'Jsme zpět'], note: ['note', 'Poznámka'], cry: ['cry', 'Kňučení'],
};
const ATE = { all: 'snědla vše', part: 'snědla část', none: 'nesnědla nic' };
const CRY_KIND = { whine: 'Kňučení', bark: 'Štěkání', other: 'Jiný zvuk' };
const iconUrl = (type) => `/icons/${(LABELS[type] || ['note'])[0]}.png`;
function greeting() {
  const h = new Date().getHours();
  const part = h < 5 ? 'Dobrou noc' : h < 10 ? 'Dobré ráno' : h < 12 ? 'Dobré dopoledne' : h < 18 ? 'Dobré odpoledne' : 'Dobrý večer';
  return store.user ? `${part}, ${store.user}` : part;
}

const store = {
  get pin() { return localStorage.getItem('bea.pin') || ''; },
  set pin(v) { localStorage.setItem('bea.pin', v); },
  get user() { return localStorage.getItem('bea.user') || ''; },
  set user(v) { localStorage.setItem('bea.user', v); },
  get cryMode() { return localStorage.getItem('bea.cryMode') || 'nightOrAlone'; },
  set cryMode(v) { localStorage.setItem('bea.cryMode', v); },
  get napAlerts() { return localStorage.getItem('bea.nap') !== '0'; },
  set napAlerts(v) { localStorage.setItem('bea.nap', v ? '1' : '0'); },
};

let S = null; // poslední stav ze serveru
let clockOffset = 0;
let vapidKey = null;

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'x-pin': store.pin, ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    // špatný (třeba starý) PIN zapomenout, ať appka nezkouší dál a nezablokuje domácnost
    localStorage.removeItem('bea.pin');
    showLogin('Špatný PIN');
    throw new Error('401');
  }
  if (res.status === 429) {
    localStorage.removeItem('bea.pin'); // nezkoušet dál na pozadí, jinak by se blokace prodlužovala
    const min = Math.max(1, Math.ceil(Number(res.headers.get('Retry-After') || 60) / 60));
    showLogin(`Příliš mnoho špatných pokusů. Zkus to znovu za ${min} min.`);
    throw new Error('429');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.status);
  return data;
}

async function refresh() {
  if (!store.pin) return;
  try {
    S = await api('/api/state?days=8');
    clockOffset = S.now - Date.now();
    render();
  } catch (e) { console.warn(e); }
}
const now = () => Date.now() + clockOffset;

// ---------- formát ----------
const pad = (n) => String(n).padStart(2, '0');
const hm = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
function dur(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}:${pad(m % 60)}` : `0:${pad(m)}`;
}
function durWords(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
}
const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
const DAYS = ['ne', 'po', 'út', 'st', 'čt', 'pá', 'so'];

// ---------- render ----------
function render() {
  if (!S) return;
  $('#dogName').textContent = S.dog;
  document.title = S.dog;
  $('#hello').textContent = greeting();
  renderStatus();
  renderTimeline();
  renderMeals();
  renderNanny();
  if (!$('#tab-stats').classList.contains('hidden')) renderStats();
}

function renderStatus() {
  const st = S.state;
  const card = $('#statusCard');
  const limit = S.settings.awakeLimitMin * 60000;
  card.classList.toggle('asleep', st.status === 'asleep');
  window.BeaYard?.setMode(st.status === 'asleep' ? 'asleep' : 'awake');
  $('#btnWake').classList.toggle('hidden', st.status === 'awake');
  $('#btnSleep').classList.toggle('hidden', st.status === 'asleep');
  const bar = $('#progressBar');

  if (st.status === 'awake') {
    const t = now() - st.since;
    $('#statusLabel').textContent = `Vzhůru od ${hm(st.since)}`;
    $('#statusTime').textContent = dur(t);
    const pct = Math.min(100, (t / limit) * 100);
    bar.style.width = pct + '%';
    bar.style.background = pct >= 100 ? 'var(--bad)' : pct >= 80 ? 'var(--warn)' : 'var(--ok)';
    $('#statusHint').textContent =
      t < 5 * 60000 ? 'Hned po probuzení na podložku'
      : pct >= 100 ? 'Čas na šlofík – klid, podložka, pelíšek'
      : pct >= 80 ? 'Za chvíli šlofík – zklidni hru'
      : `Šlofík asi v ${hm(st.since + limit)}`;
  } else if (st.status === 'asleep') {
    const t = now() - st.since;
    $('#statusLabel').textContent = `Spí od ${hm(st.since)}`;
    $('#statusTime').textContent = dur(t);
    bar.style.width = '100%';
    bar.style.background = 'rgba(230,196,156,.45)';
    $('#statusHint').textContent = 'Psst… nebudit';
  } else {
    $('#statusLabel').textContent = 'Zatím nic nezapsáno';
    $('#statusTime').textContent = '--:--';
    bar.style.width = '0';
    $('#statusHint').textContent = 'Klepni, co Bea právě dělá';
  }

  $('#aloneBanner').classList.toggle('hidden', !st.alone);
  $('#btnLeave').classList.toggle('hidden', st.alone);
  if (st.alone) $('#aloneFor').textContent = `od ${hm(st.aloneSince)} (${durWords(now() - st.aloneSince)})`;
  $('#cryBanner').classList.toggle('hidden', !st.crying);
  if (st.crying) $('#cryFor').textContent = `od ${hm(st.cryingSince)}`;
}

function renderTimeline() {
  const from = startOfDay(now());
  const items = S.events.filter((e) => e.ts >= from).reverse();
  const ul = $('#timeline');
  ul.innerHTML = '';
  if (!items.length) {
    ul.innerHTML = '<li class="empty">Dnes zatím nic</li>';
    return;
  }
  for (const e of items) {
    const label = (LABELS[e.type] || [null, e.type])[1];
    const li = document.createElement('li');
    let extra = '';
    if (e.type === 'cry') extra = e.open ? ' – právě teď' : ` – ${e.dur >= 60 ? Math.round(e.dur / 60) + ' min' : e.dur + ' s'}`;
    if (e.type === 'eat') extra = (e.ate ? ` – ${ATE[e.ate]}` : e.bowl ? ' – miska venku' : '') + (e.topper ? ' · s přídavkem' : '');
    const shown = e.type === 'cry' ? CRY_KIND[e.kind] || label : label;
    li.innerHTML = `<span class="t">${hm(e.ts)}</span><img class="i" src="${iconUrl(e.type)}" alt="">
      <span class="l">${shown}${extra}${e.note ? `<br><span class="by">${esc(e.note)}</span>` : ''}</span>
      ${e.clip ? `<button class="play${clipPlaying === e.id ? ' on' : ''}" aria-label="Přehrát nahrávku">${clipPlaying === e.id ? '■' : '▶'}</button>` : `<span class="by">${esc(e.by || '')}</span>`}`;
    li.onclick = () => openEdit(e);
    const pb = li.querySelector('.play');
    if (pb) pb.onclick = (ev) => { ev.stopPropagation(); playClip(e.id); };
    ul.appendChild(li);
  }
}

function renderNanny() {
  const n = S.nanny;
  const p = $('#nannyPill');
  const on = n.online && n.listening;
  if (on) {
    p.className = 'pill on';
    $('#nannyText').textContent = `chůvička${n.battery != null ? ' · ' + Math.round(n.battery * 100) + ' %' : ''}`;
  } else {
    p.className = 'pill off';
    $('#nannyText').textContent = 'chůvička vyp.';
  }
  $('#nannyCard').classList.toggle('hidden', !on && !listening);
  const info = [];
  if (n.soothing) info.push('hraje ' + ({ noise: 'šum', music: 'klidná hudba', voice: 'tvůj hlas' }[n.soothing] || 'šum'));
  if (n.live && !listening) info.push('někdo poslouchá');
  if (n.battery != null) info.push(`baterie ${Math.round(n.battery * 100)} %${n.charging ? ' ⚡' : n.charging === false ? ' (není na nabíječce)' : ''}`);
  if (n.smart) info.push('rozpozná štěkání');
  $('#nannyInfo').textContent = info.join(' · ') || 'poslouchá';
  $('#btnNoise').classList.toggle('on', n.soothing === 'noise');
  $('#btnMusic').classList.toggle('on', n.soothing === 'music');
  $('#btnMusic').textContent = n.soothing === 'music' ? 'Vypnout' : 'Hudba';
  $('#btnVoice').classList.toggle('on', n.soothing === 'voice');
  $('#btnNoise').textContent = n.soothing === 'noise' ? 'Vypnout' : 'Šum';
  $('#btnVoice').textContent = n.soothing === 'voice' ? 'Vypnout' : 'Můj hlas';
  $('#btnVoice').disabled = !S.voice;
  $('#btnVoice').title = S.voice ? '' : 'Nejdřív nahraj hlas v Nastavení';
}

// ---------- živý poslech ----------
let listening = false, listenRetries = 0, listenTimer = null;
async function startListen() {
  const a = $('#liveAudio');
  try {
    const { token } = await api('/api/live/start', { method: 'POST' });
    listening = true;
    a.src = `/api/live/stream?t=${token}`;
    setListenUI('Připojuji…');
    clearTimeout(listenTimer);
    // když do 15 s nepřijde zvuk, chůvička nejspíš nic neposílá
    listenTimer = setTimeout(() => {
      if (listening && (a.paused || a.readyState < 3)) { stopListen(); toast('Chůvička neposílá zvuk. Na starém telefonu obnov stránku chůvičky.', false, 'nanny'); }
    }, 15000);
    await a.play();
    if (listening && !a.paused) setListenUI('Poslouchám');
  } catch (e) {
    if (e.name === 'AbortError') return; // přehrávání přerušeno vypnutím nebo novým připojením
    stopListen(false);
    toast(/^\d+$/.test(e.message) ? 'Poslech nejde (' + e.message + ')' : e.message, false, 'nanny');
  }
}
function stopListen(tellServer = true) {
  const a = $('#liveAudio');
  listening = false;
  listenRetries = 0;
  clearTimeout(listenTimer);
  a.pause();
  a.removeAttribute('src');
  a.load();
  setListenUI();
  if (tellServer) api('/api/live/stop', { method: 'POST' }).catch(() => {});
}
function setListenUI(text) {
  $('#btnListen').classList.toggle('on', listening);
  $('#listenText').textContent = listening ? text || 'Poslouchám' : 'Poslouchat';
}
$('#btnListen').onclick = () => (listening ? stopListen() : startListen());
$('#liveAudio').addEventListener('playing', () => { listenRetries = 0; setListenUI('Poslouchám'); });
$('#liveAudio').addEventListener('waiting', () => listening && setListenUI('Načítám…'));
// spojení spadlo (třeba se připojil další posluchač a nahrávka začala znovu) → připojit znovu
for (const evName of ['ended', 'error']) {
  $('#liveAudio').addEventListener(evName, () => {
    if (!listening) return;
    if (listenRetries++ < 3) setTimeout(() => listening && startListen(), 800);
    else { stopListen(); toast('Spojení s chůvičkou se přerušilo', false, 'nanny'); }
  });
}

// ---------- uklidnění na dálku ----------
async function soothe(kind) {
  const playing = S?.nanny.soothing === kind;
  try {
    await api('/api/soothe', { method: 'POST', body: { kind: playing ? 'stop' : kind } });
    toast(playing ? 'Vypínám uklidňování' : 'Chůvička pouští ' + { noise: 'šum', music: 'klidnou hudbu', voice: 'tvůj hlas' }[kind], false, 'nanny');
    setTimeout(refresh, 1500);
  } catch (e) { toast('Nejde: ' + e.message, false); }
}
$('#btnNoise').onclick = () => soothe('noise');
$('#btnMusic').onclick = () => soothe('music');
$('#btnVoice').onclick = () => soothe('voice');

// ---------- nahrávky kňučení ----------
let clipPlaying = null, clipAudio = null;
async function fetchAudioUrl(path) {
  const r = await fetch(path, { headers: { 'x-pin': store.pin } });
  if (!r.ok) throw new Error(r.status);
  return URL.createObjectURL(await r.blob());
}
async function playClip(id) {
  const stopIt = () => { clipAudio?.pause(); if (clipAudio) URL.revokeObjectURL(clipAudio.src); clipAudio = null; clipPlaying = null; S && renderTimeline(); };
  if (clipPlaying === id) return stopIt();
  stopIt();
  try {
    clipPlaying = id; renderTimeline();
    clipAudio = new Audio(await fetchAudioUrl('/api/clips/' + id));
    clipAudio.onended = stopIt;
    await clipAudio.play();
  } catch (e) { stopIt(); toast('Nahrávku nejde přehrát', false); }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- statistiky ----------
function sleepIntervals(events, until) {
  const out = [];
  let start = null;
  for (const e of events) {
    if (e.type === 'sleep' && start == null) start = e.ts;
    else if (e.type === 'wake' && start != null) { out.push([start, e.ts]); start = null; }
  }
  if (start != null) out.push([start, until]);
  return out;
}
function overlap([a, b], from, to) { return Math.max(0, Math.min(b, to) - Math.max(a, from)); }

// ---------- graf noci ----------
let nightOffset = 0; // 0 = poslední noc, 1 = předchozí …
function nightRange(k) {
  const t = now();
  const [sh, sm] = S.settings.nightStart.split(':').map(Number);
  const [eh, em] = S.settings.nightEnd.split(':').map(Number);
  // poslední noc, která už začala
  const start = new Date(t); start.setHours(sh, sm, 0, 0);
  if (start.getTime() > t) start.setDate(start.getDate() - 1);
  start.setDate(start.getDate() - k);
  const end = new Date(start); end.setHours(eh, em, 0, 0);
  if (end <= start) end.setDate(end.getDate() + 1);
  return [start.getTime(), end.getTime()];
}
async function renderNightChart() {
  const [from, to] = nightRange(nightOffset);
  const d = new Date(to);
  $('#nightLabel').textContent = nightOffset === 0 && now() < to ? 'Tahle noc' : `Noc na ${DAYS[d.getDay()]} ${d.getDate()}. ${d.getMonth() + 1}.`;
  $('#nightNext').disabled = nightOffset === 0;
  $('#nightPrev').disabled = nightOffset >= 6;
  const box = $('#nightChart');
  let levels = [];
  try { levels = (await api(`/api/levels?from=${from}&to=${to}`)).levels; } catch {}
  if (nightRange(nightOffset)[0] !== from) return; // mezitím přepnuto
  if (!levels.length) {
    box.innerHTML = '<div class="empty">Z téhle noci nejsou data z chůvičky.</div>';
    return;
  }
  // 5minutové sloupce: nejhlasitější okamžik nad pozadím (0–40 dB)
  const W = 600, H = 150, top = 8, bottom = 22, span = to - from, bucket = 5 * 60000;
  const n = Math.ceil(span / bucket);
  const vals = new Array(n).fill(null);
  for (const [ts, , max, , base] of levels) {
    const i = Math.floor((ts - from) / bucket);
    if (i < 0 || i >= n || base == null) continue;
    vals[i] = Math.max(vals[i] ?? 0, Math.max(0, Math.min(40, max - base)));
  }
  const x = (ts) => ((ts - from) / span) * W;
  const y = (v) => H - bottom - (v / 40) * (H - top - bottom);
  const bw = W / n;
  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Hlasitost během noci">`;
  // spánek a kňučení jako pozadí
  for (const [a, b] of sleepIntervals(S.events, now())) {
    if (b < from || a > to) continue;
    svg += `<rect x="${x(Math.max(a, from))}" y="${top}" width="${x(Math.min(b, to)) - x(Math.max(a, from))}" height="${H - top - bottom}" fill="rgba(120,100,200,.14)"/>`;
  }
  for (const e of S.events) {
    const cryEnd = e.open ? now() : e.ts + Math.max(60, e.dur || 60) * 1000;
    if (e.type !== 'cry' || e.ts > to || cryEnd < from) continue;
    const a = Math.max(e.ts, from), b = Math.min(to, cryEnd);
    svg += `<rect x="${x(a)}" y="${top}" width="${Math.max(3, x(b) - x(a))}" height="${H - top - bottom}" style="fill:var(--accent-soft)"/>`;
  }
  // mřížka po hodinách
  const h0 = new Date(from); h0.setMinutes(0, 0, 0);
  for (let h = h0.getTime() + 3600e3; h < to; h += 3600e3) {
    const hh = new Date(h).getHours();
    svg += `<line x1="${x(h)}" x2="${x(h)}" y1="${top}" y2="${H - bottom}" style="stroke:var(--line)" stroke-width="1"/>`;
    if (span <= 6 * 3600e3 || hh % 2 === 0) svg += `<text x="${x(h)}" y="${H - 6}" font-size="11" text-anchor="middle" style="fill:var(--muted)" font-weight="700">${hh}</text>`;
  }
  svg += `<line x1="0" x2="${W}" y1="${H - bottom}" y2="${H - bottom}" style="stroke:var(--line)" stroke-width="2"/>`;
  vals.forEach((v, i) => {
    if (v == null) return;
    const h = Math.max(2, H - bottom - y(v));
    svg += `<rect x="${i * bw + 1}" y="${H - bottom - h}" width="${Math.max(1, bw - 2)}" height="${h}" rx="2" style="fill:var(--accent)" opacity="${v < 6 ? 0.35 : 1}"/>`;
  });
  svg += '</svg><div class="tip hidden"></div>';
  box.innerHTML = svg;
  const tip = box.querySelector('.tip');
  const hover = (ev) => {
    const r = box.getBoundingClientRect();
    const px = Math.max(0, Math.min(r.width, (ev.touches?.[0] || ev).clientX - r.left));
    const i = Math.min(n - 1, Math.floor((px / r.width) * n));
    const v = vals[i];
    tip.classList.remove('hidden');
    tip.style.left = Math.max(40, Math.min(r.width - 40, px)) + 'px';
    tip.textContent = `${hm(from + i * bucket)}  ${v == null ? 'bez dat' : v < 6 ? 'ticho' : '+' + Math.round(v) + ' dB'}`;
  };
  box.onpointermove = hover;
  box.onpointerdown = hover;
  box.onpointerleave = () => tip.classList.add('hidden');
}
$('#nightPrev').onclick = () => { nightOffset = Math.min(6, nightOffset + 1); renderNightChart(); };
$('#nightNext').onclick = () => { nightOffset = Math.max(0, nightOffset - 1); renderNightChart(); };

function renderStats() {
  const t = now();
  if (!renderStats.chartAt || Date.now() - renderStats.chartAt > 60000) { renderStats.chartAt = Date.now(); renderNightChart(); }
  const ints = sleepIntervals(S.events, t);
  const last24 = ints.reduce((s, i) => s + overlap(i, t - 864e5, t), 0);
  $('#sleep24').textContent = ints.length ? durWords(last24) : '–';

  // sloupce po dnech
  const days = [];
  for (let k = 6; k >= 0; k--) {
    const from = startOfDay(t) - k * 864e5;
    const d = new Date(from);
    const to = Math.min(from + 864e5, t);
    days.push({ label: `${DAYS[d.getDay()]} ${d.getDate()}.`, ms: ints.reduce((s, i) => s + overlap(i, from, to), 0) });
  }
  const max = 22 * 3600e3;
  const bars = $('#sleepBars');
  bars.innerHTML = `<div class="goal" style="bottom:${(18 * 3600e3 / max) * 100}%" title="18 h"></div>`;
  for (const d of days) {
    const h = d.ms / 3600e3;
    bars.insertAdjacentHTML('beforeend', `<div class="bar"><span class="v">${h ? h.toFixed(1) : ''}</span>
      <div class="fill" style="height:${Math.min(100, (d.ms / max) * 100)}%"></div><span class="d">${d.label}</span></div>`);
  }

  // noci
  const [sh, sm] = S.settings.nightStart.split(':').map(Number);
  const [eh, em] = S.settings.nightEnd.split(':').map(Number);
  let rows = '';
  for (let k = 0; k < 7; k++) {
    const morning = new Date(startOfDay(t) - k * 864e5);
    const end = new Date(morning); end.setHours(eh, em, 0, 0);
    const start = new Date(morning); start.setDate(start.getDate() - 1); start.setHours(sh, sm, 0, 0);
    if (start.getTime() > t) continue;
    const cries = S.events.filter((e) => e.type === 'cry' && e.ts >= start && e.ts < end);
    const total = cries.reduce((s, e) => s + (e.dur || 0), 0);
    const longest = cries.reduce((m, e) => Math.max(m, e.dur || 0), 0);
    rows += `<tr><td>${DAYS[morning.getDay()]} ${morning.getDate()}.${morning.getMonth() + 1}.</td>
      <td>${cries.length}×</td><td>${total ? Math.round(total / 60) + ' min' : '–'}</td>
      <td>${longest ? (longest >= 60 ? Math.round(longest / 60) + ' min' : longest + ' s') : '–'}</td></tr>`;
  }
  $('#nightTable').innerHTML = `<table><tr><th>Noc na</th><th>Kňučení</th><th>Celkem</th><th>Nejdelší</th></tr>${rows}</table>`;

  // podložka
  let prow = '';
  for (let k = 0; k < 7; k++) {
    const from = startOfDay(t) - k * 864e5;
    const d = new Date(from);
    const ev = S.events.filter((e) => e.ts >= from && e.ts < from + 864e5);
    const c = (type) => ev.filter((e) => e.type === type).length;
    prow += `<tr><td>${DAYS[d.getDay()]} ${d.getDate()}.</td><td>${c('pee')}</td><td>${c('poop')}</td><td>${c('accident') || '–'}</td></tr>`;
  }
  // jídlo
  let mrow = '';
  const week = (k0) => {
    const ev = S.events.filter((e) => e.type === 'eat' && e.ts >= startOfDay(t) - (k0 + 6) * 864e5 && e.ts < startOfDay(t) - (k0 - 1) * 864e5);
    return { n: ev.length, top: ev.filter((e) => e.topper).length };
  };
  for (let k = 0; k < 7; k++) {
    const from = startOfDay(t) - k * 864e5;
    const d = new Date(from);
    const ev = S.events.filter((e) => e.ts >= from && e.ts < from + 864e5);
    const meals = ev.filter((e) => e.type === 'eat');
    const dots = meals.map((e) => `<i class="ate ${e.ate || 'unk'}${e.topper ? ' topper' : ''}" title="${e.ate ? ATE[e.ate] : 'nezapsáno'}${e.topper ? ', s přídavkem' : ''}"></i>`).join('');
    mrow += `<tr><td>${DAYS[d.getDay()]} ${d.getDate()}.</td><td class="dots">${dots || '–'}</td><td>${meals.filter((e) => e.topper).length || '–'}</td><td>${ev.filter((e) => e.type === 'treat').length || '–'}</td></tr>`;
  }
  $('#mealTable').innerHTML = `<table><tr><th>Den</th><th>Jídla</th><th>S přídavkem</th><th><img src="/icons/treat.png" alt="Pamlsky"></th></tr>${mrow}</table>
    <div class="legend"><span><i class="ate all"></i>vše</span><span><i class="ate part"></i>část</span><span><i class="ate none"></i>nic</span><span><i class="ate all topper"></i>s přídavkem</span></div>`;
  const w1 = week(0), w0 = week(7);
  $('#mealTrend').textContent = w1.n
    ? `Přídavek tento týden u ${w1.top} z ${w1.n} jídel${w0.n ? `, minulý týden ${w0.top} z ${w0.n}` : ''}. Cíl: postupně ubírat až na nulu.`
    : '';

  $('#pottyTable').innerHTML = `<table><tr><th>Den</th><th><img src="/icons/pee.png" alt="Čůrání"></th><th><img src="/icons/poop.png" alt="Kakání"></th><th><img src="/icons/accident.png" alt="Nehoda"></th></tr>${prow}</table>`;
}

// ---------- krmení ----------
const isPending = (e) => e.type === 'eat' && e.bowl && !e.ate && now() - e.ts < 3 * 3600e3;
function renderMeals() {
  const from = startOfDay(now());
  const today = S.events.filter((e) => e.ts >= from);
  const meals = today.filter((e) => e.type === 'eat');
  const treats = today.filter((e) => e.type === 'treat').length;
  const all = meals.filter((e) => e.ate === 'all').length;
  $('#mealInfo').textContent = meals.length || treats
    ? `dnes jídel ${meals.length}${meals.some((e) => e.ate) ? ` (celých ${all})` : ''} · pamlsků ${treats}`
    : 'dnes zatím nic';
  $('#btnTreat').lastChild.textContent = treats ? `Pamlsek · ${treats}` : 'Pamlsek';

  const pend = S.events.filter(isPending).pop();
  $('#mealPending').classList.toggle('hidden', !pend);
  if (pend) {
    const mins = Math.floor((now() - pend.ts) / 60000), lim = S.settings.bowlMin || 15;
    $('#mealPendingText').textContent = mins >= lim
      ? `Miska je venku už ${mins} min – odeber ji a zapiš, jak jedla.`
      : `Miska venku od ${hm(pend.ts)}${pend.topper ? ' (s přídavkem)' : ''} · odeber v ${hm(pend.ts + lim * 60000)}`;
    $('#mealPending').classList.toggle('late', mins >= lim);
    $('#mealPending').dataset.id = pend.id;
  }

  // dvě poslední jídla nic → upozornit na veterináře
  const done = S.events.filter((e) => e.type === 'eat' && e.ate).slice(-2);
  const refuse = done.length === 2 && done.every((e) => e.ate === 'none') && now() - done[1].ts < 24 * 3600e3;
  $('#mealWarn').classList.toggle('hidden', !refuse);
  if (refuse) $('#mealWarn').textContent = `${S.dog || 'Bea'} nesnědla dvě jídla po sobě. Když odmítá i pamlsky, je malátná, zvrací nebo má průjem, volej veterináře. Malé štěně by nemělo hladovět dlouho.`;
}
$$('#mealPending [data-ate]').forEach((b) => b.onclick = async () => {
  try {
    await api('/api/events/' + $('#mealPending').dataset.id, { method: 'PATCH', body: { ate: b.dataset.ate } });
    toast(`Jídlo · ${ATE[b.dataset.ate]}`, false, 'eat');
    refresh();
  } catch (e) { toast('Nejde: ' + e.message, false); }
});
$('#btnTreat').onclick = () => log('treat');
function openMeal() {
  const last = S?.events.filter((e) => e.type === 'eat' && (e.ate || e.bowl)).pop();
  $('#mealTopper').checked = !!last?.topper;
  $('#mealDlg').showModal();
}
$('#mealDlg').addEventListener('close', () => {
  const v = $('#mealDlg').returnValue;
  $('#mealDlg').returnValue = '';
  if (v === 'bowl' || ATE[v]) log('eat', { topper: $('#mealTopper').checked, ...(ATE[v] ? { ate: v } : {}) });
});

// ---------- zápis ----------
let lastLogged = null;
async function log(type, extra = {}) {
  if (type === 'eat' && !extra.topper && extra.topper !== false) return openMeal();
  let note;
  if (type === 'note') {
    note = prompt('Poznámka:');
    if (!note) return;
  }
  try {
    const ev = await api('/api/events', { method: 'POST', body: { type, by: store.user, note, ...extra } });
    lastLogged = ev;
    if (navigator.vibrate) navigator.vibrate(30);
    toast(`${LABELS[type][1]} · ${hm(ev.ts)}`, true, type);
    await refresh();
    window.BeaYard?.react(type);
  } catch (e) { toast('Nepovedlo se: ' + e.message, false); }
}

let toastTimer;
function toast(text, undo = true, icon = null) {
  $('#toastText').textContent = text;
  $('#toastIcon').classList.toggle('hidden', !icon);
  if (icon) $('#toastIcon').src = LABELS[icon] ? iconUrl(icon) : `/icons/${icon}.png`;
  $('#toastUndo').classList.toggle('hidden', !undo);
  $('#toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.add('hidden'), 5000);
}
$('#toastUndo').onclick = async () => {
  if (!lastLogged) return;
  await api('/api/events/' + lastLogged.id, { method: 'DELETE' });
  lastLogged = null;
  $('#toast').classList.add('hidden');
  refresh();
};

let editing = null;
function openEdit(e) {
  editing = e;
  const d = new Date(e.ts);
  $('#editTitle').innerHTML = `<img src="${iconUrl(e.type)}" alt="">${esc(LABELS[e.type]?.[1] || e.type)}`;
  $('#editTime').value = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  $('#editDate').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  $('#editNote').value = e.note || '';
  $('#editMeal').classList.toggle('hidden', e.type !== 'eat');
  $('#editAte').value = e.ate || '';
  $('#editTopper').checked = !!e.topper;
  $('#editDlg').showModal();
}
$('#editDlg').addEventListener('close', async () => {
  const action = $('#editDlg').returnValue;
  if (!editing) return;
  const id = editing.id, editType = editing.type;
  editing = null;
  try {
    if (action === 'delete') {
      if (!confirm('Opravdu smazat?')) return;
      await api('/api/events/' + id, { method: 'DELETE' });
    } else if (action === 'save') {
      const [y, mo, da] = $('#editDate').value.split('-').map(Number);
      const [h, mi] = $('#editTime').value.split(':').map(Number);
      const ts = new Date(y, mo - 1, da, h, mi).getTime();
      await api('/api/events/' + id, { method: 'PATCH', body: { ts, note: $('#editNote').value, ...(editType === 'eat' ? { ate: $('#editAte').value, topper: $('#editTopper').checked } : {}) } });
    }
    refresh();
  } catch (e) { toast('Chyba: ' + e.message, false); }
});

document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-log]');
  if (b) log(b.dataset.log);
  const t = ev.target.closest('[data-tab]');
  if (t) {
    $$('.tabs button').forEach((x) => x.classList.toggle('active', x === t));
    $$('.tab').forEach((s) => s.classList.toggle('hidden', s.id !== 'tab-' + t.dataset.tab));
    if (t.dataset.tab === 'stats') { renderStats.chartAt = 0; renderStats(); }
    if (t.dataset.tab === 'settings') fillSettings();
    window.scrollTo(0, 0);
  }
});

// ---------- přihlášení ----------
function showLogin(err = '') {
  $('#login').classList.remove('hidden');
  $('#loginErr').textContent = err;
  $('#loginUser').value = store.user;
}
$('#loginBtn').onclick = async () => {
  const user = $('#loginUser').value.trim();
  const pin = $('#loginPin').value.trim();
  if (!user || !pin) return ($('#loginErr').textContent = 'Vyplň jméno i PIN');
  store.user = user;
  store.pin = pin;
  try {
    await api('/api/state?days=1');
    $('#login').classList.add('hidden');
    refresh();
  } catch { /* showLogin už proběhlo */ }
};

// ---------- nastavení ----------
function fillSettings() {
  $('#setUser').value = store.user;
  $('#setCryMode').value = store.cryMode;
  $('#setNap').checked = store.napAlerts;
  if (S) {
    $('#sAwake').value = S.settings.awakeLimitMin;
    $('#sRepeat').value = S.settings.napRepeatMin;
    $('#sNightStart').value = S.settings.nightStart.padStart(5, '0');
    $('#sNightEnd').value = S.settings.nightEnd.padStart(5, '0');
    $('#sLongCry').value = S.settings.longCryMin;
    $('#sAutoSoothe').value = S.settings.autoSoothe || 'off';
    $('#sSootheMin').value = S.settings.sootheMin || 10;
    $('#sBowlMin').value = S.settings.bowlMin || 15;
    $('#sSootheVol').value = S.settings.sootheVol ?? 50;
    $('#sSootheVolVal').textContent = $('#sSootheVol').value + ' %';
  }
  renderVoice();
  $('#nannyLink').href = location.origin + '/chuvicka';
  $('#nannyLink').textContent = location.origin + '/chuvicka';
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  $('#iosHint').classList.toggle('hidden', !(ios && !standalone));
  updatePushUI();
}
$('#setUser').onchange = () => { store.user = $('#setUser').value.trim(); resubscribe(); };
$('#setCryMode').onchange = () => { store.cryMode = $('#setCryMode').value; resubscribe(); };
$('#setNap').onchange = () => { store.napAlerts = $('#setNap').checked; resubscribe(); };
$('#sSootheVol').oninput = () => { $('#sSootheVolVal').textContent = $('#sSootheVol').value + ' %'; };
$('#sSootheVol').onchange = async () => {
  try {
    await api('/api/settings', { method: 'POST', body: { sootheVol: +$('#sSootheVol').value } });
    toast(S?.nanny?.soothing ? 'Hlasitost změněna i na chůvičce' : 'Hlasitost uložena', false, 'settings');
  } catch (e) { toast('Chyba: ' + e.message, false); }
};
$('#btnSaveSettings').onclick = async () => {
  try {
    await api('/api/settings', { method: 'POST', body: {
      awakeLimitMin: +$('#sAwake').value, napRepeatMin: +$('#sRepeat').value,
      nightStart: $('#sNightStart').value, nightEnd: $('#sNightEnd').value, longCryMin: +$('#sLongCry').value,
      autoSoothe: $('#sAutoSoothe').value, sootheMin: +$('#sSootheMin').value, sootheVol: +$('#sSootheVol').value, bowlMin: +$('#sBowlMin').value,
    } });
    toast('Uloženo', false, 'settings');
    refresh();
  } catch (e) { toast('Chyba: ' + e.message, false); }
};
$('#btnLogout').onclick = async () => {
  if (!confirm('Odhlásit tento telefon?')) return;
  const sub = await getSub();
  if (sub) { await api('/api/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {}); await sub.unsubscribe(); }
  localStorage.removeItem('bea.pin');
  location.reload();
};

// ---------- můj hlas ----------
function renderVoice() {
  const v = S?.voice;
  $('#voiceInfo').textContent = v ? `Nahráno ${new Date(v.ts).toLocaleDateString('cs')}${v.by ? ' · ' + v.by : ''}` : 'Zatím nic nenahráno.';
  $('#btnPlayVoice').classList.toggle('hidden', !v);
  $('#btnRecVoice').textContent = recorder ? 'Hotovo' : v ? 'Nahrát znovu' : 'Nahrát hlas';
}
let recorder = null, recTimer = null;
$('#btnRecVoice').onclick = async () => {
  if (recorder) { recorder.stop(); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { return toast('Bez mikrofonu to nejde', false); }
  const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
  const chunks = [];
  recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = async () => {
    clearTimeout(recTimer);
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(chunks, { type: (recorder.mimeType || type || 'audio/webm').split(';')[0] });
    recorder = null;
    renderVoice();
    try {
      const r = await fetch('/api/voice?by=' + encodeURIComponent(store.user), { method: 'POST', headers: { 'x-pin': store.pin, 'Content-Type': blob.type }, body: blob });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
      toast('Hlas uložen', false, 'nanny');
      await refresh();
      renderVoice();
    } catch (e) { toast('Neuloženo: ' + e.message, false); }
  };
  recorder.start();
  recTimer = setTimeout(() => recorder?.stop(), 30000);
  renderVoice();
  toast('Nahrávám… mluv klidně, pak klepni na Hotovo', false, 'nanny');
};
$('#btnPlayVoice').onclick = async () => {
  try { const a = new Audio(await fetchAudioUrl('/api/voice')); a.onended = () => URL.revokeObjectURL(a.src); await a.play(); }
  catch { toast('Nejde přehrát', false); }
};

// ---------- push ----------
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
function b64ToU8(b64) {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
async function getSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}
async function updatePushUI() {
  const st = $('#pushStatus');
  if (!pushSupported()) {
    st.textContent = 'Tento prohlížeč notifikace nepodporuje (na iPhonu přidej appku na plochu, potřeba iOS 16.4+). Appka musí běžet přes https.';
    $('#btnPush').disabled = true;
    return;
  }
  const sub = await getSub();
  $('#btnPush').textContent = sub ? 'Vypnout notifikace' : 'Zapnout notifikace';
  $('#btnPush').classList.toggle('primary', !sub);
  $('#btnTestPush').classList.toggle('hidden', !sub);
  st.textContent = sub ? 'Notifikace jsou zapnuté.' : Notification.permission === 'denied'
    ? 'Notifikace jsou zakázané v nastavení prohlížeče/telefonu.' : 'Notifikace jsou vypnuté.';
}
async function resubscribe() {
  const sub = await getSub();
  if (sub) await api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), user: store.user, cryMode: store.cryMode, napAlerts: store.napAlerts } });
}
$('#btnPush').onclick = async () => {
  try {
    const existing = await getSub();
    if (existing) {
      await api('/api/unsubscribe', { method: 'POST', body: { endpoint: existing.endpoint } });
      await existing.unsubscribe();
    } else {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') throw new Error('Notifikace nebyly povoleny');
      if (!vapidKey) vapidKey = (await (await fetch('/api/hello')).json()).vapidPublicKey;
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(vapidKey) });
      await api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), user: store.user, cryMode: store.cryMode, napAlerts: store.napAlerts } });
    }
  } catch (e) { toast(e.message, false); }
  updatePushUI();
};
$('#btnTestPush').onclick = async () => {
  const sub = await getSub();
  if (sub) await api('/api/test-push', { method: 'POST', body: { endpoint: sub.endpoint } });
  toast('Odesláno – za pár vteřin by měla přijít notifikace', false);
};

// ---------- start ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(console.warn);
if (!store.pin) showLogin();
else refresh();
setInterval(refresh, 15000);
setInterval(() => S && renderStatus(), 1000 * 20);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

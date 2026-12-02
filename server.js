// Bea – štěněcí spánkový trenér. Server pro Raspberry Pi.
// Bez npm závislostí: stačí Node.js 18+.  Spuštění:  BEA_PIN=1234 node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('./lib/webpush');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PIN = String(process.env.BEA_PIN || '');
const DATA_DIR = process.env.BEA_DATA || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const CLIPS_DIR = path.join(DATA_DIR, 'clips');
const LEVELS_DIR = path.join(DATA_DIR, 'levels');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SUBJECT = process.env.BEA_CONTACT || 'mailto:bea@example.com';
const DOG = process.env.BEA_DOG || 'Bea';

if (!PIN) {
  console.error('Nastav PIN pro rodinu:  BEA_PIN=1234 node server.js');
  process.exit(1);
}

// ---------- data ----------
const DEFAULT_SETTINGS = {
  awakeLimitMin: 60, // po kolika minutách bdění připomenout šlofík
  napRepeatMin: 15, // opakování připomínky
  nightStart: '21:00',
  nightEnd: '05:30',
  longCryMin: 3, // upozornit, když kňučení trvá déle
  nannyOfflineMin: 5,
  autoSoothe: 'off', // off | noise | music | voice – při kňučení v noci pustit chůvičkou šum / hudbu / hlas
  sootheMin: 10,
  sootheVol: 50, // hlasitost uklidnění v % (50 = výchozí)
  bowlMin: 15, // po kolika minutách připomenout odebrání misky
};

let db = {
  settings: { ...DEFAULT_SETTINGS },
  events: [], // {id, type, ts, by, note?, dur?, peak?, open?}
  subs: [], // {endpoint, keys, user, cryMode, napAlerts}
  vapid: null,
  meta: {}, // napPush, longCryPushed, nannyOfflinePushed ...
};

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(CLIPS_DIR, { recursive: true });
fs.mkdirSync(LEVELS_DIR, { recursive: true });
if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db = { ...db, ...loaded, settings: { ...DEFAULT_SETTINGS, ...(loaded.settings || {}) } };
  } catch (e) {
    console.error('Nelze načíst db.json:', e.message);
    process.exit(1);
  }
}
if (!db.vapid) db.vapid = webpush.generateVapidKeys();
db.meta = db.meta || {};

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const cutoff = Date.now() - 120 * 864e5; // ponechat 120 dní
    db.events = db.events.filter((e) => e.ts >= cutoff);
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DB_FILE);
  }, 300);
}
save();

// ---------- odvozený stav ----------
const sorted = () => [...db.events].sort((a, b) => a.ts - b.ts);

function getState() {
  let sleepEv = null;
  let aloneEv = null;
  let openCry = null;
  for (const e of sorted()) {
    if (e.type === 'wake' || e.type === 'sleep') sleepEv = e;
    if (e.type === 'leave' || e.type === 'return') aloneEv = e;
    if (e.type === 'cry' && e.open) openCry = e;
  }
  return {
    status: sleepEv ? (sleepEv.type === 'wake' ? 'awake' : 'asleep') : 'unknown',
    since: sleepEv ? sleepEv.ts : null,
    statusEventId: sleepEv ? sleepEv.id : null,
    alone: !!(aloneEv && aloneEv.type === 'leave'),
    aloneSince: aloneEv && aloneEv.type === 'leave' ? aloneEv.ts : null,
    crying: !!openCry,
    cryingSince: openCry ? openCry.ts : null,
  };
}

function minutesOfDay(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
}
function isNight(date = new Date()) {
  const now = date.getHours() * 60 + date.getMinutes();
  const s = minutesOfDay(db.settings.nightStart);
  const e = minutesOfDay(db.settings.nightEnd);
  return s > e ? now >= s || now < e : now >= s && now < e;
}

const nanny = { lastSeen: 0, listening: false, level: null, battery: null, charging: null, soothing: null, smart: false, canLive: null };
// otisk souboru chůvičky – když se po nasazení změní, chůvička se sama obnoví
const NANNY_BUILD = crypto.createHash('sha1').update(fs.readFileSync(path.join(__dirname, 'public', 'nanny.js'))).digest('hex').slice(0, 10);
const activity = []; // [{ts, frac}] podíl hlasitých rámců z heartbeatů za posledních pár minut

// ---------- push ----------
async function pushTo(filterFn, payload, opts) {
  const targets = db.subs.filter(filterFn);
  await Promise.all(
    targets.map(async (s) => {
      try {
        const code = await webpush.send(s, payload, db.vapid, SUBJECT, opts);
        if (code === 404 || code === 410) {
          db.subs = db.subs.filter((x) => x.endpoint !== s.endpoint);
          save();
        } else if (code >= 400) {
          console.warn('Push selhal', code, s.user);
        }
      } catch (e) {
        console.warn('Push chyba', s.user, e.message);
      }
    })
  );
  return targets.length;
}

function wantsCry(sub, st) {
  const mode = sub.cryMode || 'nightOrAlone';
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  return isNight() || st.alone;
}

// ---------- kontrolní smyčka ----------
function tick() {
  const now = Date.now();
  const st = getState();
  const s = db.settings;

  // 1) Připomínka šlofíku
  if (st.status === 'awake' && !st.alone) {
    const awakeMin = (now - st.since) / 60000;
    const np = db.meta.napPush || {};
    const firstDue = awakeMin >= s.awakeLimitMin && np.eventId !== st.statusEventId;
    const repeatDue =
      np.eventId === st.statusEventId && now - np.ts >= s.napRepeatMin * 60000;
    if (firstDue || repeatDue) {
      db.meta.napPush = { eventId: st.statusEventId, ts: now };
      save();
      pushTo((x) => x.napAlerts !== false, {
        title: `${DOG} je vzhůru ${Math.round(awakeMin)} min`,
        body: 'Čas na šlofík 😴 Podložka, pak do pelíšku a klid.',
        tag: 'nap',
        url: '/',
      }, { topic: 'nap', ttl: 900 });
    }
  }

  // 1b) Odebrat misku – jen tomu, kdo misku dal (když má notifikace), jinak všem
  const bowl = db.events.find((e) => e.type === 'eat' && e.bowl && !e.ate && !e.bowlPushed
    && now - e.ts >= (s.bowlMin || 15) * 60000 && now - e.ts < 3 * 3600e3);
  if (bowl) {
    bowl.bowlPushed = true;
    save();
    const mine = db.subs.some((x) => x.user && x.user === bowl.by);
    pushTo((x) => !mine || x.user === bowl.by, {
      title: 'Odeber misku',
      body: `Miska je venku ${s.bowlMin || 15} min. Klepni a zapiš, jak ${DOG} jedla.`,
      tag: 'bowl',
      url: '/',
    }, { topic: 'bowl', ttl: 1800 });
  }

  // 2) Dlouhé kňučení
  if (st.crying) {
    const cry = db.events.find((e) => e.type === 'cry' && e.open);
    const mins = (now - cry.ts) / 60000;
    if (mins >= s.longCryMin && !cry.longPushed) {
      cry.longPushed = true;
      save();
      pushTo((x) => wantsCry(x, st), {
        title: `${DOG} kňučí už ${Math.round(mins)} min`,
        body: st.alone ? 'Je doma sama.' : 'Možná potřebuje podložku nebo vodu?',
        tag: 'cry',
        url: '/',
      }, { topic: 'cry', ttl: 600 });
    }
    // chůvička se odmlčela uprostřed kňučení → uzavřít epizodu
    if (now - nanny.lastSeen > 2 * 60000) closeCry({ duration: (nanny.lastSeen - cry.ts) / 1000 });
  }

  // 3) Chůvička offline
  const offlineMin = (now - nanny.lastSeen) / 60000;
  if (nanny.listening && nanny.lastSeen && offlineMin >= s.nannyOfflineMin) {
    if (!db.meta.nannyOfflinePushed && (isNight() || st.alone)) {
      db.meta.nannyOfflinePushed = true;
      save();
      pushTo((x) => (x.cryMode || 'nightOrAlone') !== 'never', {
        title: 'Chůvička se odmlčela',
        body: 'Starý telefon neposílá data. Zkontroluj nabíječku a Wi-Fi.',
        tag: 'nanny',
        url: '/',
      }, { topic: 'nanny' });
    }
  }

  // 4) Baterie a nabíječka chůvičky
  const nannyOn = nanny.listening && now - nanny.lastSeen < 2 * 60000;
  const nannySubs = (x) => (x.cryMode || 'nightOrAlone') !== 'never';
  if (nannyOn && nanny.charging === false) {
    nanny.unpluggedSince = nanny.unpluggedSince || now;
    if (now - nanny.unpluggedSince > 2 * 60000 && !db.meta.chargePushed) {
      db.meta.chargePushed = true;
      save();
      pushTo(nannySubs, {
        title: 'Chůvička není na nabíječce',
        body: nanny.battery != null ? `Baterie ${Math.round(nanny.battery * 100)} %. Připoj starý telefon ke kabelu.` : 'Připoj starý telefon ke kabelu.',
        tag: 'battery',
        url: '/',
      }, { topic: 'battery' });
    }
  }
  if (nannyOn && nanny.battery != null && nanny.battery < 0.2 && nanny.charging !== true && !db.meta.lowBatteryPushed) {
    db.meta.lowBatteryPushed = true;
    save();
    pushTo(nannySubs, {
      title: `Chůvičce dochází baterie (${Math.round(nanny.battery * 100)} %)`,
      body: 'Bez nabíječky brzy přestane hlídat.',
      tag: 'battery',
      url: '/',
    }, { topic: 'battery' });
  }

  // 5) Asi se vzbudila: zapsaný spánek, ale chůvička slyší delší ruch
  while (activity.length && now - activity[0].ts > 5 * 60000) activity.shift();
  if (st.status === 'asleep' && now - st.since > 10 * 60000 && db.meta.wakePush?.eventId !== st.statusEventId) {
    const recent = activity.filter((a) => now - a.ts < 2 * 60000 && a.ts > st.since);
    const busy = recent.length >= 4 && recent.reduce((a, b) => a + b.frac, 0) / recent.length >= 0.2;
    const cry = st.crying && now - st.cryingSince > 60000;
    if (busy || cry) {
      const token = crypto.randomBytes(16).toString('hex');
      db.meta.wakePush = { eventId: st.statusEventId, ts: now, token };
      save();
      pushTo((x) => x.napAlerts !== false || wantsCry(x, st), {
        title: `${DOG} se asi vzbudila`,
        body: cry ? 'Chůvička slyší kňučení. Je čas vstávat?' : 'Chůvička slyší delší ruch. Je vzhůru?',
        tag: 'wake',
        url: '/',
        actions: [{ action: 'wake', title: 'Zapsat probuzení' }],
        actionToken: token,
      }, { topic: 'wake', ttl: 1800 });
    }
  }
}
setInterval(tick, 30000);

function closeCry({ duration, peak, active }) {
  const cry = db.events.find((e) => e.type === 'cry' && e.open);
  if (!cry) return null;
  delete cry.open;
  delete cry.longPushed;
  cry.dur = Math.max(1, Math.round(duration ?? (Date.now() - cry.ts) / 1000));
  if (peak != null) cry.peak = Math.round(peak);
  if (active != null) cry.active = Math.round(active);
  save();
  return cry;
}

// ---------- příkazy pro chůvičku (long-poll) ----------
let cmdQueue = [];
let cmdWaiters = [];
function sendCmd(cmd) {
  cmdQueue.push({ ...cmd, ts: Date.now() });
  cmdQueue = cmdQueue.slice(-10);
  const w = cmdWaiters;
  cmdWaiters = [];
  w.forEach((fn) => fn());
}
function takeCmds(req) {
  return new Promise((resolve) => {
    let t;
    const done = () => {
      clearTimeout(t);
      cmdWaiters = cmdWaiters.filter((x) => x !== done);
      const q = cmdQueue.filter((c) => Date.now() - c.ts < 60000);
      cmdQueue = [];
      resolve(q);
    };
    if (cmdQueue.length) return done();
    t = setTimeout(done, 25000);
    cmdWaiters.push(done);
    req.on('close', () => { clearTimeout(t); cmdWaiters = cmdWaiters.filter((x) => x !== done); });
  });
}

function soothe(kind, minutes = db.settings.sootheMin) {
  if (kind === 'voice' && !db.meta.voice) kind = 'noise';
  sendCmd({ type: 'soothe', kind, minutes, vol: db.settings.sootheVol ?? 50 });
}

// ---------- živý poslech: chůvička posílá 1s kousky nahrávky, server je přeposílá posluchačům ----------
// Nový posluchač potřebuje začátek nahrávky (hlavičku WebM). Kdo přijde do 6 s od začátku, dostane
// i to, co už bylo; později příchozí spustí novou nahrávku a ostatní se automaticky připojí znovu.
const live = { id: null, type: 'audio/webm', started: 0, chunks: [], listeners: new Set(), idleSince: 0, lastChunk: 0 };
const liveTokens = new Map(); // token → expirace
function startLive() {
  for (const r of live.listeners) r.end();
  Object.assign(live, { id: crypto.randomUUID(), started: Date.now(), chunks: [], listeners: new Set(), idleSince: Date.now(), lastChunk: 0 });
  sendCmd({ type: 'live', id: live.id });
}
function stopLive() {
  if (!live.id) return;
  for (const r of live.listeners) r.end();
  live.listeners = new Set();
  sendCmd({ type: 'live-stop', id: live.id });
  live.id = null;
  live.chunks = [];
}
setInterval(() => {
  const now = Date.now();
  if (live.id && !live.listeners.size && now - live.idleSince > 10000) stopLive();
  if (live.id && now - live.started > 30 * 60000) stopLive();
  for (const [t, exp] of liveTokens) if (exp < now) liveTokens.delete(t);
}, 3000).unref();

// ---------- graf noci: minutové hlasitosti v souborech po dnech ----------
let lastLevelTs = 0;
const dayKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
function storeLevels(rows) {
  const byDay = {};
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 4 || !r.slice(0, 4).every(Number.isFinite)) continue;
    const [ts, avg, max, loud, base] = r.map(Number);
    if (ts <= lastLevelTs || ts > Date.now() + 60000) continue;
    lastLevelTs = ts;
    (byDay[dayKey(ts)] ||= []).push(JSON.stringify([ts, Math.round(avg), Math.round(max), Math.round(loud), Number.isFinite(base) ? Math.round(base) : null]));
  }
  for (const [day, lines] of Object.entries(byDay)) fs.appendFile(path.join(LEVELS_DIR, day + '.jsonl'), lines.join('\n') + '\n', () => {});
}
function readLevels(from, to) {
  const out = [];
  const days = new Set();
  for (let t = from; t <= to + 864e5; t += 3600e3) days.add(dayKey(Math.min(t, to)));
  for (const day of days) {
    const f = path.join(LEVELS_DIR, day + '.jsonl');
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      try { const r = JSON.parse(line); if (r[0] >= from && r[0] <= to) out.push(r); } catch {}
    }
  }
  const seen = new Set();
  return out.sort((a, b) => a[0] - b[0]).filter((r) => !seen.has(r[0]) && seen.add(r[0]));
}

// úklid starých záznamů: klipy 30 dní, hlasitosti 14 dní
function cleanupFiles() {
  const now = Date.now();
  for (const f of fs.readdirSync(CLIPS_DIR)) {
    const ev = db.events.find((e) => e.id === f);
    if (!ev || now - ev.ts > 30 * 864e5) {
      fs.rm(path.join(CLIPS_DIR, f), () => {});
      if (ev) { delete ev.clip; delete ev.clipType; save(); }
    }
  }
  for (const f of fs.readdirSync(LEVELS_DIR)) {
    if (now - fs.statSync(path.join(LEVELS_DIR, f)).mtimeMs > 14 * 864e5) fs.rm(path.join(LEVELS_DIR, f), () => {});
  }
}
setInterval(cleanupFiles, 3600e3).unref();
setTimeout(cleanupFiles, 5000).unref();

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.bin': 'application/octet-stream',
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100_000) {
        reject(new Error('too big'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('bad json'));
      }
    });
  });
}

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new Error('too big')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const audioType = (req) => {
  const t = String(req.headers['content-type'] || '').split(';')[0].trim();
  return /^audio\/(webm|mp4|ogg|mpeg|aac|wav)$/.test(t) ? t : 'audio/webm';
};
function sendFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'Nenalezeno' });
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'Content-Length': data.length });
    res.end(data);
  });
}

function pinOk(req) {
  const given = Buffer.from(String(req.headers['x-pin'] || ''));
  const want = Buffer.from(PIN);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// ---------- omezení pokusů o PIN ----------
// Po 5 špatných pokusech z jedné IP je IP zablokovaná na 15 min, každé další zablokování 2× déle (max 24 h).
// Když přijde hodně špatných pokusů celkově (útok z více adres), stačí neznámé IP jeden špatný pokus.
// IP, ze které se někdo v posledních 30 dnech správně přihlásil („důvěryhodná“, typicky domov),
// se se správným PINem dostane dovnitř i během blokace – překlep v rodině tak nezablokuje chůvičku.
const LIMIT = {
  maxFails: 5,
  windowMs: 15 * 60000,
  lockMs: 15 * 60000,
  maxLockMs: 24 * 3600e3,
  globalWindowMs: 3600e3,
  globalMaxFails: 20,
  trustMs: 30 * 864e5,
  alertEveryMs: 3600e3,
};
const fails = new Map(); // ip → { count, first, lockUntil, locks }
const trusted = new Map(); // ip → čas posledního úspěšného přihlášení
let globalFails = []; // časy špatných pokusů
let lastAlert = 0;

function clientIp(req) {
  const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const local = remote === '127.0.0.1' || remote === '::1';
  // Za Cloudflare tunelem chodí vše z localhostu, skutečnou adresu posílá Cloudflare v hlavičce.
  const cf = local && req.headers['cf-connecting-ip'];
  return String(cf || remote).slice(0, 64);
}
const isTrusted = (ip, now) => now - (trusted.get(ip) || 0) < LIMIT.trustMs;

function checkAuth(req) {
  const now = Date.now();
  const ip = clientIp(req);
  const ok = pinOk(req);
  const rec = fails.get(ip);
  const locked = rec && rec.lockUntil > now;

  if (locked && !(ok && isTrusted(ip, now))) {
    return { ok: false, code: 429, retryAfter: Math.ceil((rec.lockUntil - now) / 1000) };
  }
  if (ok) {
    trusted.set(ip, now);
    fails.delete(ip);
    return { ok: true };
  }

  // špatný PIN
  globalFails = globalFails.filter((t) => now - t < LIMIT.globalWindowMs);
  globalFails.push(now);
  const r = rec && now - rec.first < LIMIT.windowMs ? rec : { count: 0, first: now, lockUntil: 0, locks: rec?.locks || 0 };
  r.count++;
  const underAttack = globalFails.length >= LIMIT.globalMaxFails && !isTrusted(ip, now);
  if (r.count >= LIMIT.maxFails || underAttack) {
    const lockMs = Math.min(LIMIT.maxLockMs, LIMIT.lockMs * 2 ** r.locks);
    r.lockUntil = now + lockMs;
    r.locks++;
    r.count = 0;
    r.first = now;
    console.warn(`PIN: ${ip} zablokována na ${Math.round(lockMs / 60000)} min (celkem špatných pokusů za hodinu: ${globalFails.length})`);
    if (!isTrusted(ip, now) && now - lastAlert > LIMIT.alertEveryMs) {
      lastAlert = now;
      pushTo(() => true, {
        title: 'Někdo zkouší PIN',
        body: `Za poslední hodinu ${globalFails.length} špatných pokusů o přihlášení. Adresa je zablokovaná. Zvaž delší PIN.`,
        tag: 'pin',
        url: '/',
      }, { topic: 'pin' });
    }
  }
  fails.set(ip, r);
  if (r.lockUntil > now) return { ok: false, code: 429, retryAfter: Math.ceil((r.lockUntil - now) / 1000) };
  return { ok: false, code: 401 };
}

// úklid, ať mapy nerostou donekonečna
setInterval(() => {
  const now = Date.now();
  for (const [ip, r] of fails) if (r.lockUntil < now && now - r.first > LIMIT.maxLockMs) fails.delete(ip);
  for (const [ip, t] of trusted) if (now - t > LIMIT.trustMs) trusted.delete(ip);
}, 3600e3).unref();

const EVENT_TYPES = new Set([
  'wake', 'sleep', 'pee', 'poop', 'accident', 'eat', 'treat', 'play', 'train', 'leave', 'return', 'note',
]);
const ATE = new Set(['all', 'part', 'none']);
const clean = (s, n = 40) => String(s || '').slice(0, n);

async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/hello' && m === 'GET') {
    return json(res, 200, { dog: DOG, vapidPublicKey: db.vapid.publicKey });
  }
  // akce z notifikace (service worker nemá PIN, má jednorázový token)
  if (p === '/api/push-action' && m === 'POST') {
    const b = await readBody(req);
    const wp = db.meta.wakePush;
    const tok = Buffer.from(String(b.token || ''));
    const want = Buffer.from(String(wp?.token || ''));
    if (!wp || !want.length || b.action !== 'wake' || tok.length !== want.length || !crypto.timingSafeEqual(tok, want)) {
      return json(res, 403, { error: 'Neplatný odkaz' });
    }
    delete wp.token;
    const st = getState();
    if (st.status !== 'asleep' || st.statusEventId !== wp.eventId) { save(); return json(res, 200, { ok: true, already: true }); }
    const ev = { id: crypto.randomUUID(), type: 'wake', ts: Date.now(), by: 'z notifikace' };
    db.events.push(ev);
    save();
    return json(res, 200, { ok: true, event: ev });
  }

  // živý stream pro <audio> (element neumí poslat PIN v hlavičce, proto krátkodobý token)
  if (p === '/api/live/stream' && m === 'GET') {
    const t = url.searchParams.get('t') || '';
    if (!liveTokens.has(t) || !live.id) return json(res, 403, { error: 'Poslech skončil' });
    res.writeHead(200, { 'Content-Type': live.type, 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    for (const c of live.chunks) res.write(c);
    live.listeners.add(res);
    req.on('close', () => { live.listeners.delete(res); if (!live.listeners.size) live.idleSince = Date.now(); });
    return;
  }

  const auth = checkAuth(req);
  if (auth.code === 429) {
    res.setHeader('Retry-After', String(auth.retryAfter));
    return json(res, 429, { error: 'Příliš mnoho pokusů', retryAfter: auth.retryAfter });
  }
  if (!auth.ok) return json(res, 401, { error: 'Špatný PIN' });

  if (p === '/api/state' && m === 'GET') {
    const days = Math.min(60, Number(url.searchParams.get('days') || 8));
    const since = Date.now() - days * 864e5;
    return json(res, 200, {
      dog: DOG,
      now: Date.now(),
      state: getState(),
      night: isNight(),
      settings: db.settings,
      nanny: { ...nanny, online: Date.now() - nanny.lastSeen < 60000, live: live.listeners.size },
      voice: db.meta.voice || null,
      events: sorted().filter((e) => e.ts >= since),
    });
  }

  if (p === '/api/events' && m === 'POST') {
    const b = await readBody(req);
    if (!EVENT_TYPES.has(b.type)) return json(res, 400, { error: 'Neznámý typ' });
    const ts = Number.isFinite(b.ts) && b.ts <= Date.now() + 60000 ? b.ts : Date.now();
    const ev = { id: crypto.randomUUID(), type: b.type, ts, by: clean(b.by) };
    if (b.note) ev.note = clean(b.note, 300);
    if (b.type === 'eat') {
      // bez výsledku = miska je venku, výsledek se doplní později
      if (ATE.has(b.ate)) ev.ate = b.ate; else ev.bowl = true;
      if (b.topper) ev.topper = true;
    }
    db.events.push(ev);
    if (b.type === 'return') delete db.meta.nannyOfflinePushed;
    save();
    return json(res, 200, ev);
  }

  const evMatch = p.match(/^\/api\/events\/([\w-]+)$/);
  if (evMatch) {
    const ev = db.events.find((e) => e.id === evMatch[1]);
    if (!ev) return json(res, 404, { error: 'Nenalezeno' });
    if (m === 'DELETE') {
      db.events = db.events.filter((e) => e !== ev);
      save();
      return json(res, 200, { ok: true });
    }
    if (m === 'PATCH') {
      const b = await readBody(req);
      if (Number.isFinite(b.ts) && b.ts <= Date.now() + 60000) ev.ts = b.ts;
      if (typeof b.note === 'string') ev.note = clean(b.note, 300);
      if (ev.type === 'eat') {
        if (ATE.has(b.ate)) { ev.ate = b.ate; ev.ateTs ??= Date.now(); }
        else if (b.ate === '') delete ev.ate;
        if (typeof b.topper === 'boolean') { if (b.topper) ev.topper = true; else delete ev.topper; }
      }
      save();
      return json(res, 200, ev);
    }
  }

  if (p === '/api/settings' && m === 'POST') {
    const b = await readBody(req);
    const s = db.settings;
    const num = (k, lo, hi) => {
      if (b[k] != null && Number(b[k]) >= lo && Number(b[k]) <= hi) s[k] = Number(b[k]);
    };
    num('awakeLimitMin', 15, 240);
    num('napRepeatMin', 5, 120);
    num('longCryMin', 1, 60);
    num('nannyOfflineMin', 2, 60);
    num('sootheMin', 1, 60);
    num('bowlMin', 5, 60);
    const oldVol = s.sootheVol;
    num('sootheVol', 5, 100);
    if (s.sootheVol !== oldVol && nanny.soothing) sendCmd({ type: 'soothe-vol', vol: s.sootheVol });
    if (['off', 'noise', 'music', 'voice'].includes(b.autoSoothe)) s.autoSoothe = b.autoSoothe;
    for (const k of ['nightStart', 'nightEnd']) {
      if (/^\d{1,2}:\d{2}$/.test(b[k] || '')) s[k] = b[k];
    }
    save();
    return json(res, 200, s);
  }

  if (p === '/api/subscribe' && m === 'POST') {
    const b = await readBody(req);
    const sub = b.subscription;
    if (!sub || !/^https:\/\//.test(sub.endpoint || '') || !sub.keys?.p256dh || !sub.keys?.auth) {
      return json(res, 400, { error: 'Neplatné předplatné' });
    }
    db.subs = db.subs.filter((x) => x.endpoint !== sub.endpoint);
    db.subs.push({
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      user: clean(b.user),
      cryMode: ['always', 'nightOrAlone', 'never'].includes(b.cryMode) ? b.cryMode : 'nightOrAlone',
      napAlerts: b.napAlerts !== false,
    });
    save();
    return json(res, 200, { ok: true, count: db.subs.length });
  }

  if (p === '/api/unsubscribe' && m === 'POST') {
    const b = await readBody(req);
    db.subs = db.subs.filter((x) => x.endpoint !== b.endpoint);
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/test-push' && m === 'POST') {
    const b = await readBody(req);
    const n = await pushTo((x) => x.endpoint === b.endpoint, {
      title: `Ahoj od ${DOG} 🐾`,
      body: 'Notifikace fungují.',
      tag: 'test',
      url: '/',
    });
    return json(res, 200, { sent: n });
  }

  if (p === '/api/nanny/heartbeat' && m === 'POST') {
    const b = await readBody(req);
    nanny.lastSeen = Date.now();
    nanny.listening = !!b.listening;
    nanny.level = Number.isFinite(b.level) ? Math.round(b.level) : null;
    nanny.battery = Number.isFinite(b.battery) ? b.battery : null;
    nanny.charging = typeof b.charging === 'boolean' ? b.charging : null;
    nanny.soothing = ['noise', 'music', 'voice'].includes(b.soothing) ? b.soothing : null;
    nanny.smart = !!b.smart;
    nanny.canLive = typeof b.canLive === 'boolean' ? b.canLive : null; // null = stará verze chůvičky
    if (nanny.charging !== false) delete nanny.unpluggedSince;
    if (nanny.charging && db.meta.chargePushed) { delete db.meta.chargePushed; save(); }
    if ((nanny.charging || nanny.battery >= 0.3) && db.meta.lowBatteryPushed) { delete db.meta.lowBatteryPushed; save(); }
    if (b.listening && Number.isFinite(b.activity)) activity.push({ ts: Date.now(), frac: Math.max(0, Math.min(1, b.activity)) });
    if (Array.isArray(b.minutes)) storeLevels(b.minutes.slice(0, 200));
    if (db.meta.nannyOfflinePushed) {
      delete db.meta.nannyOfflinePushed;
      save();
    }
    return json(res, 200, { ok: true, settings: db.settings, lastMinute: lastLevelTs, hasVoice: !!db.meta.voice, build: NANNY_BUILD });
  }

  if (p === '/api/nanny/commands' && m === 'GET') {
    nanny.lastSeen = Date.now();
    return json(res, 200, { commands: await takeCmds(req) });
  }

  if (p === '/api/nanny/clip' && m === 'POST') {
    const ev = db.events.find((e) => e.id === url.searchParams.get('event') && e.type === 'cry');
    if (!ev) return json(res, 404, { error: 'Nenalezeno' });
    const data = await readRaw(req, 1.5e6);
    if (data.length < 500) return json(res, 400, { error: 'Prázdný záznam' });
    fs.writeFileSync(path.join(CLIPS_DIR, ev.id), data);
    ev.clip = true;
    ev.clipType = audioType(req);
    save();
    return json(res, 200, { ok: true });
  }

  const clipMatch = p.match(/^\/api\/clips\/([\w-]+)$/);
  if (clipMatch && m === 'GET') {
    const ev = db.events.find((e) => e.id === clipMatch[1] && e.clip);
    if (!ev) return json(res, 404, { error: 'Nenalezeno' });
    return sendFile(res, path.join(CLIPS_DIR, ev.id), ev.clipType || 'audio/webm');
  }

  if (p === '/api/voice' && m === 'POST') {
    const data = await readRaw(req, 1.5e6);
    if (data.length < 500) return json(res, 400, { error: 'Prázdná nahrávka' });
    fs.writeFileSync(path.join(DATA_DIR, 'voice'), data);
    db.meta.voice = { type: audioType(req), ts: Date.now(), by: clean(url.searchParams.get('by')) };
    save();
    return json(res, 200, { ok: true, voice: db.meta.voice });
  }
  if (p === '/api/voice' && m === 'GET') {
    if (!db.meta.voice) return json(res, 404, { error: 'Žádná nahrávka' });
    return sendFile(res, path.join(DATA_DIR, 'voice'), db.meta.voice.type);
  }

  if (p === '/api/soothe' && m === 'POST') {
    const b = await readBody(req);
    if (b.kind === 'stop') sendCmd({ type: 'soothe-stop' });
    else if (['noise', 'music', 'voice'].includes(b.kind)) {
      if (b.kind === 'voice' && !db.meta.voice) return json(res, 400, { error: 'Nejdřív nahraj svůj hlas' });
      soothe(b.kind, Math.min(60, Math.max(1, Number(b.minutes) || db.settings.sootheMin)));
    } else return json(res, 400, { error: 'kind?' });
    return json(res, 200, { ok: true, online: Date.now() - nanny.lastSeen < 60000 });
  }

  if (p === '/api/live/start' && m === 'POST') {
    if (Date.now() - nanny.lastSeen > 60000 || !nanny.listening) return json(res, 409, { error: 'Chůvička teď neposlouchá' });
    if (nanny.canLive === null) return json(res, 409, { error: 'Na starém telefonu běží stará verze chůvičky – obnov tam stránku' });
    if (!nanny.canLive) return json(res, 409, { error: 'Prohlížeč na telefonu chůvičky neumí posílat zvuk' });
    if (!live.id || Date.now() - live.started > 6000) startLive();
    const token = crypto.randomBytes(16).toString('hex');
    liveTokens.set(token, Date.now() + 30 * 60000);
    return json(res, 200, { token });
  }
  if (p === '/api/live/stop' && m === 'POST') {
    if (!live.listeners.size) stopLive();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/live/chunk' && m === 'POST') {
    const id = url.searchParams.get('id');
    const data = await readRaw(req, 512e3);
    nanny.lastSeen = Date.now();
    if (!live.id || id !== live.id) return json(res, 200, { stop: true });
    if (!live.lastChunk) live.type = audioType(req);
    live.lastChunk = Date.now();
    if (Date.now() - live.started < 6000) live.chunks.push(data);
    for (const r of live.listeners) r.write(data);
    return json(res, 200, { stop: false });
  }

  if (p === '/api/levels' && m === 'GET') {
    const to = Number(url.searchParams.get('to')) || Date.now();
    const from = Math.max(to - 2 * 864e5, Number(url.searchParams.get('from')) || to - 12 * 3600e3);
    return json(res, 200, { levels: readLevels(from, to) });
  }

  if (p === '/api/nanny/cry' && m === 'POST') {
    const b = await readBody(req);
    nanny.lastSeen = Date.now();
    const st = getState();
    if (b.phase === 'start') {
      if (st.crying) return json(res, 200, { ok: true, already: true });
      const ev = { id: crypto.randomUUID(), type: 'cry', ts: Date.now(), by: 'chůvička', open: true };
      if (st.alone) ev.note = 'sama doma';
      if (['whine', 'bark'].includes(b.kind)) ev.kind = b.kind;
      db.events.push(ev);
      save();
      const auto = db.settings.autoSoothe;
      if (auto !== 'off' && isNight() && !st.alone) soothe(auto);
      pushTo((x) => wantsCry(x, st), {
        title: `${DOG} kňučí`,
        body: st.alone ? 'Je doma sama – chůvička ji slyší.' : 'Chůvička zachytila zvuk z kotce.',
        tag: 'cry',
        url: '/',
      }, { topic: 'cry', ttl: 300 });
      return json(res, 200, { ok: true, id: ev.id });
    }
    if (b.phase === 'end') {
      const ev = closeCry({ duration: b.duration, peak: b.peak, active: b.active });
      if (ev && ['whine', 'bark', 'other'].includes(b.kind)) { ev.kind = b.kind; save(); }
      return json(res, 200, { ok: true, event: ev });
    }
    return json(res, 400, { error: 'phase?' });
  }

  return json(res, 404, { error: 'Neznámá cesta' });
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  if (rel === '/chuvicka' || rel === '/nanny') rel = '/nanny.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return json(res, 403, { error: 'no' });
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'Nenalezeno' });
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.woff2' || ext === '.bin' || rel.startsWith('/vendor/') ? 'max-age=2592000' : ext === '.png' || ext === '.svg' ? 'max-age=86400' : 'no-cache',
      ...(rel === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}),
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 400, { error: e.message });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`🐾 ${DOG} běží na http://${HOST}:${PORT}`));
}
module.exports = { server, getState, isNight, db, tick };

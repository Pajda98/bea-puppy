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
};

let db = {
  settings: { ...DEFAULT_SETTINGS },
  events: [], // {id, type, ts, by, note?, dur?, peak?, open?}
  subs: [], // {endpoint, keys, user, cryMode, napAlerts}
  vapid: null,
  meta: {}, // napPush, longCryPushed, nannyOfflinePushed ...
};

fs.mkdirSync(DATA_DIR, { recursive: true });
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

const nanny = { lastSeen: 0, listening: false, level: null, battery: null };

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
  'wake', 'sleep', 'pee', 'poop', 'accident', 'eat', 'play', 'train', 'leave', 'return', 'note',
]);
const clean = (s, n = 40) => String(s || '').slice(0, n);

async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/hello' && m === 'GET') {
    return json(res, 200, { dog: DOG, vapidPublicKey: db.vapid.publicKey });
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
      nanny: { ...nanny, online: Date.now() - nanny.lastSeen < 60000 },
      events: sorted().filter((e) => e.ts >= since),
    });
  }

  if (p === '/api/events' && m === 'POST') {
    const b = await readBody(req);
    if (!EVENT_TYPES.has(b.type)) return json(res, 400, { error: 'Neznámý typ' });
    const ts = Number.isFinite(b.ts) && b.ts <= Date.now() + 60000 ? b.ts : Date.now();
    const ev = { id: crypto.randomUUID(), type: b.type, ts, by: clean(b.by) };
    if (b.note) ev.note = clean(b.note, 300);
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
    if (db.meta.nannyOfflinePushed) {
      delete db.meta.nannyOfflinePushed;
      save();
    }
    return json(res, 200, { ok: true, settings: db.settings });
  }

  if (p === '/api/nanny/cry' && m === 'POST') {
    const b = await readBody(req);
    nanny.lastSeen = Date.now();
    const st = getState();
    if (b.phase === 'start') {
      if (st.crying) return json(res, 200, { ok: true, already: true });
      const ev = { id: crypto.randomUUID(), type: 'cry', ts: Date.now(), by: 'chůvička', open: true };
      if (st.alone) ev.note = 'sama doma';
      db.events.push(ev);
      save();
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
      'Cache-Control': ext === '.woff2' ? 'max-age=2592000' : ext === '.png' || ext === '.svg' ? 'max-age=86400' : 'no-cache',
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

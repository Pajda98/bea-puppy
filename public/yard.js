'use strict';
// Pokojíček: Bea pobíhá, vrtí ocasem, skáče, dělá přemety, honí míček, jí z misky a spí v pelíšku.
(function () {
  const yard = document.getElementById('yard');
  if (!yard) return;
  const bea = yard.querySelector('.bea');
  const ball = yard.querySelector('.ball');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  // Místa ve scéně jako podíl šířky/výšky pokoje (podle room-day.png / room-night.png).
  // y je výška nad základní linií podlahy (bottom: 12 % v CSS).
  const SPOT = {
    bowl: { x: 0.075, y: 0.21 },   // vpravo vedle misky, čumákem k ní
    bed: { cx: 0.905, y: 0.315 },  // střed pelíšku v noční scéně
    floorDepth: 0.07,              // jak hluboko do pokoje smí při běhání
  };

  let mode = 'awake';   // awake | asleep
  let x = 0, y = 0;     // levý okraj Bey a výška nad podlahou v px
  let token = 0;        // zvyšuje se při přerušení (klepnutí, změna stavu)
  let moveAnim = null;
  let started = false;
  let pending = null;   // akce zvenku (klepnutí, zápis), kterou převezme hlavní smyčka

  const W = () => yard.clientWidth || 340;
  const H = () => yard.clientHeight || 170;
  const beaW = () => bea.offsetWidth || 40;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // čekání, které skončí dřív, když se akce přeruší
  const nap = async (ms, my = token) => { const end = Date.now() + ms; while (my === token && Date.now() < end) await sleep(Math.min(100, end - Date.now())); };
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const visible = () => !document.hidden && yard.offsetParent !== null;
  const clampX = (px) => Math.max(2, Math.min(W() - beaW() - 2, px));
  const tf = (px, py) => `translate(${px}px, ${-py}px)`;

  function place(px, py = y) {
    x = clampX(px); y = Math.max(0, py);
    bea.style.transform = tf(x, y);
  }
  function pose(name, { fast = false } = {}) {
    bea.classList.remove('run', 'sleep', 'fast');
    if (name === 'run') bea.classList.add('run');
    if (name === 'sleep') bea.classList.add('sleep');
    if (fast) bea.classList.add('fast');
  }
  function face(dir) { if (dir) bea.classList.toggle('flip', dir < 0); }

  // pohyb (rychlost v šířkách pokoje za sekundu); vrací false, když byl přerušen
  async function runTo(tx, speed = 0.5, my = token, ty = y) {
    tx = clampX(tx); ty = Math.max(0, ty);
    const dist = Math.hypot(tx - x, ty - y);
    if (dist < 4) return my === token;
    face(tx - x);
    pose('run', { fast: speed > 0.7 });
    if (moveAnim) moveAnim.cancel();
    moveAnim = bea.animate([{ transform: tf(x, y) }, { transform: tf(tx, ty) }],
      { duration: (dist / (speed * W())) * 1000, easing: 'linear', fill: 'forwards' });
    try { await moveAnim.finished; } catch { return false; }
    place(tx, ty);
    moveAnim.cancel(); moveAnim = null;
    pose('stand');
    return my === token;
  }

  function stopMove() {
    if (!moveAnim) return;
    const m = new DOMMatrix(getComputedStyle(bea).transform);
    moveAnim.cancel(); moveAnim = null;
    place(m.m41, -m.m42);
  }

  async function trick(cls, ms, my = token) {
    bea.classList.remove(cls); void bea.offsetWidth;
    bea.classList.add(cls);
    await nap(ms, my);
    if (my === token) bea.classList.remove(cls);
  }

  let bubbleTimer;
  function say(text, ms = 1100) {
    let b = bea.querySelector('.bubble');
    if (!b) { b = document.createElement('div'); b.className = 'bubble'; bea.appendChild(b); }
    b.textContent = text;
    b.style.animation = 'none'; void b.offsetWidth; b.style.animation = '';
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(() => b.remove(), ms);
  }

  // ---------- míček ----------
  async function chaseBall(my) {
    const w = W(), h = H(), bw = ball.offsetWidth || 12;
    if (y > 2 && !(await runTo(x, 0.5, my, 0))) return;
    const startX = x < w / 2 ? w - bw - 4 : 4;
    const landX = x < w / 2 ? rnd(w * 0.55, w * 0.85) : rnd(w * 0.12, w * 0.4);
    ball.hidden = false;
    const fly = ball.animate([
      { transform: tf(startX, h * 0.7) + ' rotate(0)' },
      { transform: tf((startX + landX) / 2, h * 0.08) + ' rotate(200deg)', offset: 0.55 },
      { transform: tf(landX, h * 0.18) + ' rotate(300deg)', offset: 0.75 },
      { transform: tf(landX, 0) + ' rotate(360deg)' },
    ], { duration: 900, easing: 'ease-in', fill: 'forwards' });
    say('!', 600);
    await nap(250, my);
    const ok = await runTo(landX - beaW() / 2, 0.8, my, 0);
    await fly.finished.catch(() => {});
    if (!ok) return;
    await trick('hop', 550, my);
    if (my !== token) return;
    // kopne míček pryč
    const dir = bea.classList.contains('flip') ? -1 : 1;
    const away = Math.max(4, Math.min(w - bw - 4, landX + dir * rnd(w * 0.2, w * 0.4)));
    const kick = ball.animate([
      { transform: tf(landX, 0) + ' rotate(0)' },
      { transform: tf((landX + away) / 2, h * 0.22) + ' rotate(180deg)' },
      { transform: tf(away, 0) + ' rotate(360deg)' },
    ], { duration: 600, easing: 'ease-out', fill: 'forwards' });
    await kick.finished.catch(() => {});
    if (my !== token) return;
    await runTo(away - beaW() / 2, 0.7, my, 0);
    await nap(300, my);
    fly.cancel(); kick.cancel();
    ball.hidden = true;
  }

  async function zoomies(my, laps = 4) {
    for (let i = 0; i < laps && my === token; i++) {
      await runTo(i % 2 ? 0 : W(), 1, my, rnd(0, H() * SPOT.floorDepth));
      if (Math.random() < 0.4 && my === token) await trick('hop', 550, my);
    }
  }

  async function goEat(my) {
    if (!(await runTo(W() * SPOT.bowl.x, 0.55, my, H() * SPOT.bowl.y))) return;
    face(-1);
    bea.classList.add('eat');
    say('mňam', 1400);
    await nap(2600, my);
    bea.classList.remove('eat');
    if (my === token) await runTo(x + W() * 0.2, 0.5, my, 0);
  }

  // ---------- hlavní smyčka ----------
  async function loop() {
    for (;;) {
      if (pending && mode === 'awake') { const f = pending; pending = null; const my = token; await f(my); if (my === token) await nap(rnd(500, 1200), my); continue; }
      if (!visible() || mode !== 'awake' || reduced.matches) { await sleep(300); continue; }
      const my = token;
      const r = Math.random();
      if (r < 0.40) {
        await runTo(rnd(0, W()), rnd(0.4, 0.6), my, rnd(0, H() * SPOT.floorDepth));
      } else if (r < 0.58) {
        pose('stand'); await nap(rnd(1800, 3600), my);
      } else if (r < 0.70) {
        await trick('hop', 550, my);
      } else if (r < 0.80) {
        await trick('flipjump', 900, my);
      } else if (r < 0.92) {
        await chaseBall(my);
      } else {
        await zoomies(my, 3);
      }
      if (my === token) { pose('stand'); await nap(rnd(400, 1400), my); }
    }
  }

  function interrupt() {
    token++; stopMove(); pose('stand');
    bea.classList.remove('hop', 'flipjump', 'eat');
    ball.getAnimations().forEach((a) => a.cancel()); ball.hidden = true;
  }
  // přeruš, co Bea dělá, a předej akci smyčce
  function act(fn) { interrupt(); pending = fn; }

  function toBed() { place(W() * SPOT.bed.cx - beaW() / 2, H() * SPOT.bed.y); }

  bea.addEventListener('click', (e) => {
    e.stopPropagation();
    if (mode === 'asleep') { say('zzz…', 1200); return; }
    say(pick(['Haf!', 'Haf!', 'Haf haf!', 'Vrrr…', 'Haf!']));
    if (navigator.vibrate && navigator.userActivation?.isActive) navigator.vibrate(20);
    if (reduced.matches) return;
    const flip = Math.random() < 0.25;
    act((my) => trick(flip ? 'flipjump' : 'hop', flip ? 900 : 550, my));
  });
  // klepnutí do pokojíčku = hodí míček
  yard.addEventListener('click', () => {
    if (mode !== 'awake' || reduced.matches) return;
    act(chaseBall);
  });

  window.BeaYard = {
    setMode(m) {
      m = m === 'asleep' ? 'asleep' : 'awake';
      if (started && m === mode) return;
      const first = !started;
      started = true;
      mode = m;
      interrupt();
      pending = null;
      yard.classList.toggle('night', m === 'asleep');
      if (m === 'asleep') {
        face(1);
        pose('sleep');
        toBed();
      } else {
        pose('stand');
        if (first) place(W() / 2 - beaW() / 2, 0);
        else {
          place(x, y);
          say('Hurá!', 1200);
          if (!reduced.matches) act(async (my) => { await trick('hop', 550, my); await runTo(W() * 0.55, 0.5, my, 0); });
        }
      }
    },
    react(type) {
      if (mode !== 'awake' || reduced.matches) return;
      if (type === 'play') { say('Hraní!', 1000); act((my) => zoomies(my, 5)); }
      else if (type === 'eat' || type === 'treat') act(goEat);
      else if (type === 'train') { say('Sedni!', 1400); act((my) => trick('flipjump', 900, my)); }
      else if (type === 'pee' || type === 'poop') { say('Hodná!', 1400); act((my) => trick('hop', 550, my)); }
    },
  };

  place(W() / 2 - beaW() / 2, 0);
  addEventListener('resize', () => {
    if (mode === 'asleep') toBed();
    else { interrupt(); place(Math.min(x, W() - beaW()), 0); }
  });
  loop();
})();

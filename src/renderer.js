// The pet window is a click-through overlay running the full length of the taskbar, on whichever screen
// edge that is. Everything except speech bubbles is laid out as if the taskbar were at the bottom:
// "u" runs along the taskbar (0..L) and "v" runs towards the screen edge (0..D). setView() then turns the
// whole scene to the real edge, so pets lie sideways on a left/right taskbar and hang upside down from the top.
// Each character ("pet") is drawn (in "base" units) onto its own offscreen layer, then composited
// at its own position - several can be on screen at once, each dragged/shaken independently.
const BASE_W = 330, ABOVE = 190;
const cv = document.getElementById('c');
const ctx = cv.getContext('2d');
// decode() decodes the image off the main thread, so the first frame that draws it doesn't stall.
const load = (src) => new Promise((r) => {
  const i = new Image(); i.src = src;
  i.decode().then(() => r(i), () => { if (i.complete) r(i); else i.onload = () => r(i); });
});
const ease = (x) => x * x * (3 - 2 * x);
const clamp01 = (x) => Math.max(0, Math.min(1, x));

let handL, handR, ready = false, ignoring = true;
let hidden = 0, hiddenTarget = 0, lastT = 0; // hidden: 0 = clinging, 1 = tucked away (fullscreen), shared by all pets
let loadingJobs = 1, loadingSince = performance.now(), busy = false; // spinner while starting / switching character / updating
let dpr = 1, W = 0, H = 0;                              // window size
let layout = { edge: 'bottom', above: ABOVE, thickness: 48 }, L = 0, D = 0;
let pets = [], draggingPet = null, chars = null;
window.jack.onFullscreen((fs) => { hiddenTarget = fs ? 1 : 0; });
window.jack.onBusy((b) => { if (b && !busy) loadingSince = performance.now(); busy = b; });
window.jack.onSay((text) => {
  const p = draggingPet || pets[0]; if (!p) return;
  const now = performance.now();
  p.announceText = text; p.announceUntil = now + 3200;
  p.suppressHeatBubbleUntil = now + 3200; // stop the "too hot" bubble re-claiming its spot while shaking continues
});
function jobStart() { if (loadingJobs++ === 0) loadingSince = performance.now(); }
function jobEnd() { loadingJobs = Math.max(0, loadingJobs - 1); }

// Only touch canvas sizes when they actually change: assigning width/height reallocates and
// clears the canvas, and main re-sends 'scale' every few seconds while repositioning the window.
function resize() {
  dpr = window.devicePixelRatio || 1;
  W = cv.clientWidth; H = cv.clientHeight;
  const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
  if (cv.width !== cw) cv.width = cw;
  if (cv.height !== ch) cv.height = ch;
  L = isSide() ? H : W; D = layout.above + layout.thickness;
  for (const p of pets) {
    p.pw = Math.round(BASE_W * p.scale);
    ensureSprites(p);
  }
}
window.addEventListener('resize', resize);
window.jack.onLayout((l) => { layout = l; resize(); });

const isSide = () => layout.edge === 'left' || layout.edge === 'right';
// Scene -> window, in device pixels. These are turns, never mirror images, so characters look like themselves.
function setView(c) {
  const w = cv.width, h = cv.height;
  if (layout.edge === 'top') c.setTransform(-1, 0, 0, -1, w, h);
  else if (layout.edge === 'left') c.setTransform(0, 1, -1, 0, w, 0);
  else if (layout.edge === 'right') c.setTransform(0, -1, 1, 0, 0, h);
  else c.setTransform(1, 0, 0, 1, 0, 0);
}
// Window -> scene, in CSS pixels (for the mouse).
function toScene(x, y) {
  if (layout.edge === 'top') return { u: W - x, v: H - y };
  if (layout.edge === 'left') return { u: y, v: W - x };
  if (layout.edge === 'right') return { u: H - y, v: x };
  return { u: x, v: y };
}
// Position 0 is always the left end (or the top end, on a left/right taskbar); on the top and right
// edges the turned scene runs the other way.
const alongPos = (pos) => (layout.edge === 'top' || layout.edge === 'right' ? 1 - pos : pos);

// ---------- overheat easter egg ----------
let cfg = { enabled: true, hotSpeed: 1100, secondsToWarn: 5, secondsAfterWarnToBsod: 4, cooldownSeconds: 30, message: "Please stop! I'm getting too hot!!" };
window.jack.getOverheat().then((c) => { cfg = { ...cfg, ...c }; });
const particles = [];

function updateHeat(p, dt, now) {
  const left = (L - p.pw) * alongPos(p.position);
  if (p.prevLeft !== null && dt > 0) {
    const inst = p.dragging ? Math.abs(left - p.prevLeft) / dt : 0;
    p.speed += (inst - p.speed) * Math.min(1, dt * 12);
  }
  p.prevLeft = left; p.petLeft = left;
  const hot = cfg.enabled && p.dragging && p.speed > cfg.hotSpeed;
  if (hot) {
    const boost = 1 + clamp01((p.speed - cfg.hotSpeed) / 2000) * 0.5;
    p.heat = Math.min(1.3, p.heat + dt * boost / cfg.secondsToWarn);   // reaches 1.0 after ~secondsToWarn
  } else {
    p.heat = Math.max(0, p.heat - dt * 0.12);                         // slowly cools back to normal (~10 s)
  }
  if (p.heat >= 1 && now >= p.suppressHeatBubbleUntil) p.bubbleUntil = now + 3500;
  if (hot && p.heat >= 1) {
    p.overTime += dt;
    // repeatable: fires again as soon as cooldownSeconds have passed, without needing to fully cool down first
    if (p.overTime >= cfg.secondsAfterWarnToBsod && now - p.lastFireAt >= cfg.cooldownSeconds * 1000) {
      p.lastFireAt = now; p.overTime = 0; window.jack.overheatFire();
    }
  } else if (!hot) p.overTime = 0;

  // smoke trail from the hands
  if (p.heat > 0.4 && (p.speed > 150 || p.heat > 0.8)) {
    const n = (dt * 70 * (p.heat - 0.3)) * (0.4 + clamp01(p.speed / 1500));
    let count = Math.floor(n) + (Math.random() < n % 1 ? 1 : 0);
    while (count-- > 0 && particles.length < 500) {
      const side = Math.random() < 0.5 ? -1 : 1;
      // Smoke rises. On a left/right taskbar "up" is along the taskbar; at the top it would leave the
      // screen straight away, so there it drifts down out of the hands instead.
      const drift = (Math.random() - 0.5) * 18, rise = 18 + Math.random() * 30;
      const up = layout.edge === 'left' ? -1 : 1;
      particles.push({
        x: p.petLeft + p.pw / 2 + side * 121 * p.scale + (Math.random() - 0.5) * 20 * p.scale,
        y: D - (14 + Math.random() * 18) * p.scale,
        vx: isSide() ? up * rise : drift, vy: isSide() ? drift - 12 : -rise,
        r: (3 + Math.random() * 3) * p.scale, grow: (9 + Math.random() * 8) * p.scale,
        age: 0, life: 2.4 + Math.random() * 1.2
      });
    }
  }
  for (let i = particles.length - 1; i >= 0; i--) {
    const sp = particles[i]; sp.age += dt;
    if (sp.age >= sp.life) { particles.splice(i, 1); continue; }
    sp.x += sp.vx * dt; sp.y += sp.vy * dt; sp.r += sp.grow * dt;
  }
}

// One soft puff, rendered once and stamped with globalAlpha, instead of building a new radial
// gradient for every particle on every frame (up to 500 of them while shaking).
const PUFF = 64;
const puff = document.createElement('canvas');
puff.width = puff.height = PUFF;
(() => {
  const g = puff.getContext('2d').createRadialGradient(PUFF / 2, PUFF / 2, 0, PUFF / 2, PUFF / 2, PUFF / 2);
  g.addColorStop(0, 'rgba(120,120,120,1)');
  g.addColorStop(1, 'rgba(120,120,120,0)');
  const c = puff.getContext('2d'); c.fillStyle = g; c.fillRect(0, 0, PUFF, PUFF);
})();
function drawSmoke() {
  if (!particles.length) return;
  for (const p of particles) {
    ctx.globalAlpha = Math.pow(1 - p.age / p.life, 1.3) * 0.5;
    ctx.drawImage(puff, p.x - p.r, p.y - p.r, p.r * 2, p.r * 2);
  }
  ctx.globalAlpha = 1;
}

function drawBubble(p, now) {
  let text, stroke, tcolor, shaky;
  if (now <= p.announceUntil) { text = p.announceText; stroke = '#2563eb'; tcolor = '#1d4ed8'; shaky = false; }
  else if (now <= p.bubbleUntil) { text = cfg.message; stroke = '#d33'; tcolor = '#c00'; shaky = true; }
  else return;
  const shake = shaky ? Math.sin(now / 35) * 1.5 : 0;
  ctx.save();
  ctx.font = 'bold 15px "Segoe UI", sans-serif';
  let tw = ctx.measureText(text).width;
  if (isSide() && tw > W - 34) {                     // the window is narrow here: shrink long messages to fit
    ctx.font = `bold ${15 * (W - 34) / tw}px "Segoe UI", sans-serif`; tw = W - 34;
  }
  const bw = tw + 26, bh = 34;
  // Bubbles stay upright, so they're placed in window coordinates. The tail (at tx, ty) points down at a
  // pet below the bubble, or up at one above it.
  const mid = p.petLeft + p.pw / 2;
  let tx, by, tailUp;
  if (isSide()) {                                    // next to the head: above it, or below if there's no room
    const headY = layout.edge === 'left' ? mid : H - mid, gap = p.headW / 2 * p.scale + 14;
    const out = Math.min(layout.above - 20, 95 * p.scale);   // how far the middle of the head is from the taskbar
    tx = layout.edge === 'left' ? W - layout.above + out : layout.above - out;
    tailUp = headY - gap - bh < 4;
    by = tailUp ? headY + gap : headY - gap - bh;
  } else {
    tailUp = layout.edge === 'top';
    tx = tailUp ? W - mid : mid;
    by = tailUp ? H - 4 - bh : 4;
  }
  tx += shake;
  let bx = tx - bw / 2;
  bx = Math.max(4, Math.min(W - bw - 4, bx));
  ctx.fillStyle = '#fff'; ctx.strokeStyle = stroke; ctx.lineWidth = 2.5;
  ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 12); ctx.fill(); ctx.stroke();
  const base = tailUp ? by : by + bh, tip = tailUp ? by - 10 : by + bh + 10;
  ctx.beginPath(); ctx.moveTo(tx - 8, base); ctx.lineTo(tx, tip); ctx.lineTo(tx + 8, base); ctx.closePath();
  ctx.fillStyle = '#fff'; ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#fff'; ctx.fillRect(tx - 7, tailUp ? base - 1 : base - 2, 14, 3);
  ctx.fillStyle = tcolor; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
  ctx.fillText(text, bx + bw / 2, by + bh / 2 + 1);
  ctx.restore();
}

// ---------- loading spinner ----------
function drawSpinner(now) {
  if (!(loadingJobs > 0 || busy) || now - loadingSince < 120) return;
  const p = pets[0];
  const cx = p ? p.petLeft + p.pw / 2 : L / 2, cy = Math.max(40, D - 70 * (p ? p.scale : 1));
  ctx.save(); setView(ctx); ctx.scale(dpr, dpr);
  ctx.fillStyle = 'rgba(15,18,28,0.72)';
  ctx.beginPath(); ctx.arc(cx, cy, 28, 0, Math.PI * 2); ctx.fill();
  const n = 12, rot = (now / 90) % n;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2, f = ((i - rot + n) % n) / n;       // trailing fade
    ctx.fillStyle = `rgba(255,255,255,${(0.15 + 0.85 * (1 - f)).toFixed(2)})`;
    ctx.beginPath(); ctx.arc(cx + Math.cos(a) * 16, cy + Math.sin(a) * 16, 3, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}

// ---------- character ----------
const HAND_K = 0.34, HAND_OFF = 121;

// ---------- pre-scaled sprites ----------
// The source art is ~1000px wide but is drawn at roughly 170-400 device px. Downscaling that much
// with smoothing on every frame was most of the per-frame cost, so each pet keeps copies of its head
// and hands resized (off the main thread, by createImageBitmap) to the exact device-pixel size they
// are drawn at. Rebuilt only when the character, size or display scaling changes.
function spriteSize(img, baseW, k) {
  const w = Math.max(1, Math.round(baseW * k));
  return { w, h: Math.max(1, Math.round(w * img.height / img.width)) };
}
function makeSprite(img, baseW, k) {
  const { w, h } = spriteSize(img, baseW, k);
  if (typeof createImageBitmap !== 'function') return Promise.resolve(img);
  return createImageBitmap(img, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' }).catch(() => img);
}
function ensureSprites(p) {
  if (!p.head || !handL || !handR) return;
  const k = p.scale * dpr;
  const key = [p.head.src, p.headW, k, p.handScale].join('|');
  if (p.spriteKey === key) return;
  p.spriteKey = key;
  Promise.all([
    makeSprite(p.head, p.headW, k),
    makeSprite(handL, handL.width * HAND_K * p.handScale, k),
    makeSprite(handR, handR.width * HAND_K * p.handScale, k)
  ]).then(([head, l, r]) => {
    if (p.spriteKey !== key) return;                 // superseded by a newer size while resizing
    p.sprites = { head, l, r, headImg: p.head, tint: new Map() };
  });
}
// Red-hot hands: one tinted copy per (quantized) heat level, made on demand from the sprite, instead
// of re-tinting through a resized scratch canvas twice per frame.
const TINT_STEPS = 24;
function tintedHand(p, which, tint) {
  const src = p.sprites[which];
  const lvl = Math.round(tint * TINT_STEPS), key = which + lvl;
  let c = p.sprites.tint.get(key);
  if (!c) {
    const t = lvl / TINT_STEPS;
    c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
    const x = c.getContext('2d');
    x.drawImage(src, 0, 0);
    x.globalCompositeOperation = 'source-atop';
    x.fillStyle = `rgba(255,${Math.round(40 - t * 20)},10,${(0.8 * t).toFixed(3)})`;
    x.fillRect(0, 0, c.width, c.height);
    p.sprites.tint.set(key, c);
  }
  return c;
}

function drawHand(c, p, img, which, cx, dropPx, groundY) {
  const w = img.width * HAND_K * p.handScale, h = img.height * HAND_K * p.handScale;
  // Peek above the taskbar edge is a fixed amount (from the hand's BASE size, not handScale),
  // so the fingertip stays pinned at the edge at any hand size instead of floating higher as
  // handScale grows. The rest of the hand extends down in front of the taskbar.
  const peek = img.height * HAND_K * 0.25;
  const y = groundY - peek + dropPx;
  const tint = clamp01(p.heat);
  let src = p.sprites ? p.sprites[which] : img;
  if (tint >= 0.02) {
    if (p.sprites) src = tintedHand(p, which, tint);
    else {                                           // sprites still being built: tint the full-size art once
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const x = c.getContext('2d'); x.drawImage(img, 0, 0); x.globalCompositeOperation = 'source-atop';
      x.fillStyle = `rgba(255,${Math.round(40 - tint * 20)},10,${(0.8 * tint).toFixed(3)})`;
      x.fillRect(0, 0, c.width, c.height); src = c;
    }
  }
  c.drawImage(src, cx - w / 2, y, w, h);
}

// Draws one pet straight onto context `c`, with the pet's top-left corner at device pixel (ox, oy)
// of the context's current transform.
// (Pets used to be drawn into their own full-height offscreen canvases and then copied onto the
// window's canvas every frame; that copy was ~90% of the frame time, so they're drawn directly now.)
function drawPet(c, p, t, ox, oy) {
  const handDrop = ease(clamp01(hidden / 0.45));          // hands drop away first
  const headDrop = ease(clamp01((hidden - 0.3) / 0.7));   // then the character slides down behind the taskbar
  const k = p.scale * dpr;
  c.save();
  c.transform(k, 0, 0, k, ox, oy);
  c.beginPath(); c.rect(0, 0, BASE_W, D / p.scale + 1); c.clip();   // keep each pet inside its own slot
  // the window is sized for the biggest pet on screen; a smaller pet's own "above the taskbar"
  // area is scaled up to match so its taskbar edge still lands on the real taskbar's top edge.
  const groundY = layout.above / p.scale;
  const headH = p.headW * p.head.height / p.head.width;
  const cx = BASE_W / 2;
  const hot = clamp01(p.heat);
  const sway = Math.sin(t / (900 - hot * 600)) * (1.2 + hot * 2.5) * Math.PI / 180;
  let hop = 0;
  if (p.bounceT >= 0) {
    const pr = (t - p.bounceT) / 450;
    if (pr >= 1) p.bounceT = -1; else hop = Math.sin(pr * Math.PI) * 14;
  }
  const bob = Math.sin(t / 700) * 1.5 - hop;

  // behind the taskbar: body clipped at its top edge
  c.save();
  c.beginPath(); c.rect(0, 0, BASE_W, groundY); c.clip();
  c.translate(cx, groundY + 8 + headDrop * (headH + 24));
  c.rotate(sway);
  c.drawImage(p.sprites && p.sprites.headImg === p.head ? p.sprites.head : p.head, -p.headW / 2, -headH + bob, p.headW, headH);
  c.restore();

  // hands IN FRONT of the taskbar, hooked over its top edge, fingers reaching up over the top
  const dropPx = handDrop * 70;
  drawHand(c, p, handL, 'l', cx - HAND_OFF, dropPx, groundY);
  drawHand(c, p, handR, 'r', cx + HAND_OFF, dropPx, groundY);
  c.restore();
}

function draw(t) {
  const dt = Math.min(0.1, (t - lastT) / 1000); lastT = t;
  hidden += Math.sign(hiddenTarget - hidden) * Math.min(Math.abs(hiddenTarget - hidden), dt / 0.9);
  for (const p of pets) updateHeat(p, dt, t);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  setView(ctx); ctx.scale(dpr, dpr);
  drawSmoke();
  setView(ctx);
  for (const p of pets) { if (p.head) drawPet(ctx, p, t, p.petLeft * dpr, 0); }   // head art loads async; skip until it's ready
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (const p of pets) drawBubble(p, t);
  drawSpinner(t);
}
// When nothing is moving fast (only the slow idle sway/bob), draw at ~30 fps instead of every display
// frame: it looks the same and halves the CPU of a window that sits on screen all day. Dragging,
// shaking, smoke, hops, speech bubbles and the hide/show slide all still run at the full frame rate.
let lastDrawT = 0;
function busyAnimating(t) {
  if (draggingPet || particles.length || hidden !== hiddenTarget || loadingJobs > 0 || busy) return true;
  for (const p of pets) {
    if (p.heat > 0 || p.bounceT >= 0 || t <= p.announceUntil || t <= p.bubbleUntil) return true;
  }
  return false;
}
function loop(t) {
  if (ready && !busyAnimating(t) && t - lastDrawT < 30) { requestAnimationFrame(loop); return; }
  lastDrawT = t;
  if (ready) draw(t);
  else {                                   // still starting up: just the spinner
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
    drawSpinner(t);
  }
  requestAnimationFrame(loop);
}

// ---------- mouse: click-through except over a character's own pixels ----------
// Hit test: redraw just the one pixel under the cursor into a 1x1 canvas and read its alpha.
const hitCv = document.createElement('canvas'); hitCv.width = hitCv.height = 1;
const hctx = hitCv.getContext('2d', { willReadFrequently: true });
function petAt(x, y) {
  const { u, v } = toScene(x, y);
  const U = Math.floor(u * dpr), V = Math.floor(v * dpr);
  for (let i = pets.length - 1; i >= 0; i--) {                 // topmost (last drawn) first
    const p = pets[i];
    if (!p.head || u < p.petLeft || u >= p.petLeft + p.pw || v < 0 || v >= D) continue;
    hctx.setTransform(1, 0, 0, 1, 0, 0); hctx.clearRect(0, 0, 1, 1);
    drawPet(hctx, p, lastT, Math.round(p.petLeft * dpr) - U, -V);
    if (hctx.getImageData(0, 0, 1, 1).data[3] > 20) return p;
  }
  return null;
}
function setIgnore(v) { if (v !== ignoring) { ignoring = v; window.jack.ignoreMouse(v); } }
window.addEventListener('mousemove', (e) => {
  if (!ready || draggingPet) return;
  const over = petAt(e.clientX, e.clientY);
  setIgnore(!over);
  document.body.style.cursor = over ? 'grab' : 'default';
});
cv.addEventListener('pointerdown', (e) => {
  if (e.button === 2) { window.jack.petMenu(); return; }
  if (e.button !== 0 || !ready) return;
  const p = petAt(e.clientX, e.clientY); if (!p) return;
  draggingPet = p; p.dragging = true; p.moved = false; p.downU = toScene(e.clientX, e.clientY).u; p.grabDU = p.downU - p.petLeft;
  cv.setPointerCapture(e.pointerId);
  document.body.style.cursor = 'grabbing';
});
cv.addEventListener('pointermove', (e) => {
  const p = draggingPet; if (!p) return;
  const { u } = toScene(e.clientX, e.clientY);
  if (Math.abs(u - p.downU) > 4) p.moved = true;
  const range = Math.max(1, L - p.pw);
  p.position = alongPos(clamp01((u - p.grabDU) / range));
});
function syncPets() {
  window.jack.setSettings({ pets: pets.map((p) => ({ id: p.id, character: p.character, skin: p.skin, scale: p.scale, handScale: p.handScale, position: p.position })) });
}
function endDrag() {
  const p = draggingPet; if (!p) return;
  draggingPet = null; p.dragging = false; document.body.style.cursor = 'grab';
  if (!p.moved) p.bounceT = performance.now(); else syncPets();
}
cv.addEventListener('pointerup', endDrag);
cv.addEventListener('pointercancel', endDrag);
window.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- characters / settings ----------
const headCache = new Map(); // "character/skin" -> Promise<{img,width}>, shared across pets using the same character
function loadHead(character, skin) {
  const key = character + '/' + skin;
  if (!headCache.has(key)) {
    const c = chars.characters.find((x) => x.id === character) || chars.characters[0];
    const sk = c.skins.find((x) => x.id === skin) || c.skins[0];
    headCache.set(key, load('../assets/characters/' + sk.head).then((img) => ({ img, width: sk.width || 170 })));
  }
  return headCache.get(key);
}
function newPet(spec) {
  return {
    id: spec.id, character: spec.character, skin: spec.skin,
    scale: spec.scale, handScale: spec.handScale, position: spec.position,
    head: null, headW: 170, sprites: null, spriteKey: '',
    pw: 0, petLeft: 0,
    dragging: false, grabDU: 0, downU: 0, moved: false, bounceT: -1,
    speed: 0, prevLeft: null, heat: 0, overTime: 0, lastFireAt: -Infinity, bubbleUntil: 0,
    announceText: '', announceUntil: 0, suppressHeatBubbleUntil: 0
  };
}
// Merge the latest settings.pets into the running pets, keeping each one's live runtime state
// (heat, drag, canvases, loaded head) instead of recreating everything on every settings change.
function syncFromSettings(st) {
  if (!chars) return Promise.resolve();
  const specs = st.pets || [];
  const byId = new Map(pets.map((p) => [p.id, p]));
  const next = [], loads = [];
  for (const spec of specs) {
    let p = byId.get(spec.id);
    const isNew = !p;
    if (isNew) p = newPet(spec);
    const charChanged = isNew || p.character !== spec.character || p.skin !== spec.skin;
    p.scale = spec.scale; p.handScale = spec.handScale;
    if (!p.dragging) p.position = spec.position;
    p.character = spec.character; p.skin = spec.skin;
    next.push(p);
    if (charChanged) {
      jobStart();
      loads.push(loadHead(spec.character, spec.skin).then(({ img, width }) => { p.head = img; p.headW = width; ensureSprites(p); jobEnd(); }));
    }
  }
  pets = next;
  resize();
  return Promise.all(loads);
}
Promise.all([load('../assets/hand-left.webp'), load('../assets/hand-right.webp'), window.jack.getCharacters(), window.jack.getSettings()])
  .then(async ([l, r, c, st]) => { handL = l; handR = r; chars = c; await syncFromSettings(st); ready = true; jobEnd(); });
window.jack.onSettings((st) => { syncFromSettings(st); });
resize();
requestAnimationFrame(loop);

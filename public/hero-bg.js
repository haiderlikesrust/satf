// Hero background: a halftone dot field. Heat rolls out from the forge glow at the top in slow rings,
// and single dots flare like found hashes. It runs faster while this device is mining.
(() => {
  'use strict';
  const canvas = document.getElementById('heroDots');
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext('2d');
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const rig = document.getElementById('rig');

  const BUCKETS = 14;
  let w = 0, h = 0, step = 24, cols = 0, rows = 0, ox = 0;
  let sparks = new Float32Array(0);
  let clock = 0, speed = 1, last = 0, raf = 0, visible = true;

  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    step = w < 640 ? 20 : 24;
    cols = Math.ceil(w / step) + 1;
    rows = Math.ceil(h / step) + 1;
    ox = ((w % step) - step) / 2;
    sparks = new Float32Array(cols * rows);
    draw();
  }

  const smooth = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };

  function draw() {
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2;
    const sx = Math.max(320, w * 0.5); // how wide the heat spreads
    const textRx = Math.min(380, w * 0.44), textRy = 200, textY = 350; // the headline block stays calm
    const t = clock;
    const paths = [];
    for (let b = 0; b < BUCKETS; b++) paths.push(new Path2D());

    for (let j = 0; j < rows; j++) {
      const y = j * step + step / 2;
      for (let i = 0; i < cols; i++) {
        const x = ox + i * step + step / 2;
        const dx = x - cx;
        const heat = Math.exp(-(dx * dx) / (2 * sx * sx) - (y * y) / (2 * 400 * 400));
        const drift = 0.5 + 0.25 * (Math.sin(x * 0.011 + y * 0.006 + t * 0.9) + Math.sin(y * 0.014 - x * 0.007 - t * 0.6));
        const dist = Math.sqrt(dx * dx + (y + 90) * (y + 90));
        const ring = Math.pow(Math.max(0, Math.sin(dist * 0.021 - t * 1.5)), 4) * Math.exp(-dist / 900);
        let a = 0.1 + heat * (0.2 + 0.42 * drift) + ring * 0.8;
        const ex = dx / textRx, ey = (y - textY) / textRy;
        a *= 0.16 + 0.84 * smooth(0.6, 1.15, Math.sqrt(ex * ex + ey * ey));
        const k = j * cols + i;
        if (sparks[k] > 0.01) a += sparks[k];
        a = Math.min(1, a);
        const r = 0.7 + 1.9 * a;
        const p = paths[Math.min(BUCKETS - 1, (a * BUCKETS) | 0)];
        p.moveTo(x + r, y);
        p.arc(x, y, r, 0, 6.2832);
      }
    }
    for (let b = 0; b < BUCKETS; b++) {
      const a = (b + 0.5) / BUCKETS;
      // dim dots are neutral, hot dots go from orange to pale gold
      const g = Math.round(150 + 80 * a), bl = Math.round(120 - 70 * a + 60 * a * a);
      ctx.fillStyle = a < 0.14 ? `rgba(255,255,255,${(0.06 + a * 0.6).toFixed(3)})` : `rgba(255,${g},${bl},${Math.min(1, 0.22 + a * 0.9).toFixed(3)})`;
      ctx.fill(paths[b]);
    }
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000);
    if (dt < 1 / 32) return; // ~30 fps is plenty
    last = now;
    const mining = rig && rig.dataset.state === 'on';
    speed += ((mining ? 2 : 1) - speed) * Math.min(1, dt * 2);
    clock += dt * speed;
    for (let k = 0; k < sparks.length; k++) if (sparks[k] > 0.01) sparks[k] *= Math.pow(0.08, dt);
    const n = (mining ? 5 : 1.6) * dt * (sparks.length / 1500);
    for (let s = Math.floor(n) + (Math.random() < n % 1 ? 1 : 0); s > 0; s--) {
      const j = Math.floor(Math.random() * Math.random() * rows); // more of them near the forge
      sparks[j * cols + Math.floor(Math.random() * cols)] = 0.9;
    }
    draw();
  }

  function sync() {
    const run = visible && !document.hidden && !still;
    if (run && !raf) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    } else if (!run && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver((e) => {
    visible = e[0].isIntersecting;
    sync();
  }).observe(canvas);
  document.addEventListener('visibilitychange', sync);
  resize();
  sync();
})();

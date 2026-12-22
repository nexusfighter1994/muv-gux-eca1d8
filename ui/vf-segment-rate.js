// vf-custom: small "segments per minute" display in the bottom left corner (owner 2026-12-21: "ui overlay irgendwo wos
// nicht störend ist mit den segmenten pro minute"). Reads /vf-segments.json (written once a minute by the host cron
// vf-segment-rate.py), every 30 s and only while the tab is visible. No API call, no React code touched.
// Solid, not see-through (owner 2026-12-21: "nicht transparent").
// Click = fold to a coloured dot and back (remembered in this browser). Hidden on the login page and without data.
(() => {
  if (window.__vfSegmentRate) return;
  const URL_ = '/vf-segments.json', EVERY = 30000, STALE = 300, KEY = 'vfSegmentRate:folded';
  const GOOD = 12, OK = 8; // segments per minute: green from 12, yellow from 8, red below
  const state = { data: null, folded: false, errors: 0 };
  window.__vfSegmentRate = { version: 1, state, view };
  try { state.folded = localStorage.getItem(KEY) === '1'; } catch { /* private mode */ }

  const num = v => v.toFixed(1).replace('.', ',');
  // Everything the display shows, as plain values (tested in tests/segment-rate-ui.test.mjs).
  function view(d, nowS) {
    if (!d || typeof d.m10 !== 'number' || typeof d.at !== 'number') return null;
    const stale = nowS - d.at > STALE;
    const diff = d.m10 - d.prev10, step = Math.max(1, d.prev10 * 0.15);
    const trend = stale ? '' : diff > step ? '↑' : diff < -step ? '↓' : '→';
    const color = stale ? '#8A8375' : d.m10 >= GOOD ? '#4ade80' : d.m10 >= OK ? '#facc15' : '#f87171';
    const clock = new Date(d.at * 1000).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    return { stale, trend, color, main: num(d.m10), sub: stale ? `Stand ${clock}` : `30 min: ${num(d.m30)}`,
      title: `Fertige Segmente pro Minute\nletzte 10 min: ${num(d.m10)}\n10 min davor: ${num(d.prev10)}\nletzte 30 min: ${num(d.m30)}\n`
        + `2 Stunden, je 10 min: ${(d.hist || []).map(num).join(' · ')}\nStand ${clock} – Klick klappt ein/aus` };
  }

  const el = (tag, css, text) => { const e = document.createElement(tag); e.style.cssText = css; if (text) e.textContent = text; return e; };
  const box = el('button', 'position:fixed;left:14px;bottom:calc(var(--vc-bottom-gutter,0px) + 14px);z-index:35;display:none;align-items:center;'
    + 'gap:8px;padding:6px 10px;border-radius:10px;border:1px solid rgba(138,131,117,.45);background:var(--vc-bg-2,#0C0C0E);'
    + 'color:var(--vc-text,#F0F0E0);font:inherit;line-height:1.15;cursor:pointer;text-align:left');
  box.type = 'button';
  box.id = 'vf-segment-rate';
  const dot = el('span', 'width:8px;height:8px;border-radius:50%;flex:none');
  const text = el('span', 'display:flex;flex-direction:column');
  const main = el('span', 'font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap');
  const sub = el('span', 'font-size:11px;color:var(--vc-text-dim,#C9C2B0);font-variant-numeric:tabular-nums;white-space:nowrap');
  text.append(main, sub);
  box.append(dot, text);
  box.addEventListener('click', () => {
    state.folded = !state.folded;
    try { localStorage.setItem(KEY, state.folded ? '1' : '0'); } catch { /* private mode */ }
    draw();
  });

  function draw() {
    const v = view(state.data, Date.now() / 1000);
    // React fills #root later than this script starts; before that and on the login page nothing is shown.
    const root = document.getElementById('root');
    if (!v || !root || !root.childElementCount || document.querySelector('input[type="password"]')) { box.style.display = 'none'; return; }
    box.style.display = 'flex';
    dot.style.background = v.color;
    main.textContent = `${v.main} Segm./min ${v.trend}`.trim();
    sub.textContent = v.sub;
    text.style.display = state.folded ? 'none' : 'flex';
    box.style.padding = state.folded ? '6px' : '6px 10px';
    box.title = v.title;
    box.setAttribute('aria-label', `${v.main} Segmente pro Minute, ${v.sub}`);
    box.setAttribute('aria-expanded', String(!state.folded));
  }
  async function load() {
    if (document.hidden) return;
    try {
      const r = await fetch(URL_, { cache: 'no-store' });
      if (!r.ok || !String(r.headers.get('content-type')).includes('json')) throw new Error(String(r.status));
      state.data = await r.json(); state.errors = 0;
    } catch { state.errors += 1; }
    draw();
  }
  const start = () => { document.body.append(box); load(); setInterval(load, EVERY); setInterval(() => { if (!document.hidden) draw(); }, 2000); };
  document.addEventListener('visibilitychange', load);
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();

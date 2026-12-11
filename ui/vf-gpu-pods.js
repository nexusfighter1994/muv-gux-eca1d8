// vf-custom: GPU pods in the VidForge UI (owner 11.12.2026: "Will das auch in der ui sehen als vultr inkl concurrency usw").
// A small panel at the bottom right of every page: provider (Vultr / RunPod), GPU, state, busy slots / slots, waiting
// jobs, pod jobs per minute, services, uptime, cost and the Vultr credit left. Data: GET /api/vf-custom/pods (owner only,
// served by the static-pod hook). Hidden while the route answers 401/403/404 or no pod and no Vultr credit is known.
(() => {
  if (window.__vfGpuPods) return;
  window.__vfGpuPods = true;
  const URL_ = '/api/vf-custom/pods';
  const KEY = 'vf-gpu-pods-open';
  const css = `
  #vf-gpu-pods{position:fixed;right:14px;bottom:14px;z-index:60;display:flex;flex-direction:column;align-items:flex-end;font-size:12px;line-height:1.4;font-family:inherit;color:#e7e5e4}
  #vf-gpu-pods .vgp-pill{display:flex;align-items:center;gap:8px;padding:6px 11px;border-radius:999px;border:1px solid rgba(255,255,255,.1);
    background:rgba(20,20,20,.92);backdrop-filter:blur(6px);cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.35);white-space:nowrap}
  #vf-gpu-pods .vgp-pill:hover{border-color:rgba(245,158,11,.55)}
  #vf-gpu-pods .vgp-dot{width:8px;height:8px;border-radius:50%;background:#22c55e;flex:none}
  #vf-gpu-pods .vgp-dot.warn{background:#f59e0b} #vf-gpu-pods .vgp-dot.off{background:#78716c}
  #vf-gpu-pods .vgp-card{width:330px;margin-bottom:8px;padding:12px 14px;border-radius:12px;border:1px solid rgba(255,255,255,.1);
    background:rgba(20,20,20,.96);backdrop-filter:blur(6px);box-shadow:0 8px 30px rgba(0,0,0,.45)}
  #vf-gpu-pods .vgp-head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px}
  #vf-gpu-pods .vgp-title{font-weight:600;font-size:13px} #vf-gpu-pods .vgp-muted{color:#a8a29e}
  #vf-gpu-pods .vgp-pod{padding:8px 0;border-top:1px solid rgba(255,255,255,.07)}
  #vf-gpu-pods .vgp-row{display:flex;justify-content:space-between;gap:10px;margin:2px 0}
  #vf-gpu-pods .vgp-bar{height:6px;border-radius:3px;background:rgba(255,255,255,.08);overflow:hidden;margin:4px 0 2px}
  #vf-gpu-pods .vgp-bar>i{display:block;height:100%;background:linear-gradient(90deg,#f59e0b,#f97316)}
  #vf-gpu-pods .vgp-tag{display:inline-block;padding:0 6px;border-radius:6px;background:rgba(255,255,255,.07);margin-left:4px}
  #vf-gpu-pods .vgp-tag.no{opacity:.45;text-decoration:line-through}
  #vf-gpu-pods .vgp-credit{padding-top:8px;border-top:1px solid rgba(255,255,255,.07)}`;
  const money = v => (Number(v) || 0).toFixed(2).replace('.', ',') + ' $';
  const dur = s => { s = Number(s) || 0; const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? `${h} h ${m} min` : `${m} min`; };
  const STATE = { ready: 'bereit', booting: 'startet', quarantined: 'gesperrt', terminating: 'wird beendet', terminate_requested: 'wird beendet' };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const row = (a, b) => { const r = el('div', 'vgp-row'); r.append(el('span', 'vgp-muted', a), el('span', '', b)); return r; };

  let root = null, data = null, open = localStorage.getItem(KEY) === '1', stopped = false, timer = null;

  function render() {
    const pods = (data && data.pods) || [];
    const credit = data && data.vultr;
    if (!data || (!pods.length && !credit)) { if (root) root.hidden = true; return; }
    if (!root) {
      const style = el('style'); style.textContent = css; document.head.append(style);
      root = el('div'); root.id = 'vf-gpu-pods'; document.body.append(root);
    }
    root.hidden = false;
    root.replaceChildren();
    const busy = pods.reduce((s, p) => s + (p.inflight || 0), 0), slots = pods.reduce((s, p) => s + (p.slots || 0), 0);
    const perMin = pods.reduce((s, p) => s + (p.jobsPerMin || 0), 0);
    const ready = pods.some(p => p.state === 'ready');
    if (open) {
      const card = el('div', 'vgp-card');
      const head = el('div', 'vgp-head');
      head.append(el('span', 'vgp-title', 'GPU-Pods'), el('span', 'vgp-muted', `Stand ${new Date(data.at).toLocaleTimeString()}`));
      card.append(head);
      if (!pods.length) card.append(el('div', 'vgp-muted', 'Kein Pod aktiv.'));
      for (const p of pods) {
        const box = el('div', 'vgp-pod');
        const title = el('div', 'vgp-row');
        title.append(el('b', '', p.label || p.provider), el('span', p.state === 'ready' ? '' : 'vgp-muted', STATE[p.state] || p.state));
        box.append(title);
        box.append(row('Belegt / Plätze', `${p.inflight} / ${p.slots}`));
        const bar = el('div', 'vgp-bar'), fill = el('i'); fill.style.width = `${p.slots ? Math.min(100, Math.round(p.inflight / p.slots * 100)) : 0}%`; bar.append(fill); box.append(bar);
        box.append(row('Aufträge / min (10 min)', String(p.jobsPerMin).replace('.', ',')));
        const caps = el('span', '');
        for (const [k, label] of [['fflow', 'ffmpeg'], ['siglip', 'SigLIP'], ['render', 'Render']]) {
          caps.append(el('span', 'vgp-tag' + (p.capabilities && p.capabilities[k] === false ? ' no' : ''), label));
        }
        const cr = el('div', 'vgp-row'); cr.append(el('span', 'vgp-muted', 'Dienste'), caps); box.append(cr);
        box.append(row('Läuft seit', dur(p.upSeconds)));
        box.append(row('Kosten', p.costPerHr != null ? `${money(p.costPerHr)}/h · ${p.paidBy}` : p.paidBy));
        if (p.failures) box.append(row('Fehler in Folge', String(p.failures)));
        card.append(box);
      }
      card.append(row('Wartend auf Pod-Platz', String(data.waiting || 0)));
      if (credit) {
        const c = el('div', 'vgp-credit');
        c.append(row('Vultr-Guthaben', money(credit.remainingUsd)));
        c.append(row('Reicht noch', `ca. ${String(credit.hoursLeft).replace('.', ',')} h`));
        c.append(row('Server wird gelöscht bei', money(credit.limitUsd)));
        c.append(row('Geprüft', new Date(credit.at).toLocaleTimeString()));
        card.append(c);
      }
      root.append(card);
    }
    const pill = el('div', 'vgp-pill');
    const dot = el('span', 'vgp-dot' + (ready ? (busy >= slots && data.waiting ? ' warn' : '') : ' off'));
    const label = pods.length ? `${pods.map(p => p.provider + ' ' + String(p.label || '').replace(/^Vultr\s+|NVIDIA\s+|\s·.*$/g, '')).join(', ')} · ${busy}/${slots} · ${String(Math.round(perMin * 10) / 10).replace('.', ',')}/min`
      : 'Kein GPU-Pod';
    pill.append(dot, el('span', '', label));
    if (credit) pill.append(el('span', 'vgp-muted', `· ${money(credit.remainingUsd)}`));
    pill.title = open ? 'GPU-Pods ausblenden' : 'GPU-Pods anzeigen';
    pill.addEventListener('click', () => { open = !open; localStorage.setItem(KEY, open ? '1' : '0'); render(); });
    root.append(pill);
  }

  async function refresh() {
    if (stopped || document.visibilityState !== 'visible') return;
    try {
      const r = await fetch(URL_, { credentials: 'same-origin', cache: 'no-store' });
      if (r.status === 401 || r.status === 403 || r.status === 404) { data = null; render(); return; }
      if (!r.ok) return;
      data = await r.json();
      render();
    } catch { /* keep the last view */ }
  }
  timer = setInterval(refresh, 15000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refresh(); });
  void refresh();
})();

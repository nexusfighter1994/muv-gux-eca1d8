(() => {
  // 11.12.2026 owner: "Starte die guenstigste Karte und binde sie wie runpod ein bis unser guthaben verbraucht ist".
  // A fixed GPU server (Vultr A16, Frankfurt) runs the stock RunPod pod image; this hooks it into the stock RunPod pool:
  //  - vce(): pod ids starting "vultr" get http://<host>:<port> instead of https://<id>-<port>.proxy.runpod.net
  //  - wt(): RunPod REST calls for such ids are answered locally (GET = RUNNING, terminate/DELETE = gone); no RunPod call
  //  - every 60 s: if no static pod is in the pool and the host answers /v1/health, a pod record is added and booted
  //    through the stock check zGn (heartbeat, health, NVENC, routes, capabilities) -> ready, like a RunPod pod.
  //  - hW(): plain http to exactly that host on 8000-8002 passes the app's HTTPS-only outbound check
  //  - idleSinceMs reads NaN for it, so the stock idle drain never ends it; heartbeat/failure handling stays stock.
  // Cost 0 $/h in the pool: paid from Vultr credit; the Vultr cost guard (claude-watch/vultr) deletes the server at
  // <= 3 $ credit. RunPod offers stay out (pool budget maxHourlySpend 0.01 $/h).
  // Knob /data/runtime/vf-static-pod.json {enabled, host, ...}. Way back: globalThis.__vfStaticPod.uninstall().
  const G = globalThis, fs = require("fs");
  const CFG = "/data/runtime/vf-static-pod.json", PREFIX = "vultr";
  const isStatic = id => typeof id === "string" && id.startsWith(PREFIX);
  const readCfg = () => { try { return JSON.parse(fs.readFileSync(CFG, "utf8")); } catch { return { enabled: false }; } };
  const S = G.__vfStaticPod || (G.__vfStaticPod = { fake: new Map(), log: [], injected: 0 });
  const note = m => { S.log.push(new Date().toISOString() + " " + m); while (S.log.length > 30) S.log.shift(); };
  S.host = readCfg().host || S.host;
  // The cost guard refreshes every ten minutes. Stop offering slots one
  // billing hour early; keep already leased work on its original deadline.
  const readCreditState = () => {
    try {
      const x = JSON.parse(fs.readFileSync("/data/runtime/vf-vultr-credit.json", "utf8"));
      const age = Date.now() - Date.parse(x.at);
      if (x.instanceStatus !== "active" || !(age >= -60000 && age < 25 * 60000)
          || ![x.remainingUsd, x.limitUsd, x.hourlyUsd].every(Number.isFinite)
          || x.limitUsd < 0 || x.hourlyUsd <= 0 || x.remainingUsd <= x.limitUsd) return "offline";
      return x.remainingUsd - x.limitUsd <= x.hourlyUsd ? "drain" : "active";
    } catch { return "offline"; }
  };
  // The slot predicate runs repeatedly inside a synchronous scheduling pass.
  let validUntil = 0, cachedPhase;
  const creditState = () => {
    const now = Date.now();
    if (now >= validUntil || now < validUntil - 1000) {
      cachedPhase = readCreditState();
      validUntil = now + 1000;
    }
    return cachedPhase;
  };
  S.creditState = creditState;
  if (!SVt.__vfVultrDrain) {
    const usable = SVt;
    SVt = function vfVultrAdmission(p, ...args) {
      if (!args.length && p && isStatic(p.id) && (!S.accepting || S.creditState() !== "active")) return false;
      return usable.call(this, p, ...args);
    };
    SVt.__vfVultrDrain = usable;
  }

  if (!S.vceOrig) S.vceOrig = vce;
  const vceOrig = S.vceOrig;
  vce = function vfStaticVce(e, t = b7.fflow) { return isStatic(e) && S.host ? `http://${S.host}:${t}` : vceOrig(e, t); };

  if (!wt.__vfStatic) {
    const inner = wt;
    const RE = /^https:\/\/(?:api\.runpod\.io\/v2|rest\.runpod\.io\/v1)\/pods\/([^/?]+)(\/[a-z]+)?/;
    const w = function vfStaticPodWt(url, opts = {}) {
      const m = typeof url === "string" ? RE.exec(url) : null;
      if (m && isStatic(decodeURIComponent(m[1]))) {
        const id = decodeURIComponent(m[1]), method = String((opts && opts.method) || "GET").toUpperCase();
        const rec = S.fake.get(id);
        if (m[2] || method === "DELETE") { if (rec) rec.deleted = true; note(`terminate ${id}`); return Promise.resolve({}); }
        if (!rec || rec.deleted) { const e = new Error("static pod gone"); e.status = 404; e.detail = { status: 404, body: "" }; return Promise.reject(e); }
        return Promise.resolve({ id, name: id, status: "RUNNING", desiredStatus: "RUNNING", image: rec.image, cost: 0, costPerHr: 0, cloud: "SECURE",
          gpu: { id: rec.gpuType, count: 1, vcpuCount: rec.vcpu }, vcpuCount: rec.vcpu, runtime: { uptime: Math.round((Date.now() - rec.at) / 1000) } });
      }
      return inner.call(this, url, opts);
    };
    w.__vfStatic = true; w.__vfOrig = inner; w.__vfInner = inner;
    wt = w;
  }

  // The app's outbound check (hW, used by every pod request via uy) admits only HTTPS. The pod serves plain HTTP; the
  // Vultr firewall admits only this server's IP on 22 + 8000-8002. Exactly http://<host>:8000-8002 passes; all else stock.
  if (!hW.__vfStatic) {
    const innerHW = hW;
    const h = async function vfStaticHW(e, o) {
      try { const u = new URL(String(e)); if (u.protocol === "http:" && S.host && u.hostname === S.host && /^800[012]$/.test(u.port) && !u.username && !u.password) return u; } catch { /* stock check reports it */ }
      return innerHW(e, o);
    };
    h.__vfStatic = true; h.__vfInner = innerHW;
    hW = h;
  }

  if (!hW.__vfVultrGuard) {
    const old = hW;
    const guard = async function vfVultrGuard(e, o) {
      let u;
      try { u = new URL(String(e)); } catch { return old.call(this, e, o); }
      if (S.host && u.protocol === "http:" && u.hostname === S.host && S.creditState() === "offline")
        throw new Error("Static GPU host no longer verified");
      return old.call(this, e, o);
    };
    guard.__vfVultrGuard = true;
    guard.__vfStatic = true;
    guard.__vfInner = old.__vfInner;
    hW = guard;
  }
  // Only the GPU agent knows how many browser renders can actually run.
  // Reserve synchronously before acquire() or concurrent rescues oversubscribe it.
  S.renderGate ||= { pending: 0, reserved: 0, overflow: 0, generation: 0 };
  const gate = S.renderGate;
  const isRender = w => w === "animations" || w === "infographics";
  function staticOnly() {
    return ur.pods.some(p => isStatic(p.id)) &&
      !ur.pods.some(p => !isStatic(p.id) && p.state === "ready" && p.capabilities?.render);
  }
  function canSend() {
    if (!S.accepting || S.creditState() !== "active" || !(gate.free > 0) ||
        gate.pending >= gate.limit || Date.now() >= gate.validUntil) return false;
    return ur.pods.some(p => p.id === gate.id && p.state === "ready" &&
      p.capabilities?.render && !p.disabledServices?.has("render") && p.inflight < LM(p));
  }
  const generation = ++gate.generation;
  gate.free = 0;
  gate.validUntil = 0;
  // A hot install can run inside a render. Pool timers must have the same
  // context as at boot, never the installing job's abort signal or lease.
  function maintenance(fn) {
    if (typeof jBr === "undefined" && typeof Mhe === "undefined" && typeof uKr === "undefined") return fn();
    const scopes = [jBr, Mhe, uKr, m6e, _Ct, ECt];
    return scopes.reduceRight((next, scope) => () => scope.run(undefined, next), fn)();
  }
  let probing = false;
  async function probeRender() {
    if (probing || generation !== gate.generation) return;
    const pod = ur.pods.find(p => isStatic(p.id) && p.state === "ready");
    if (!pod || !S.accepting || creditState() !== "active") { gate.free = 0; gate.validUntil = 0; return; }
    probing = true;
    const before = gate.reserved;
    const started = Date.now();
    try {
      const info = await _Gn(pod, b7.render);
      if (generation !== gate.generation) return;
      gate.free = 0;
      gate.validUntil = 0;
      if (!info || info.status !== "healthy" ||
          ![info.concurrency, info.running, info.queued].every(n => Number.isSafeInteger(n) && n >= 0) ||
          info.concurrency < 1 || info.running > info.concurrency) return;
      gate.id = pod.id; gate.limit = info.concurrency;
      gate.running = info.running; gate.queued = info.queued;
      gate.validUntil = started + 25000;
      // Subtract admissions since the probe began, including work still uploading.
      gate.free = Math.max(0, info.concurrency - info.running - info.queued - (gate.reserved - before));
    } catch { if (generation === gate.generation) { gate.free = 0; gate.validUntil = 0; } }
    finally { probing = false; }
  }
  S.canSendRender = canSend;
  if (!Irt.__vfStaticRender) {
    const original = Irt;
    Irt = function vfRenderAvailable(workload, ...rest) {
      if (!original.call(this, workload, ...rest)) return false;
      if (!isRender(workload) || !staticOnly()) return true;
      return S.canSendRender();
    };
    Irt.__vfStaticRender = original;
  }
  if (!fXa.__vfStaticRender) {
    const original = fXa;
    fXa = async function vfRenderAcquire(job, label, work, workload, ...rest) {
      if (!isRender(workload) || !staticOnly())
        return original.call(this, job, label, work, workload, ...rest);
      if (!S.canSendRender()) { gate.overflow++; return work(); }
      gate.pending++; gate.reserved++; gate.free--;
      try { return await original.call(this, job, label, work, workload, ...rest); }
      finally { gate.pending--; }
    };
    fXa.__vfStaticRender = original;
  }
  if (S.renderTimer) clearInterval(S.renderTimer);
  S.renderTimer = maintenance(() => setInterval(probeRender, 10000));
  S.renderTimer.unref?.();
  // Preserve the established explicit timeouts. Never extend the outer lease.
  if (!Hlo.__vfStatic) {
    const innerHlo = Hlo;
    const h = function vfStaticHlo(e, kind, spec, opts) {
      try {
        const url = String((e && (e.renderBaseUrl || e.baseUrl)) || "");
        const f = Number(readCfg().renderTimeoutFactor);
        const factor = f >= 1 && f <= 10 ? f : 4;
        const base = Number(opts?.timeoutMs) || Number(spec?.timeoutMs);
        if (S.host && url.startsWith("http://" + S.host + ":") && opts && Number.isFinite(base) && base > 0) {
          const t = Math.round(base * factor);
          opts = { ...opts, timeoutMs: t };
          if (spec && typeof spec === "object" && Number(spec.timeoutMs) > 0) spec = { ...spec, timeoutMs: t };
          S.renderStretched = (S.renderStretched || 0) + 1;
        }
      } catch { /* stock call below */ }
      return innerHlo.call(this, e, kind, spec, opts);
    };
    h.__vfStatic = true; h.__vfInner = innerHlo;
    Hlo = h;
  }

  async function healthy(c, key) {
    try {
      const r = await fetch(`http://${c.host}:8000/v1/health`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return false;
      const j = await r.json(), d = j && j.data || j, g = d && d.ffmpeg && d.ffmpeg.gpu;
      return !!(d && d.status === "healthy" && g && g.ready === true && g.h264_nvenc === true);
    } catch { return false; }
  }

  async function tick() {
    const c = readCfg();
    const phase = c.enabled && c.host ? creditState() : "disabled";
    S.accepting = phase === "active";
    if (!S.accepting) {
      for (const p of ur.pods.filter(x => isStatic(x.id) && x.state === "ready")) {
        if (p.inflight === 0 && !p.activeLeases?.size && !p.terminationPromise) {
          // Local accounting only. Never cancel jobs or contact the old IP here.
          XYa(p, "terminated", "static GPU admission stopped: " + phase);
          S.fake.delete(p.id);
        }
      }
      return phase;
    }
    S.host = c.host;
    // Slots: the pod finishes a trim in ~1 s, but the app holds each lease ~1 min (its own event loop is busy), so the
    // GPU idles at the stock 6 (R3 of 16 GB). knob "slots" sets the app-side count: LM = min(R3(vramGb), safeConcurrency).
    const want = Math.floor(Number(c.slots));
    for (const p of ur.pods) if (isStatic(p.id) && p.state === "ready" && want > 0) {
      if (p.vramGb !== want * 2 + 4) p.vramGb = want * 2 + 4;
      if (p.safeConcurrency !== want) { p.safeConcurrency = want; note(`slots ${p.id} -> ${want}`); kVt(); }
    }
    // 11.12. 12:10Z: the app switches a pod service off after 2 failures (siglip, render) and only the RunPod controller
    // (off for this pod) would switch it back on. SigLIP comes back after reenableMin (knob, default 15 min); render stays
    // off unless knob reenableRender is true (6 vCPU: long Remotion renders timed out, 11:51Z).
    const reMin = Number(c.reenableMin) > 0 ? Number(c.reenableMin) : 15;
    if (!S.offSince) S.offSince = new Map();
    for (const p of ur.pods) if (isStatic(p.id) && p.state === "ready" && p.disabledServices) {
      for (const svc of ["siglip", "render"]) {
        const key = p.id + "|" + svc;
        if (!p.disabledServices.has(svc)) { S.offSince.delete(key); continue; }
        if (svc === "render" && c.reenableRender !== true) continue;
        if (!S.offSince.has(key)) { S.offSince.set(key, Date.now()); continue; }
        if (Date.now() - S.offSince.get(key) < reMin * 60e3) continue;
        p.disabledServices.delete(svc); if (p.serviceFailures) p.serviceFailures[svc] = 0; S.offSince.delete(key);
        note(`${svc} back on ${p.id} after ${reMin} min`);
        HGn(p).then(() => kVt(), () => {});
      }
    }
    if (ur.pods.some(p => isStatic(p.id))) return "present";
    if (Date.now() < (S.cooldownUntil || 0)) return "cooldown";
    if (!Du().gpuFfmpegEnabled) return "pool-off";
    if (S.booting) return "booting";
    const key = fs.readFileSync(c.keyFile || "/data/runtime/vf-static-pod.key", "utf8").trim();
    if (!(await healthy(c, key))) { S.cooldownUntil = Date.now() + 2 * 60e3; return "host-not-ready"; }
    if (!S.accepting || !readCfg().enabled || readCreditState() !== "active" ||
        ur.pods.some(p => isStatic(p.id)) || S.booting) return "drain";
    S.booting = true;
    const gpuType = c.gpuType || "NVIDIA A16", vram = Number(c.vramGb) || 16, vcpu = Number(c.vcpu) || 6;
    const id = PREFIX + (c.name || "a16") + Date.now().toString(36);
    S.fake.set(id, { at: Date.now(), image: xrt(), gpuType, vcpu, deleted: false });
    try { (G.__vfRunpodPodCpu || new Map()).set(id, vcpu); } catch { /* evidence only */ }
    const d = { id, endpoint: vce(id), gpuType, vramGb: vram, targetSlots: R3(vram, gpuType), costPerHr: 0, cloudType: "SECURE", ownerJobId: null,
      image: xrt(), workerKey: key, createdAt: ge(), state: "booting", inflight: 0, vfStatic: true };
    if (!Number.isFinite(ur.nominalSlots)) ur.nominalSlots = d.targetSlots;
    YYa(d); MYa(d.id, key); ur.pods.push(d); Dl();
    note(`boot ${id} ${d.endpoint.replace(/:\d+$/, "")} slots ${d.targetSlots}`);
    try {
      const f = await zGn("static", d, { hasAlternativeOffer: () => false });
      d.state = "ready";
      d.safeConcurrency = Math.max(0, Math.floor(Number(f && f.ffmpeg && f.ffmpeg.gpu && f.ffmpeg.gpu.safe_concurrency)) || 0);
      d.safeConcurrencySource = (f && f.ffmpeg && f.ffmpeg.gpu && f.ffmpeg.gpu.safe_concurrency_source) || "configured";
      d.readyAt = ge();
      Object.defineProperty(d, "idleSinceMs", { get: () => NaN, set: () => {}, configurable: true, enumerable: true });
      J2(d.id, { state: "ready", ready_at: d.readyAt }); Dl(); IVt(); kVt();
      S.injected++;
      note(`ready ${id} safe ${d.safeConcurrency} caps ${JSON.stringify(d.capabilities || {})}`);
      return "ready";
    } catch (err) {
      S.cooldownUntil = Date.now() + 5 * 60e3;
      note(`boot failed ${id}: ${String(err && err.message || err).slice(0, 200)}`);
      try { await zy(d, "static pod boot failed", { finalState: "boot_timeout", lastError: String(err && err.message || err), replenish: false }); } catch { /* removed or retried by stock */ }
      return "boot-failed";
    } finally { S.booting = false; }
  }

  // UI data (owner 11.12.: "Will das auch in der ui sehen als vultr inkl concurrency usw"): leases per pod (counted in
  // WGn, the stock slot hand-out) and a small owner-only route GET /api/vf-custom/pods read by /assets/vf-gpu-pods.js.
  if (!S.leaseLog) S.leaseLog = new Map();
  if (!WGn.__vfStatic) {
    const innerWGn = WGn;
    const g = function vfStaticWGn(e) {
      const l = innerWGn(e);
      try {
        if (l && l.podId) {
          const now = Date.now(), a = S.leaseLog.get(l.podId) || [];
          a.push(now); while (a.length && now - a[0] > 15 * 60e3) a.shift();
          S.leaseLog.set(l.podId, a);
        }
      } catch { /* counting only */ }
      return l;
    };
    g.__vfStatic = true; g.__vfInner = innerWGn;
    WGn = g;
  }
  S.view = () => {
    const now = Date.now();
    let credit = null;
    try { credit = JSON.parse(fs.readFileSync("/data/runtime/vf-vultr-credit.json", "utf8")); } catch { credit = null; }
    if (credit && Number(credit.hourlyUsd) > 0) credit.hoursLeft = Math.max(0, Math.round((Number(credit.remainingUsd) - Number(credit.limitUsd || 0)) / Number(credit.hourlyUsd) * 10) / 10);
    const pods = ur.pods.map(p => {
      const st = isStatic(p.id), a = (S.leaseLog.get(p.id) || []).filter(t => now - t < 10 * 60e3);
      return { id: p.id, provider: st ? "Vultr" : "RunPod", label: st ? `Vultr ${p.gpuType} · Frankfurt` : String(p.gpuType || "GPU"),
        state: p.state, inflight: p.inflight || 0, slots: LM(p), capabilities: p.capabilities || null,
        costPerHr: st ? (credit ? Number(credit.hourlyUsd) || null : null) : p.costPerHr, paidBy: st ? "Vultr-Guthaben" : "RunPod",
        upSeconds: p.createdAt ? Math.max(0, Math.round((now - Date.parse(p.createdAt)) / 1000)) : null,
        jobsPerMin: Math.round(a.length / 10 * 10) / 10, failures: p.consecutiveFailures || 0 };
    });
    const {pending,reserved,limit,running,queued,validUntil} = gate;
    return { at: new Date(now).toISOString(), poolOn: !!Du().gpuFfmpegEnabled, waiting: ur.waiters.length, pods, vultr: credit, staticAdmission: S.accepting ? creditState() : S.last?.r,
      staticRender: {pending,reserved,limit,running,queued,fresh:now < validUntil,available:canSend()?Math.min(gate.free,limit-pending):0} };
  };
  // The express app (bundle name Ar) is not reachable from this eval scope: take it from the HTTP server's listener.
  const appOf = () => {
    for (const h of process._getActiveHandles()) {
      try { const l = h && typeof h.listeners === "function" ? h.listeners("request") : []; if (l.length && l[0]._router) return l[0]; } catch { /* next */ }
    }
    return null;
  };
  let ownerOnly;
  try { ownerOnly = Ox; } catch { ownerOnly = null; }
  if (typeof ownerOnly !== "function") ownerOnly = (req, res, next) => req.authUser && req.authUser.role === "owner" ? next() : res.status(req.authUser ? 403 : 401).json({ error: "owner only" });
  const app = appOf();
  if (!S.route && app) {
    const router = app._router, before = router.stack.length;
    app.get("/api/vf-custom/pods", ownerOnly, (_req, res) => {
      try { res.set("Cache-Control", "no-store"); res.json(globalThis.__vfStaticPod ? globalThis.__vfStaticPod.view() : { pods: [] }); }
      catch (e) { res.status(500).json({ error: String(e && e.message || e) }); }
    });
    const added = router.stack.splice(before);
    const at = router.stack.findIndex(l => l.route && l.route.path === "/api/vf-custom/status");
    router.stack.splice(at >= 0 ? at + 1 : 0, 0, ...added);
    S.route = added[0]; S.app = app;
  }

  if (S.timer) clearInterval(S.timer);
  const run = () => tick().then(r => { S.last = { at: new Date().toISOString(), r }; }, e => { S.last = { at: new Date().toISOString(), r: "error", e: String(e && e.stack || e).slice(0, 300) }; S.booting = false; });
  S.timer = maintenance(() => setInterval(run, 60e3)); if (S.timer.unref) S.timer.unref();
  S.status = () => ({ last: S.last, injected: S.injected, log: S.log.slice(-8), pods: ur.pods.filter(p => isStatic(p.id)).map(p => ({ id: p.id, state: p.state, inflight: p.inflight, slots: LM(p), safe: p.safeConcurrency, caps: p.capabilities, endpoint: String(p.endpoint).replace(/:\d+$/, "") })) });
  S.uninstall = () => {
    if (Irt.__vfStaticRender) Irt = Irt.__vfStaticRender;
    if (fXa.__vfStaticRender) fXa = fXa.__vfStaticRender;
    clearInterval(S.renderTimer); gate.generation++;
    if (SVt.__vfVultrDrain) SVt = SVt.__vfVultrDrain;
    clearInterval(S.timer); S.timer = null;
    for (const p of ur.pods.filter(x => isStatic(x.id))) zy(p, "static pod uninstalled", { replenish: false }).catch(() => {});
    setTimeout(() => { if (wt.__vfStatic) wt = wt.__vfInner; if (hW.__vfStatic) hW = hW.__vfInner; if (WGn.__vfStatic) WGn = WGn.__vfInner; if (Hlo.__vfStatic) Hlo = Hlo.__vfInner; if (S.app) { const st = S.app._router.stack, i = st.indexOf(S.route); if (i >= 0) st.splice(i, 1); } vce = S.vceOrig; delete G.__vfStaticPod; }, 90e3);
    return "uninstalling";
  };
  maintenance(() => { run(); void probeRender(); });
  return "installed host " + S.host;
})()

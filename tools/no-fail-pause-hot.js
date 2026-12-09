(() => {
  // 2026-12-02, owner: "die app soll bei nem fehler nicht pausieren". The stock IRe (markJobFailed) pauses the whole queue
  // with RRe(true) on every failed video. IRe is also kept as a plain value in a service object, so instead of IRe this wraps
  // RRe (looked up at call time): RRe(true) coming from inside IRe is skipped; the user's own pause action (ede -> RRe(true))
  // and every un-pause still work. Switch back: globalThis.__vfFailPause = true. Module scope (rp/hot-run.sh).
  if (typeof RRe !== "function" || typeof IRe !== "function") return "unchanged:RRe/IRe missing";
  if (RRe.__vfNoFailPause) return "unchanged:already wrapped";
  const orig = RRe;
  const st = (globalThis.__vfNoFailPauseStats ||= { suppressed: 0, passed: 0, last: null, since: new Date().toISOString() });
  function noFailPauseRRe(paused, ...rest) {
    if (paused === true && globalThis.__vfFailPause !== true) {
      const limit = Error.stackTraceLimit;
      let stack = "";
      try { Error.stackTraceLimit = 8; stack = String(new Error().stack || ""); } finally { Error.stackTraceLimit = limit; }
      if (/\bat IRe \(/.test(stack)) { st.suppressed++; st.last = new Date().toISOString(); return { ...EB() }; }
    }
    st.passed++;
    return orig.call(this, paused, ...rest);
  }
  noFailPauseRRe.__vfNoFailPause = true;
  noFailPauseRRe.original = orig;
  RRe = noFailPauseRRe;
  // self-test without touching the queue: a function named IRe that calls the wrapper with a stub original
  let probe = "?";
  try {
    const fake = { called: 0 };
    const w = function (p) { const lim = Error.stackTraceLimit; let s = ""; try { Error.stackTraceLimit = 8; s = String(new Error().stack || ""); } finally { Error.stackTraceLimit = lim; } return /\bat IRe \(/.test(s) ? "skip" : (fake.called++, "pass"); };
    const IReProbe = { IRe(p) { return w(p); } }.IRe;
    probe = IReProbe(true) + "/" + w(true);
  } catch (e) { probe = "error " + String(e && e.message || e); }
  return "set:no-fail-pause live (RRe wrapped), probe " + probe + ", queue paused now " + Boolean(EB().paused);
})()

(() => {
  // 17.12.2026 hot fix (owner: "mach dann freepi da raus wenn wir dadurch quali verlieren bei den grossen steps").
  // Freepi stops every answer at 8,192 tokens with reasoning cut at 5,461 (usage of 4,403 answers 00-02Z): the visual plan
  // and thumbnail prompts came back cut (bad JSON) or nearly empty. Big steps skip Freepi and go to the next leg.
  // How: surplus-model-keys pushes a trace record {kind} inside the leg's AsyncLocalStorage scope ({surplusKey}); a push hook
  // copies the kind into that scope, and a fetch guard answers a Freepi request of a big step with a local HTTP 400 (no
  // request leaves the server; Freepi has retries 0, so the leg hands over at once). Plain evaluate only; until the next
  // restart, then surplus-model-keys v25g does the same with the knob vf-freepi.json "skipKinds".
  const G = globalThis;
  if (G.__vfFreepiBigSteps && G.__vfFreepiBigSteps.active) return 'unchanged: active since ' + G.__vfFreepiBigSteps.at;
  const req = process.getBuiltinModule('module').createRequire('/app/server/dist/index.mjs');
  const entry = req.cache[req.resolve('/app/server/dist/vf-custom/surplus-model-keys.cjs')];
  const m = entry && entry.exports;
  if (!m || !m.keyScope || !Array.isArray(m.requestTrace)) return 'unchanged: surplus-model-keys exports missing';
  const scope = m.keyScope, trace = m.requestTrace, prev = G.fetch;
  if (typeof prev !== 'function' || typeof scope.getStore !== 'function') return 'unchanged: no fetch or scope';
  const SKIP = new Set(['visualPlannerDocs', 'visualPlannerTop10', 'thumbnailPromptWriter', 'thumbnailBlueprintAnalyzer',
    'hyperframesAuthor', 'segmentPlanner', 'segmentPlannerCombined', 'overlayTargetRefiner']);
  const st = { active: true, at: new Date().toISOString(), version: 'freepi-bigsteps-guard-v1', freepiCalls: 0, kept: 0,
    byKind: {}, noKind: 0, errors: 0, lastAt: null, skip: [...SKIP] };
  const push = Array.prototype.push;
  const pushHook = function vfFreepiKindNote(...items) {
    try {
      const s = scope.getStore();
      const r = items.length === 1 ? items[0] : null;
      if (s && typeof s === 'object' && r && typeof r.kind === 'string') s.vfKind = r.kind;
    } catch (e) { st.errors++; }
    return push.apply(this, items);
  };
  const guard = function vfFreepiBigSteps(input, init) {
    try {
      if (st.active) {
        const s = scope.getStore();
        if (s && s.surplusKey === 'freepi') {
          const url = typeof input === 'string' ? input : (input && typeof input.url === 'string') ? input.url : String(input || '');
          if (url.includes('inference.freepi.ai')) {
            st.freepiCalls++;
            if (!s.vfKind) st.noKind++;
            else if (SKIP.has(s.vfKind)) {
              st.kept++; st.byKind[s.vfKind] = (st.byKind[s.vfKind] || 0) + 1; st.lastAt = new Date().toISOString();
              return Promise.resolve(new Response(JSON.stringify({ error: { type: 'vf_output_cap', code: 'vf_output_cap',
                message: 'vf-custom: Freepi stops at 8192 tokens; big step ' + s.vfKind + ' goes to the next leg' } }),
              { status: 400, headers: { 'content-type': 'application/json' } }));
            }
          }
        }
      }
    } catch (e) { st.errors++; }
    return prev.apply(this, arguments);
  };
  for (const k of Object.keys(prev)) { try { guard[k] = prev[k]; } catch { /* read-only */ } }
  if (prev.__vfFreepiAdHeader) guard.__vfFreepiAdHeader = prev.__vfFreepiAdHeader;
  guard.__vfFreepiBigStepsPrev = prev;
  st.restore = () => {
    st.active = false;
    if (trace.push === pushHook) delete trace.push;
    if (G.fetch === guard) G.fetch = prev;
    return G.fetch === prev ? 'restored' : 'deactivated (fetch re-wrapped since)';
  };
  Object.defineProperty(trace, 'push', { value: pushHook, configurable: true, writable: true, enumerable: false });
  G.fetch = guard;
  G.__vfFreepiBigSteps = st;
  return 'set: ' + st.version + ' ' + st.at;
})()

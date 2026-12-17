(() => {
  // 17.12.2026 visual-plan test (owner: "deepseek-v4.1-flash-1214 auch in den Vergleich miteinbeziehen! Und testen go!"):
  // records the production visualPlannerDocs requests (payload only, never headers or keys) and what each leg answered
  // (status, finish reason, length, valid JSON, chunks covered). Pass-through: every call goes to the previous fetch
  // unchanged. Removes itself after 5 h. Read with vp-capture-read.js; remove early with __vfVpCapture.restore().
  const G = globalThis;
  if (G.__vfVpCapture && G.__vfVpCapture.active) return 'unchanged: already active since ' + G.__vfVpCapture.at;
  const fs = process.getBuiltinModule('fs');
  const DIR = '/data/runtime/vp-compare-20261217';
  const MARK = 'assigns visual elements to each chunk';
  const prev = G.fetch;
  if (typeof prev !== 'function') return 'unchanged: no fetch';
  fs.mkdirSync(DIR + '/captured', { recursive: true, mode: 0o700 });
  fs.mkdirSync(DIR + '/responses', { recursive: true, mode: 0o700 });
  const st = { active: true, at: new Date().toISOString(), posts: 0, bodyTypes: {}, seen: 0, saved: 0, attempts: 0, done: 0,
    errors: 0, lastError: null, maxSaved: 8, endsAt: new Date(Date.now() + 5 * 3600e3).toISOString() };
  const seen = new Set();
  const note = e => { st.errors++; st.lastError = String(e && e.message || e).slice(0, 160); };
  const append = o => { try { fs.appendFileSync(DIR + '/attempts.jsonl', JSON.stringify(o) + '\n', { mode: 0o600 }); } catch (e) { note(e); } };
  const userText = p => (p.messages || []).filter(m => m && m.role === 'user').map(m => typeof m.content === 'string' ? m.content
    : Array.isArray(m.content) ? m.content.map(c => (c && typeof c.text === 'string') ? c.text : '').join('') : '').join('');
  const countChunks = u => { try { const a = JSON.parse(u.slice(u.indexOf('['), u.lastIndexOf(']') + 1)); return Array.isArray(a) ? a.length : null; } catch { return null; } };
  function parseResp(text) {
    let content = '', reasoning = '', finish = null, usage = null;
    if (/^data:/m.test(text.slice(0, 400))) {
      for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try {
          const j = JSON.parse(d), c = j.choices && j.choices[0];
          if (c) {
            const dl = c.delta || c.message || {};
            if (typeof dl.content === 'string') content += dl.content;
            if (typeof dl.reasoning_content === 'string') reasoning += dl.reasoning_content;
            else if (typeof dl.reasoning === 'string') reasoning += dl.reasoning;
            if (c.finish_reason) finish = c.finish_reason;
          }
          if (j.usage) usage = j.usage;
        } catch { /* keep-alive or partial line */ }
      }
    } else {
      try {
        const j = JSON.parse(text), c = j.choices && j.choices[0], m = (c && c.message) || {};
        content = typeof m.content === 'string' ? m.content : '';
        reasoning = String(m.reasoning_content || m.reasoning || '');
        finish = (c && c.finish_reason) || null; usage = j.usage || null;
      } catch { /* error body */ }
    }
    let valid = false, plan = null;
    try {
      const j = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
      valid = true;
      plan = Array.isArray(j) ? j.length : (j && Array.isArray(j.video_plan) ? j.video_plan.length : null);
    } catch { /* invalid */ }
    return { contentChars: content.length, reasoningChars: reasoning.length, finish, usage, valid, plan, content };
  }
  function cap(input, init) {
    if (!st.active) return null;
    const url = typeof input === 'string' ? input : (input && typeof input.url === 'string') ? input.url : String(input || '');
    if (!/chat\/completions/.test(url)) return null;
    st.posts++;
    const body = init && init.body;
    const bt = typeof body === 'string' ? 'string' : body ? ((body.constructor && body.constructor.name) || typeof body) : 'none';
    st.bodyTypes[bt] = (st.bodyTypes[bt] || 0) + 1;
    if (typeof body !== 'string' || body.length < 2000 || !body.includes(MARK)) return null;
    st.seen++;
    let p;
    try { p = JSON.parse(body); } catch { return null; }
    let host = '', path = '';
    try { const u = new URL(url); host = u.host; path = u.pathname; } catch { /* odd url */ }
    const u = userText(p), chunks = countChunks(u), sig = u.length + ':' + u.slice(-240);
    const rec = { n: ++st.attempts, at: new Date().toISOString(), host, path, model: p.model, max_tokens: p.max_tokens ?? null,
      max_completion_tokens: p.max_completion_tokens ?? null, stream: !!p.stream,
      effort: p.reasoning_effort ?? (p.reasoning && p.reasoning.effort) ?? null,
      rf: (p.response_format && p.response_format.type) || null, bodyChars: body.length, chunks, call: null, t0: Date.now() };
    if (!seen.has(sig)) {
      seen.add(sig);
      if (st.saved < st.maxSaved) {
        rec.call = 'call-' + String(++st.saved).padStart(2, '0') + '.json';
        fs.writeFile(DIR + '/captured/' + rec.call, JSON.stringify({ capturedAt: rec.at, host, path, model: p.model, chunks, payload: p }),
          { mode: 0o600 }, e => { if (e) note(e); });
      }
    } else rec.call = 'repeat';
    return rec;
  }
  const wrapped = function vfVpCapture(input, init) {
    let rec = null;
    try { rec = cap(input, init); } catch (e) { note(e); }
    const out = prev.apply(this, arguments);
    if (rec && out && typeof out.then === 'function') {
      out.then(res => {
        try {
          rec.status = res.status;
          res.clone().text().then(t => {
            try {
              const { content, ...rest } = parseResp(t);
              Object.assign(rec, rest, { ms: Date.now() - rec.t0 });
              if (res.status === 200 && (!rest.valid || (rec.chunks && rest.plan !== rec.chunks))) {
                rec.resp = 'resp-' + rec.n + '.txt';
                fs.writeFile(DIR + '/responses/' + rec.resp, content.slice(0, 300000), { mode: 0o600 }, e => { if (e) note(e); });
              } else if (res.status !== 200) rec.errBody = t.slice(0, 300);
              st.done++;
              append(rec);
            } catch (e) { note(e); }
          }, e => { rec.readError = String(e && e.message || e).slice(0, 160); rec.ms = Date.now() - rec.t0; append(rec); });
        } catch (e) { note(e); }
      }, e => { rec.fetchError = String(e && e.message || e).slice(0, 160); rec.ms = Date.now() - rec.t0; append(rec); });
    }
    return out;
  };
  for (const k of Object.keys(prev)) { try { wrapped[k] = prev[k]; } catch { /* read-only prop */ } }
  if (prev.__vfFreepiAdHeader) wrapped.__vfFreepiAdHeader = prev.__vfFreepiAdHeader;
  wrapped.__vfVpCapturePrev = prev;
  st.restore = () => { st.active = false; if (G.fetch === wrapped) G.fetch = prev; return G.fetch === prev ? 'restored' : 'deactivated (fetch re-wrapped since)'; };
  const tm = setTimeout(() => st.restore(), 5 * 3600e3);
  if (tm && tm.unref) tm.unref();
  G.fetch = wrapped;
  G.__vfVpCapture = st;
  return 'set: capture installed ' + st.at + ' until ' + st.endsAt;
})()

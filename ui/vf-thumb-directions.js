// vf-custom: "Thumbnail-Vorgaben" field in the Create / Edit video form, without touching the app's React code.
// Owner 2026-12-04: an extra input, filled in when the video is queued, that tells thumbnail 1 what to do (for
// example the exact text). The value travels as `thumbnailDirections` in the queue payload; the server part is
// node/thumbnail-directions.cjs (package 1 is rewritten to follow it, reference and picture idea stay).
// 1) The field is added by DOM right above the form's last-step footer ("Add to queue" / "Save changes").
// 2) A thin fetch wrapper puts the value into the app's own submit / edit / draft requests.
// If an update renames the footer class the field is simply missing; stored directions of a queued video are
// then still kept on edit (the wrapper reads them back and re-attaches them).
(() => {
  if (window.__vfThumbDir) return;
  const KEY = 'thumbnailDirections';
  const MAX = 2000;
  const STORE = 'vfThumbDir:';
  const nativeFetch = window.fetch.bind(window);
  const state = { scope: null, value: '', touched: false, loaded: true, loading: null };
  window.__vfThumbDir = { version: 1, state };

  function scopeOf(pathname = location.pathname) {
    let m = pathname.match(/^\/queue\/([^/]+)\/edit\/?$/);
    if (m) return `edit:${decodeURIComponent(m[1])}`;
    m = pathname.match(/^\/drafts\/([^/]+)\/?$/);
    if (m) return `draft:${decodeURIComponent(m[1])}`;
    return 'new';
  }
  function clean(value) {
    return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim().slice(0, MAX) : '';
  }
  function remember() {
    try {
      if (state.value.trim()) sessionStorage.setItem(STORE + state.scope, JSON.stringify({ value: state.value, touched: state.touched }));
      else sessionStorage.removeItem(STORE + state.scope);
    } catch { /* private mode: memory only */ }
  }
  function recall(scope) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORE + scope) || 'null');
      return saved && typeof saved.value === 'string' ? saved : null;
    } catch { return null; }
  }
  async function storedOf(scope) {
    const [kind, id] = [scope.slice(0, scope.indexOf(':')), scope.slice(scope.indexOf(':') + 1)];
    const url = kind === 'edit' ? `/api/queue/${encodeURIComponent(id)}` : `/api/drafts/${encodeURIComponent(id)}`;
    try {
      const res = await nativeFetch(url, { credentials: 'include' });
      if (!res.ok) return '';
      const body = await res.json();
      const payload = body?.payload || body?.draft?.payload || body?.job?.payload || null;
      return clean(payload?.[KEY]);
    } catch { return ''; }
  }
  function enter(scope) {
    if (state.scope === scope) return;
    state.scope = scope;
    const saved = recall(scope);
    state.value = saved ? saved.value : '';
    state.touched = saved ? saved.touched === true : false;
    state.loaded = true;
    state.loading = null;
    if (scope !== 'new' && !state.touched) {
      state.loaded = false;
      state.loading = storedOf(scope).then(value => {
        if (state.scope !== scope) return;
        if (!state.touched) state.value = value;
        state.loaded = true;
        paint();
      });
    }
  }
  function paint() {
    for (const area of document.querySelectorAll('textarea[data-vf-thumbdir-input]')) {
      if (area.value !== state.value && document.activeElement !== area) area.value = state.value;
    }
  }
  function build() {
    const box = document.createElement('div');
    box.dataset.vfThumbdir = '1';
    box.style.cssText = 'margin:14px 0 10px;display:flex;flex-direction:column;gap:6px';
    const label = document.createElement('label');
    label.className = 'vc-fieldlabel';
    label.htmlFor = 'vf-thumbdir-input';
    label.textContent = 'Thumbnail-Vorgaben (optional)';
    const area = document.createElement('textarea');
    area.id = 'vf-thumbdir-input';
    area.className = 'vc-input';
    area.dataset.vfThumbdirInput = '1';
    area.rows = 2;
    area.maxLength = MAX;
    area.placeholder = 'z. B.: Text „NIE WIEDER“ in Weiß, ohne Kasten, oben links';
    area.style.cssText = 'width:100%;min-height:56px;resize:vertical;font:inherit;line-height:1.4;padding:8px 10px;box-sizing:border-box';
    area.value = state.value;
    area.addEventListener('input', () => { state.value = area.value.slice(0, MAX); state.touched = true; remember(); });
    const hint = document.createElement('p');
    hint.className = 'vc-faint';
    hint.style.margin = '0';
    hint.textContent = 'Gilt für Thumbnail 1 (wird das Haupt-Thumbnail). Referenz und Bildidee bleiben, die anderen Varianten entstehen wie bisher.';
    box.append(label, area, hint);
    return box;
  }
  function ensure() {
    enter(scopeOf());
    for (const footer of document.querySelectorAll('.vc-review-footer')) {
      const parent = footer.parentNode;
      if (!parent || parent.querySelector(':scope > [data-vf-thumbdir]')) continue;
      parent.insertBefore(build(), footer);
    }
    paint();
  }
  let queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; try { ensure(); } catch { /* the form works without the field */ } });
  }
  function mounted() { return !!document.querySelector('textarea[data-vf-thumbdir-input]'); }
  function put(target, value) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
    if (value) target[KEY] = value; else delete target[KEY];
    return true;
  }
  function forget(scope) {
    try { sessionStorage.removeItem(STORE + scope); } catch { /* memory only */ }
    if (state.scope === scope) { state.value = ''; state.touched = false; paint(); }
  }

  // Returns { body, after } for requests of the app that carry a video payload, else null.
  async function rewrite(path, method, text) {
    const submit = method === 'POST' && /^\/api\/workflows\/[^/]+\/submit\/?$/.test(path);
    const edit = method === 'PATCH' ? path.match(/^\/api\/queue\/([^/]+)\/?$/) : null;
    const draft = (method === 'POST' && /^\/api\/drafts\/?$/.test(path)) || (method === 'PUT' && /^\/api\/drafts\/[^/]+\/?$/.test(path));
    if (!submit && !edit && !draft) return null;
    let body;
    try { body = JSON.parse(text); } catch { return null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    if (edit) {
      const scope = `edit:${decodeURIComponent(edit[1])}`;
      let value;
      if (mounted() && state.scope === scope) {
        if (!state.loaded && state.loading) await state.loading;
        value = clean(state.value);
      } else {
        value = clean(body[KEY]) || await storedOf(scope);
      }
      put(body, value);
      return { body: JSON.stringify(body), after: ok => { if (ok) forget(scope); } };
    }
    if (!mounted()) return null;
    const value = clean(state.value);
    if (submit) {
      put(body, value);
      const scope = state.scope;
      return { body: JSON.stringify(body), after: ok => { if (ok) forget(scope); } };
    }
    const inner = body.payload && typeof body.payload === 'object' ? body.payload
      : body.draft && typeof body.draft === 'object' && body.draft.payload && typeof body.draft.payload === 'object' ? body.draft.payload
        : typeof body.videoTitle === 'string' ? body : null;
    if (!put(inner, value)) return null;
    return { body: JSON.stringify(body), after: null };
  }

  window.fetch = async function vfThumbDirFetch(input, init) {
    let change = null;
    try {
      if (init && typeof init.body === 'string' && typeof input === 'string') {
        const method = String(init.method || 'GET').toUpperCase();
        if (method !== 'GET') change = await rewrite(new URL(input, location.origin).pathname, method, init.body);
      }
    } catch { change = null; }
    const response = await nativeFetch(input, change ? { ...init, body: change.body } : init);
    try { if (change && change.after) change.after(response.ok); } catch { /* ignore */ }
    return response;
  };

  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', schedule);
  schedule();
})();

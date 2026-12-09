(() => {
  // 2026-12-02: one real end-to-end call through the live attempt function YXs, shaped like the thumbnail check
  // (kind thumbnailValidator, OpenRouter Gemini spec as the stock chain builds it) so the v12 swap takes it to Surplus.
  // Async: the result lands in globalThis.__vfSwapProbe (read it with a plain evaluate). Module scope (rp/hot-run.sh).
  if (typeof YXs !== "function") return "unchanged:YXs missing";
  const fs = process.getBuiltinModule("fs");
  const img = "/data/projects/anbau-in-ungarn-wann-sie-ohne-genehmigung-bauen-drfen-und-wann-nicht-363213/bin/ref-thumbnail.jpg";
  const b64 = fs.readFileSync(img).toString("base64");
  const messages = [
    { role: "system", content: "You check YouTube thumbnails. Answer with JSON only." },
    { role: "user", content: [
      { type: "text", text: "Describe the main subject of this thumbnail in at most 8 words. Return JSON {\"subject\": string, \"hasText\": boolean}." },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64," + b64 } } ] } ];
  const spec = { provider: "openrouter", id: "openrouter", model: "google/gemini-3-flash-preview", effort: "low" };
  const p = globalThis.__vfSwapProbe = { started: new Date().toISOString(), done: false, bytes: b64.length };
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300000).unref?.();
  Promise.resolve().then(() => YXs({ spec, messages, opts: { signal: ac.signal }, jobId: null, kind: "thumbnailValidator", timeoutMs: 240000, schemaRetries: 0, fallbackTo: null }))
    .then(r => { p.done = true; p.ok = true; p.result = (typeof r === "string" ? r : JSON.stringify(r)).slice(0, 400); p.at = new Date().toISOString(); },
      e => { p.done = true; p.ok = false; p.error = String(e && (e.code || e.message) || e).slice(0, 300); p.at = new Date().toISOString(); });
  return "started probe (" + b64.length + " base64 bytes)";
})()

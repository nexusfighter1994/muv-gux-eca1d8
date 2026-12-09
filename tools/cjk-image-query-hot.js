(() => {
  // 2026-12-02, owner: "Vl liegts bei dem video aber auch an koranisvh? ... fixe es richtig". The image query agent (zWn, role
  // imageQueryAgent) has the fixed rule "Write the queries in the language of the video" (system prompt HWn) and gets
  // "Language of Video: <language>". Korean/Japanese/Chinese terms fail on Bing ("bing images: parsing error"), only brave.images
  // answers (~10 min per search) and the search queue overflowed -> AI stills. v1 (09:00Z) only switched adaptive off, which removed
  // the "English is fine for generic B-roll" allowance and made the terms MORE Korean (seen 09:20-09:36Z on 34a2089c).
  // v2: for CJK scripts the agent is told the video language is English (adaptive off), so it writes English terms; proper names
  // stay "exactly as they are known" per the stock prompt. Other languages and the YouTube query agent are unchanged.
  // Off: globalThis.__vfCjkImageQueryEnglish = false. Module scope (rp/hot-run.sh).
  if (typeof zWn !== "function") return "unchanged:zWn missing";
  if (zWn.__vfCjkEnglish === 2) return "unchanged:v2 already";
  const orig = typeof zWn.original === "function" ? zWn.original : zWn;
  const CJK = /^(korean|japanese|chinese|ko|ja|zh|zh-cn|zh-tw|zh-hans|zh-hant)$/i;
  const st = (globalThis.__vfCjkImageQueryStats = { forced: 0, passed: 0, version: 2, since: new Date().toISOString() });
  const wrapped = function (args) {
    const a = args && typeof args === "object" ? args : {};
    if (globalThis.__vfCjkImageQueryEnglish !== false && CJK.test(String(a.language || "").trim())) {
      st.forced++;
      return orig.call(this, { ...a, language: "English", adaptive: false });
    }
    st.passed++;
    return orig.call(this, a);
  };
  wrapped.__vfCjkEnglish = 2;
  wrapped.original = orig;
  zWn = wrapped;
  return "set:v2 CJK image queries are written in English (language English, adaptive off)";
})()

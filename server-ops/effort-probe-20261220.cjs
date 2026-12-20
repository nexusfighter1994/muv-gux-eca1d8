// 2026-12-20 (owner: "Geht auch mehr wie medium bei allen unseren free routen? Wuerde das maximum gern nehmen!"):
// one tiny call per free leg with reasoning_effort max / xhigh / high; prints status, seconds, reasoning tokens (no keys printed).
// Run inside the container: node effort-probe-20261220.cjs
const fs = require('fs');
const M = require('/app/server/dist/vf-custom/surplus-model-keys.cjs');
const FREE = ['munito', 'tenstorrent', 'sandbase', 'tokenrouter', 'megaseek', 'numesflash', 'zro', 'beatapi', 'apinex', 'freepi', 'tokenharbor'];
const legs = Object.fromEntries(M.EXTRA_KEYS.map(k => [k.id, k]));
async function one(id, eff) {
  const k = legs[id]; if (!k) return 'no leg';
  let key; try { key = fs.readFileSync(k.file, 'utf8').trim(); } catch { return 'no key'; }
  const ep = k.endpoint || {}; if (!ep.url) return 'no endpoint';
  const body = { model: ep.model || k.model, messages: [{ role: 'user', content: 'Wie viel ist 17*23? Nur die Zahl.' }], max_tokens: 4000, reasoning_effort: eff };
  const t = Date.now();
  try {
    const r = await fetch(ep.url, { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch {}
    const u = j?.usage || {}; const rt = u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? '?';
    return `${r.status} ${((Date.now() - t) / 1000).toFixed(1)}s rt=${rt} ans=${String(j?.choices?.[0]?.message?.content ?? '').trim().slice(0, 12)}${r.status !== 200 ? ' ' + txt.replace(/\s+/g, ' ').slice(0, 140) : ''}`;
  } catch (e) { return 'ERR ' + String(e.message || e).slice(0, 80); }
}
(async () => {
  for (const id of FREE) {
    const out = [];
    for (const eff of ['max', 'xhigh', 'high']) out.push(eff + ': ' + await one(id, eff));
    console.log(id.padEnd(12), ' | ', out.join(' | '));
  }
  console.log('DONE');
})();

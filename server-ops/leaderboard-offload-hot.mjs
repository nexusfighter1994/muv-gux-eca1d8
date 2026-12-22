// leaderboard-offload-hot.mjs (2026-12-20): installs leaderboard-offload-v1 on the live API WITHOUT breakpoints:
// plain CDP Runtime calls only (evaluate, getProperties on a function's [[Scopes]], callFunctionOn). No Debugger domain.
// Module-scope values used: L (database), tsi (leaderboard statistics), esi (SQL filter), aOc (joinedAt), mD (state
// reader), yvt (stock cache, for the check only).
// usage (inside the container): node leaderboard-offload-hot.mjs <port> probe|install|runnow|validate|stats [lastRunIso]
import fs from 'node:fs';
const port = Number(process.argv[2] || 9229), mode = process.argv[3] || 'probe', lastIso = process.argv[4] || '';
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 120000);
const G = 'vf-lb-offload';
const t0 = Date.now();
const call = async (objectId, fn, args = []) => {
  const r = await send('Runtime.callFunctionOn', { objectId, functionDeclaration: fn, arguments: args, returnByValue: true, objectGroup: G });
  return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 600) : r.result.value;
};
const evalv = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }); return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 400) : r.result.value; };
try {
  if (mode === 'stats') {
    console.log(await evalv(`(()=>{const s=globalThis.__vfLeaderboardOffload;if(!s)return"not installed";const {result,tick,stop,runNow,uninstall,...o}=s;return JSON.stringify({...o,resultAt:result&&new Date(result.at).toISOString()})})()`));
  } else if (mode === 'runnow') {
    console.log(await evalv(`globalThis.__vfLeaderboardOffload?globalThis.__vfLeaderboardOffload.runNow():"not installed"`));
  } else {
    const fn = await send('Runtime.evaluate', { expression: 'globalThis.__vfSchedulerLane', objectGroup: G, returnByValue: false });
    if (!fn.result || fn.result.type !== 'function') throw new Error('__vfSchedulerLane is not a function');
    const props = await send('Runtime.getProperties', { objectId: fn.result.objectId, ownProperties: false, generatePreview: false, objectGroup: G });
    const scopes = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
    if (!scopes) throw new Error('no [[Scopes]]');
    const sl = await send('Runtime.getProperties', { objectId: scopes.value.objectId, ownProperties: true, generatePreview: false, objectGroup: G });
    const want = ['L', 'tsi', 'esi', 'aOc', 'mD', 'yvt'];
    let found = null, where = null;
    for (const s of sl.result || []) {
      if (!s.value || !s.value.objectId || /^Global/.test(s.value.description || '')) continue;
      const t1 = Date.now();
      const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, generatePreview: false, objectGroup: G });
      const vars = new Map((sv.result || []).map(v => [v.name, v.value]));
      console.log(`scope ${s.value.description}: ${vars.size} vars in ${Date.now() - t1} ms`);
      if (want.every(n => vars.has(n))) { found = vars; where = s.value.description; break; }
    }
    if (!found) throw new Error('module scope with ' + want.join(',') + ' not found');
    const v = Object.fromEntries(want.map(n => [n, found.get(n)]));
    if (v.L.type !== 'object' || v.tsi.type !== 'function' || v.esi.type !== 'string' || v.aOc.type !== 'function' || v.mD.type !== 'function')
      throw new Error('unexpected types ' + JSON.stringify(Object.fromEntries(want.map(n => [n, v[n] && v[n].type]))));
    if (mode === 'probe') {
      const src = await call(v.tsi.objectId, 'function(){return String(this)}');
      fs.writeFileSync('/tmp/lbo/tsi-src.txt', src);
      fs.writeFileSync('/tmp/lbo/esi.txt', v.esi.value);
      console.log('probe:', where, 'tsi source', src.length, 'chars -> /tmp/lbo/tsi-src.txt; db', await call(v.L.objectId, 'function(){return this.name+" prepare own="+Object.prototype.hasOwnProperty.call(this,"prepare")+" wrapped="+Boolean(this.prepare.__vfLeaderboardOffload)}'));
    } else if (mode === 'install') {
      const lastRunAt = lastIso ? Date.parse(lastIso) : null;
      if (lastIso && !Number.isFinite(lastRunAt)) throw new Error('bad lastRunIso');
      const src = `function(tsi, esi, aOc, lastRunAt){
        const G=globalThis; if(G.__vfLeaderboardOffload) return "already installed";
        const require=process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
        const M=require("/app/server/dist/vf-custom/leaderboard-offload.cjs");
        const statements=M.extractStatements(String(tsi), esi);
        const state=M.createState({lastRunAt: lastRunAt||null});
        const un=M.wrapPrepare(this, statements, state);
        M.startScheduler(state,{spawn:require("node:child_process").spawn,execPath:process.execPath,os:require("node:os")},
          {getParam:()=>aOc(),getFloorMs:()=>G.__vfLeaderboardDaily&&G.__vfLeaderboardDaily.floorMs,statements,
           child:{dbPath:this.name,sqlitePath:require.resolve("better-sqlite3"),childPath:"/app/server/dist/vf-custom/leaderboard-offload-child.cjs",timeoutMs:state.childTimeoutMs,nice:15}});
        state.uninstall=()=>{state.stop();return un()};
        state.boot="hot "+new Date().toISOString();
        G.__vfLeaderboardOffload=state;
        return JSON.stringify({installed:M.VERSION,keys:statements.map(s=>s.key),db:this.name,lastRunAt:state.lastRunAt&&new Date(state.lastRunAt).toISOString()});
      }`;
      console.log('install:', await call(v.L.objectId, src, [{ objectId: v.tsi.objectId }, { value: v.esi.value }, { objectId: v.aOc.objectId }, { value: lastRunAt }]));
    } else if (mode === 'validate') {
      // Runs the stock tsi with the child's rows (strict: an unserved statement throws instead of scanning) and
      // compares with the stock cache (yvt). Restores lastRunAt so the check does not move the schedule.
      const src = `function(aOc, mD, yvt){
        const s=globalThis.__vfLeaderboardOffload; if(!s||!s.result) return "no result yet";
        const keep=s.lastRunAt, served0=s.served; s.strict=true; let o=null, err=null; const t0=Date.now();
        try{ o=this({timeZone:mD("time_zone")||"UTC",competition:null,joined:true,since:aOc()}); }catch(e){ err=String(e&&e.message||e).slice(0,300); }
        finally{ s.strict=false; s.lastRunAt=keep; }
        const ms=Date.now()-t0, served=s.served-served0; s.served=served0;
        if(err) return JSON.stringify({err,ms});
        const ref=(yvt&&yvt.value&&yvt.value.stats)||{}; const same=[], diff={};
        for(const k of Object.keys(o)){ if(["podium_weeks","champion_weeks","joined"].includes(k)||!(k in ref)) continue;
          if(o[k]===ref[k]) same.push(k); else diff[k]=[ref[k],o[k]]; }
        return JSON.stringify({ms,served,refComputedAt:yvt&&yvt.value&&yvt.value.computed_at,resultAt:new Date(s.result.at).toISOString(),same:same.length,diff});
      }`;
      console.log('validate:', await call(v.tsi.objectId, src, [{ objectId: v.aOc.objectId }, { objectId: v.mD.objectId }, v.yvt.objectId ? { objectId: v.yvt.objectId } : { value: null }]));
    }
  }
} catch (e) { console.log('ERROR', e.message); }
finally {
  try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {}
  clearTimeout(timer); console.log('total ' + (Date.now() - t0) + ' ms'); ws.close(); setTimeout(() => process.exit(0), 200);
}

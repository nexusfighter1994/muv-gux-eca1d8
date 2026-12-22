// black-cap-hot.mjs (2026-12-21): puts the new claim limits of node/home-black-lead.cjs (attach + knob) on the live API without
// a restart. A second attach() goes on top of the running one with ITS OWN isAborted/ready (read from the closure of
// queue.drain over CDP Runtime calls, no breakpoints), so the pauses after 'busy' stay respected. The old inner limits
// (2/5) are then never the tighter ones. usage in the container: node black-cap-hot.mjs <port> install|uninstall|stats
const port=Number(process.argv[2]||9229),mode=process.argv[3]||'stats';
const list=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json(),ws=new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((a,b)=>{ws.onopen=a;ws.onerror=()=>b(new Error('ws'));});
let seq=0;const wait=new Map(),G='vf-black-cap';
ws.onmessage=e=>{const m=JSON.parse(e.data),w=wait.get(m.id);if(w){wait.delete(m.id);m.error?w[1](new Error(JSON.stringify(m.error))):w[0](m.result);}};
const send=(method,params)=>new Promise((a,b)=>{const id=++seq;wait.set(id,[a,b]);ws.send(JSON.stringify({id,method,params}));});
setTimeout(()=>{console.log('timeout');process.exit(2);},60000).unref();
const props=async(objectId,own=true)=>send('Runtime.getProperties',{objectId,ownProperties:own,generatePreview:false,objectGroup:G});
const STATS=`(()=>{const q=globalThis.__vfHomeQueue,k=new Set(['black-lead','black-legacy','slow-fit']),now=Date.now();const w=q.blackAdmission.getState().waiters.filter(x=>k.has(x.homeKind)).map(x=>Math.round((now-x.queuedAtMs)/1000)).sort((a,b)=>a-b);return JSON.stringify({hot:!!globalThis.__vfBlackCap,caps:globalThis.__vfBlackCap?.caps(),running:[...q.blackAdmission.scopes.values()].filter(s=>k.has(s.kind)).length,waiting:w.length,oldest:w.at(-1)||0,home:q.stats().blackLead.home,recovered:q.stats().blackLead.recovered,busy:q.stats().blackLead.reasons['home:busy']})})()`;
try{
  if(mode==='install'){
    const f=(await send('Runtime.evaluate',{expression:'globalThis.__vfHomeQueue.drain',objectGroup:G})).result;
    // other wrappers (home-image-share.cjs) may sit on top: follow their `original` down to the attach() closure
    let vars=null;const queue=[f],seen=new Set(),names=[];
    for(let n=0;n<40&&queue.length&&!vars;n++){
      const fn=queue.shift(),sc=((await props(fn.objectId,false)).internalProperties||[]).find(p=>p.name==='[[Scopes]]');if(!sc)continue;const all=new Map();
      for(const s of (await props(sc.value.objectId)).result||[]){if(!s.value?.objectId||/^Global/.test(s.value.description||''))continue;
        const list=(await props(s.value.objectId)).result||[];if(list.length>120)continue; // module scope of the bundle
        const v=new Map(list.map(x=>[x.name,x.value]));names.push(s.value.description+':'+[...v.keys()].slice(0,14).join(','));
        for(const [k,x] of v)if(!all.has(k))all.set(k,x);
        if(['isAborted','ready','blackCount'].every(n=>all.has(n))){vars=all;break;} // block and closure scope together
        for(const [k,x] of v)if(x?.type==='function'&&/drain|original|previous|native|base|inner/i.test(k)){const id=k+(x.description||'').slice(0,80);if(!seen.has(id)){seen.add(id);queue.push(x);}}}
    }
    if(!vars)console.log(names.slice(0,20).join('\n'));
    if(!vars)throw new Error('live attach() closure not found (other wrapper on top?)');
    const r=await send('Runtime.callFunctionOn',{objectId:f.objectId,objectGroup:G,returnByValue:true,arguments:['isAborted','ready'].map(n=>({objectId:vars.get(n).objectId})),
      functionDeclaration:`function(isAborted,ready){if(globalThis.__vfBlackCap)return 'already';const q=globalThis.__vfHomeQueue;if(q.drain!==this)return 'drain changed';
        const r=process.getBuiltinModule('node:module').createRequire('/app/server/dist/index.mjs'),p='/app/server/dist/vf-custom/home-black-lead.cjs',old=r.cache[p];delete r.cache[p];let m;try{m=r(p)}finally{if(old)r.cache[p]=old}
        const caps=m.createCapReader();const detach=m.attach(q,q.blackAdmission,isAborted,ready,caps);globalThis.__vfBlackCap={caps,detach,version:'black-cap-v1'};return 'on'}`});
    console.log(r.exceptionDetails?'EXC '+JSON.stringify(r.exceptionDetails).slice(0,400):r.result.value);
  }else if(mode==='uninstall')console.log((await send('Runtime.evaluate',{expression:"(()=>{const b=globalThis.__vfBlackCap;if(!b)return 'not installed';b.detach();delete globalThis.__vfBlackCap;return 'off'})()",returnByValue:true})).result.value);
  console.log((await send('Runtime.evaluate',{expression:STATS,returnByValue:true})).result.value);
}catch(e){console.log('ERROR',e.message);process.exitCode=1;}
finally{try{await send('Runtime.releaseObjectGroup',{objectGroup:G});}catch{}ws.close();}

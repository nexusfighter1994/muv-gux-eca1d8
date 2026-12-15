(() => { // same as the tail hook of proxy-hold-install.py; back: globalThis.__vfProxyHold.uninstall()
 if (globalThis.__vfProxyHold) return "HOLD already installed"; const p = "/app/server/dist/vf-custom/proxy-hold.cjs", req = process.getBuiltinModule("module").createRequire("/app/server/dist/index.mjs"); delete req.cache[p];
 globalThis.__vfProxyHold = req(p).install({ getDispatch: () => Yhc, setDispatch: f => { Yhc = f; }, purge: l => zhc(Ohe(l)), kick: l => sI(l), log: m => console.warn("[proxy-hold] " + m) });
 return "HOLD installed " + globalThis.__vfProxyHold.version + " on " + !!Yhc.__vfProxyHold; })()

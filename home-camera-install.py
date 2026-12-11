"""Exact native camera wrapper; never patch the camera algorithm or RAM gate."""
# 2026.12.08.13 names (2026.11.27.14: $e, _5e, OZ, prt, Fa, Iio, z1t, Me). prt->Uct and Iio->Eyo are identical after renaming.
MARKER='/* vf-custom:home-camera-v1 */'
def install_expression(module='__vfCamera'):
    return (module+'.installHomeCamera({scheduler:Oe,getState:()=>globalThis.__vfSchedulerLane("ffmpeg"),'
      'getSlotMeasurer:()=>sgt,setSlotMeasurer:v=>{sgt=v},getContext:()=>Mhe.getStore(),'
      'getRender:()=>Uct,setRender:v=>{Uct=v},'
      'hash:s=>process.getBuiltinModule("crypto").createHash("sha256").update(s).digest("hex"),'
      'enabled:()=>!Ea()&&__vfCustom.modEnabled("homeQueue")&&__vfCustom.modEnabled("homeFfmpeg"),'
      'makeRequest:r=>Eyo({sourceUrl:"source"+process.getBuiltinModule("path").extname(r.imagePath).toLowerCase(),durationSeconds:r.durationSeconds,motion:r.motion}),'
      'runCli:async(r,signal)=>{const payload={imagePath:r.imagePath,targetPath:r.targetPath,render:r.render};'
      'const result=await tNt(process.execPath,["/app/server/dist/vf-custom/home-camera-cli.mjs",Buffer.from(JSON.stringify(payload)).toString("base64")],{signal,timeoutMs:660000});return JSON.parse(result.stdout)},'
      'runRecovery:(scope,fn,signal)=>globalThis.__vfHomeQueue.runRecovery(scope,fn,signal),'
      'validScope:scope=>globalThis.__vfHomeQueue.validScope(scope),'
      'runNativeContext:(scope,fn)=>{const c=Mhe.getStore(),old=c?.leases?.get("ffmpeg");'
      'if(!c||old?.boosted?.nonce!==scope.nonce)throw Error("Native camera scope mismatch");'
      'const leases=new Map(c.leases);leases.set("ffmpeg",{...old,boosted:false});return Mhe.run({...c,leases},fn)},'
      'record:(scope,r)=>Ne.info({jobId:scope.jobId,output:r.targetPath,backend:"NVENC High"},"(GPU) Image camera rendered on Home PC [NVENC High]")})')
def patch_node(text):
    if MARKER in text:return text
    for anchor in ['async function Uct(', 'function Eyo(', 'Mhe.getStore()', 'sgt=', 'function Ea()', 'function tNt(']:
        if anchor not in text:raise RuntimeError('Camera native fingerprint changed: '+anchor)
    return text+'\n'+MARKER+'\nimport * as __vfCamera from "./vf-custom/home-camera.mjs";\n'+(
      ';(()=>{let timer;const connect=()=>{if(!globalThis.__vfHomeQueue)return;try{'
      +install_expression()+';clearInterval(timer)}catch(e){clearInterval(timer);__vfCustom.report("homeCamera",false,e.name)}};'
      'timer=setInterval(connect,500);timer.unref();connect()})();\n')

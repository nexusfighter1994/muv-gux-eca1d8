"""Single Home-GPU route for every Frameshift render (node/home-graphics/motion-offload/frameshift-route.cjs).

Build-time patch of the bundled @vidforge/frameshift library: its exported `render`,
`runRender` and `materializeProject` bindings get a thin trampoline that calls
globalThis.__vfFrameshiftRoute when installed (else the original, unchanged). ESM
importers see the live binding, so even provider objects created long before a
render runs reach the route. The main-bundle tail hook installs the route with
the native licensing/lease accessors (exact anchors pinned with the Motion hook).
"""
from pathlib import Path
import re

MARKER = '/* vf-custom:frameshift-route-v1 */'
LIBRARY = {
    'render.js': ('render', 'export async function render({'),
    'hyperframes-cli.js': ('runRender', 'export async function runRender(params) {'),
    'project.js': ('materializeProject', 'export async function materializeProject(workDir, compositionHtml) {'),
}
NATIVE_ANCHORS = (
    # 2026.12.08.13 names (2026.11.27.14: tI/fQr, U4/h5i, Rn/MCr, OZ/hqr, Ks, b3i/wg).
    'function jE(){return uKr.getStore()?.jobId||null}',
    'function mH(e){return e==="fflow"?"ffmpeg":Shc.has(e)?"render":e}',
    'Fn=()=>jBr.getStore()', 'Mhe=new tHo', 'Js=new Map', 'isJobAborted:Rmc', 'function Rmc(e){return yb.has(e)}',
)


def trampoline(name):
    return (f'\n{MARKER}\n{{const original={name};{name}=async function {name}(...args){{'
            'const route=globalThis.__vfFrameshiftRoute;'
            f'return route?route.call("{name}",original,this,args):Reflect.apply(original,this,args)}};}}\n')


def patch_library_file(text, filename):
    name, anchor = LIBRARY[filename]
    if MARKER in text:
        if text.count(MARKER) != 1 or text.count(trampoline(name)) != 1:
            raise RuntimeError('Required frameshift route trampoline drifted: ' + filename)
        return text
    if text.count(anchor) != 1 or len(re.findall(r'\b' + name + r'\s*=', text)) != 0:
        raise RuntimeError('Required frameshift library fingerprint missing or ambiguous: ' + filename)
    return text + trampoline(name)


def patch_library(directory):
    directory = Path(directory)
    changed = {}
    for filename in LIBRARY:
        path = directory / filename
        text = path.read_text(encoding='utf-8')
        updated = patch_library_file(text, filename)
        if updated != text:
            path.write_text(updated, encoding='utf-8')
        changed[filename] = updated != text
    return changed


def patch_node(text):
    for anchor in NATIVE_ANCHORS:
        if text.count(anchor) < 1:
            raise RuntimeError('Required frameshift route native anchor missing: ' + anchor[:40])
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('Required frameshift route hook duplicated')
        return patch_motion_admission(text)
    for anchor in NATIVE_ANCHORS:
        if text.count(anchor) < 1:
            raise RuntimeError('Required frameshift route native anchor missing: ' + anchor[:40])
    hook = (
        f'\n{MARKER};try{{__vfCustom.installFrameshiftRoute({{RU:()=>jE(),getStore:()=>Mhe.getStore(),mF:e=>mH(e),'
        'getJobs:()=>Js,Xl:()=>Fn(),isJobAborted:e=>Rmc(e)});'
        '__vfCustom.report("frameshiftRoute",true)}catch(e){__vfCustom.report("frameshiftRoute",false,String(e))}\n'
    )
    return patch_motion_admission(text + hook)


MOTION_MARKER = '/* vf-custom:home-motion-admission-v1 */'
PRIORITY_DEPS = 'priority:{getChoose:()=>xAr,setChoose:v=>{xAr=v},getClaim:()=>Vhc,setClaim:v=>{Vhc=v},canAdmit:(...a)=>gH(...a)},'


def priority_patch(text):
    for anchor in ('function xAr(e,t,r,n){let o=null;for(let i of t.waiters)',
                   'function Vhc(e,t,r,{boosted:n=!1,oneOffPass:o=!1,finishingBoost:i=!1}={})',
                   'Vhc(e,t,d,{boosted:l,oneOffPass:u,finishingBoost:p})'):
        if text.count(anchor) != 1:
            raise RuntimeError('Motion priority anchor changed: ' + anchor)
    old = '__vfCustom.installHomeMotionAdmission(' + motion_dependencies()
    new = old.replace('{scheduler:Oe,', '{scheduler:Oe,' + PRIORITY_DEPS)
    if text.count(old) + text.count(new) != 1:
        raise RuntimeError('Motion priority dependencies changed')
    return text.replace(old, new, 1)


def motion_dependencies():
    # 2026.12.08.13 names (2026.11.27.14: $e, FZ, OZ, Xv, P5i, j4, $Z, _5e, OJ, OU).
    return ('{scheduler:Oe,getState:()=>Ohe("render"),getContext:()=>Mhe.getStore(),'
            'claim:w=>{const c=N_.get("render"),p=c?.probing;Vhc("render",Ohe("render"),w);if(c&&N_.get("render")===c)c.probing=p},'
            'getAdmission:()=>gH,setAdmission:v=>{gH=v},getRelease:()=>Nhe,setRelease:v=>{Nhe=v},'
            'getSlotMeasurer:()=>sgt,setSlotMeasurer:v=>{sgt=v},getEstimate:()=>Wte,setEstimate:v=>{Wte=v},isMock:()=>W8(),'
            'runIndependent:fn=>{const c=Mhe.getStore();if(!c)return fn();const lanes=new Set(c.lanes),leases=new Map(c.leases);'
            'lanes.delete("render");leases.delete("render");return Mhe.run({...c,lanes,leases},fn)}}')


def patch_motion_admission(text):
    import runpy
    text = runpy.run_path(str(Path(__file__).with_name('home-motion-validation-install.py')))['patch_node'](text)
    if MOTION_MARKER in text:
        if text.count(MOTION_MARKER) != 1:
            raise RuntimeError('Duplicate Motion admission hook')
        return priority_patch(text)
    for anchor in ('function Vhc(e,t,r,{boosted:n=!1,oneOffPass:o=!1,finishingBoost:i=!1}={})', 'function gH(e,t,r,n=e,o=dgt(t),i=!1)',
                   'async function Nhe(e,t,r,n=e,o=!1,i=!1,a,s=!1)', 'function Wte({resourceKey:e,opKey:t=null,quality:r=null,jobId:n=null}={})',
                   'function W8()', 'boosted:T?.homeScope||!!T?.boosted', 'resourceKey:k.boosted&&typeof k.boosted==="object"?"ffmpegHome":a'):
        if text.count(anchor) != 1:
            raise RuntimeError('Required Motion admission anchor changed: '+anchor)
    # Load after native scheduler/slot sampler and the existing Frameshift route.
    return priority_patch(text + ('\n'+MOTION_MARKER+';{let timer;const connect=()=>{try{if(!globalThis.__vfFrameshiftRoute||!sgt)return;'
                   '__vfCustom.installHomeMotionAdmission('+motion_dependencies()+');clearInterval(timer);'
                   '__vfCustom.report("homeMotionAdmission",true)}catch(e){clearInterval(timer);'
                   '__vfCustom.report("homeMotionAdmission",false,String(e))}};timer=setInterval(connect,1000);timer.unref();connect()}\n'))

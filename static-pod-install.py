"""Owner 11.12.2026: "Vultr einbindung soll fix sein falls ein restart is soll nix verloren gehen".

The fixed GPU pod (Vultr A16, knob /data/runtime/vf-static-pod.json) is wired in by node/static-pod-hot.js, the same file
that is run hot through rp/hot-run.sh. This tail hook evaluates that file once the pod pool (ur) exists and the HTTP
server listens, so an API restart or a rebuilt image brings the pod, its UI route and its render/siglip rules back.

The file reaches into bundle bindings by name (vce, wt, hW, WGn, Hlo, ur, Du, zGn, ...). Every name is checked here by a
fingerprint; a changed bundle stops the build instead of starting a hook that throws at runtime.
"""
import re

MARKER = '/* vf-custom:static-pod-v1 */'

# name -> fingerprint that must exist exactly as written for this bundle (2026.12.08.13)
FINGERPRINTS = {
    'jBr': r'jBr=new BTi,Fn=\(\)=>jBr\.getStore\(\)',
    'uKr': r'function jE\(\)\{return uKr\.getStore\(\)\?\.jobId\|\|null\}',
    'Mhe': r'Mhe=new tHo;',
    'm6e': r'\{context:m6e,jobs:ER\}=R9i',
    '_Ct': r'_Ct=new A9i',
    'ECt': r'ECt=new v9i',
    'Irt': r'function Irt\(e,t=Du\(\)\)\{return t\?\.gpuFfmpegEnabled',
    'fXa': r'async function fXa\(e,t,r,n="compositions",o=null\)\{let i=dXa\[n\]',
    '_Gn': r'async function _Gn\(e,t\)\{try\{return await wt',
    'SVt': r'function SVt\(e,t=Du\(\)\)\{return!vU\(e,t\)&&e\.image===xrt\(\)',
    'XYa': r'function XYa\(e,t,r,n=null\)\{let o=ge\(\)',
    'vce': r'function vce\(e,t=b7\.fflow\)\{return`https://\$\{e\}-\$\{t\}\.proxy\.runpod\.net`\}',
    'b7': r'b7=Object\.freeze\(\{fflow:8e3,siglip:8001,render:8002\}\)',
    'wt': r'async function wt\(e,t=\{\}\)\{let\{method:r="GET"',
    'hW': r'async function hW\(e,\{allowPrivateNetwork:t=!1,resolveDns:r=!0\}=\{\}\)',
    'WGn': r'function WGn\(e\)\{let t=xVt\(f2e\(\)\.filter\(a=>SVt\(a\)\)\)',
    'Hlo': r'async function Hlo\(e,t,r,\{targetPath:n,timeoutMs:o,onProgress:i\}\)',
    'zGn': r'async function zGn\(e,t,\{hasAlternativeOffer:r=\(\)=>!0\}=\{\}\)',
    'zy': r'async function zy\(e,t,\{finalState:r="terminated"',
    'HGn': r'async function HGn\(e\)\{let\[t,r\]=await Promise\.all\(\[_Gn\(e,b7\.siglip\),_Gn\(e,b7\.render\)\]\)',
    'YYa': r'function YYa\(e\)\{L\.prepare\(`INSERT INTO fflow_render_pods',
    'MYa': r'function MYa\(e,t\)\{_E\("runpodFflowPod"',
    'J2': r'function J2\(e,t\)\{let r=Object\.entries\(t\)',
    'R3': r'function R3\(e,t\)\{let r=Math\.max\(1,Math\.floor\(\(Number\(e\)-4\)/2\)',
    'LM': r'function LM\(e\)\{let t=Number\(e\?\.vramGb\)',
    'Dl': r'function Dl\(\)\{let e=_Vt\(\)',
    'IVt': r'function IVt\(\)\{ur\.heartbeat\|\|',
    'kVt': r'function kVt\(\)\{for\(;ur\.waiters\.length>0;\)',
    'xrt': r'function xrt\(\)\{return fVt\.override\|\|',
    'Du': r'function Du\(\)\{let\{ffmpegImage:e,\.\.\.t\}=Ir\(\)\.runpod',
    'ur': r'Object\.assign\(ur,\{pods:\[\],waiters:\[\]',
}


def check(text):
    missing = [name for name, fp in FINGERPRINTS.items() if len(re.findall(fp, text)) < 1]
    if missing:
        raise RuntimeError('static pod hook: bundle names changed (%s); adapt node/static-pod-hot.js' % ', '.join(missing))


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('static pod hook duplicated')
        return text
    check(text)
    hook = (
        f'\n{MARKER};(()=>{{let n=0;const t=setInterval(()=>{{try{{'
        'const up=process._getActiveHandles().some(h=>{try{const l=typeof h.listeners==="function"?h.listeners("request"):[];return l.length>0&&!!l[0]._router}catch{return false}});'
        'if(typeof ur!=="object"||!ur||!up){if(++n>900){clearInterval(t);__vfCustom.report("staticPod",false,"not ready after 30 min")}return}'
        'clearInterval(t);'
        'const src=require("node:fs").readFileSync(new URL("./vf-custom/static-pod-hot.js",import.meta.url),"utf8");'
        'const r=eval(src);__vfCustom.report("staticPod",true,String(r))'
        '}catch(e){clearInterval(t);__vfCustom.report("staticPod",false,String(e&&e.message||e))}},2000);t.unref&&t.unref()})();\n')
    return text + hook


if __name__ == '__main__':
    import sys
    from pathlib import Path
    target = Path(sys.argv[1] if len(sys.argv) > 1 else '/app/server/dist/index.mjs')
    source = target.read_text(encoding='utf-8')
    patched = patch_node(source)
    if patched != source:
        target.write_text(patched, encoding='utf-8')
        print('static pod hook added')
    else:
        print('static pod hook already present')

import crypto from 'node:crypto';
// 2026-12-09: re-anchored for upstream 2026.12.08.13 (was 2026.11.27.14). Names mapped with claude-watch/up/remap.py +
// boundary.py; the opaque render region gained `opening:!0` and one more render-only snippet in renderOnlyHtml (computed on
// the server and passed through), the overlay region is identical after renaming.
const stockSha='b69cbe28680b15cb7151e5ed36e9f78e2e33c0c075652adae29215023a3e85af';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const leaseAnchors=[
  "function jE(){return uKr.getStore()?.jobId||null}",
  "function mH(e){return e===\"fflow\"?\"ffmpeg\":Shc.has(e)?\"render\":e}",
  "Fn=()=>jBr.getStore()",
  "Mhe=new tHo",
  "Js=new Map",
  "isJobAborted:Rmc",
  "function Rmc(e){return yb.has(e)}",
  "k={lane:s,jobId:e,job:c,scoring:s===\"vision\"||x.scoring===!0,checkAbort:u,resourceKey:a,priority:E,boosted:!!T?.boosted,oneOffPass:!!T?.oneOffPass,finishingBoost:!!T?.finishingBoost,cooldownProbe:!!T?.cooldownProbe,opKey:x.segmentType||null,quality:x.quality||null,signal:AbortSignal.any([p,Fn(),C.signal].filter(Boolean)),controller:C,closed:!1,chunkId:x.chunkId,segmentId:x.segmentId,parked:!1,released:!1}",
  "Q=await Mhe.run({jobId:e,lanes:B,leases:U},"
];
const boundaries=[
  {start:'async function XSo(',end:"function N3s(",
    sha:'d5f534568c07b2261fa692f7c73a64bc20233114ac91f5282ff2c035709e6d05',
    from:'await t.render({compositionHtml:FNe(n.html,o)',
    to:'await __vfMotion.render(t.render.bind(t),{jobId:r,licensedJobId:jE(),getScope:()=>Mhe.getStore(),lane:mH("frameshift"),checkAbort:()=>Js.get(r)?.checkAbort?.(),isAborted:()=>e.isJobAborted(r),outerSignal:Fn(),duration:o},{compositionHtml:FNe(n.html,o)'},
  {start:'async function $Ie(',end:"function Xlo(",
    sha:'ddf74f60b05bdd057249093e22240481f3ded20961032622e44a7815190356bb',
    from:'await e.frameshift.render({compositionHtml:Wlo(t)',
    to:'await __vfMotion.renderOverlay(e.frameshift.render.bind(e.frameshift),{kind:"frameshift-alpha-v1",jobId:Mhe.getStore()?.jobId,licensedJobId:jE(),getLicensedJobId:()=>jE(),getScope:()=>Mhe.getStore(),lane:mH("frameshift"),checkAbort:()=>Js.get(Mhe.getStore()?.jobId)?.checkAbort?.(),isAborted:()=>Oe.isJobAborted(Mhe.getStore()?.jobId),outerSignal:Fn()},{compositionHtml:Wlo(t)'},
];

export function patchBundle(source,modulePath){
  if(typeof source!=='string'||typeof modulePath!=='string'||!modulePath)throw Error('native boundary changed');
  for(const anchor of leaseAnchors){
    if(source.split(anchor).length===2)continue;
    const owned=anchor.replace('boosted:!!T?.boosted,','boosted:T?.homeScope||!!T?.boosted,');
    if(owned!==anchor&&source.split(anchor).length===1&&source.split(owned).length===2
      &&source.split('/* vf-custom:independent-home-queue-k5 */').length===2)continue;
    throw Error('native lease anchors changed: '+anchor);
  }
  const prefix='import*as __vfMotion from '+JSON.stringify(modulePath)+';\n';
  const installed=source.includes('import*as __vfMotion from ');
  if(installed){
    if(source.split(prefix).length!==2||source.split('import*as __vfMotion from ').length!==2)
      throw Error('Motion import boundary changed');
  }else if(hash(source)!==stockSha)throw Error('native version/hash changed');
  let result=source,hookCount=0;
  for(const boundary of boundaries){
    const start=result.indexOf(boundary.start),end=result.indexOf(boundary.end,start);
    if(start<0||end<start||result.split(boundary.start).length!==2||result.split(boundary.end).length!==2)
      throw Error('native boundary changed');
    const body=result.slice(start,end),bound=body.includes(boundary.to);
    if(bound)hookCount++;
    const original=bound?body.replace(boundary.to,boundary.from):body;
    if(hash(original)!==boundary.sha||original.split(boundary.from).length!==2)
      throw Error('native renderer boundary/hash changed: '+boundary.start+' '+hash(original)+' '+boundary.sha+' calls='+original.split(boundary.from).length);
    if(installed&&boundary===boundaries[0]&&!bound)throw Error('opaque Motion hook drift');
    result=result.slice(0,start)+original.replace(boundary.from,boundary.to)+result.slice(end);
  }
  if(installed&&(source.match(/\b__vfMotion\b/g)||[]).length!==1+hookCount)
    throw Error('Motion namespace drift');
  return installed?result:prefix+result;
}

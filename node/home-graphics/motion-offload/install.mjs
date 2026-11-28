import crypto from 'node:crypto';
const stockSha='b97d19b5e9f8344624b498ba4bba7a4d3a5a8e311143f1cd327473ced8b3f5fe';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const leaseAnchors=[
  "function tI(){return fQr.getStore()?.jobId||null}",
  "function U4(e){return e===\"fflow\"?\"ffmpeg\":h5i.has(e)?\"render\":e}",
  "Rn=()=>MCr.getStore()",
  "OZ=new hqr",
  "Ks=new Map",
  "isJobAborted:b3i",
  "function b3i(e){return wg.has(e)}",
  "T={lane:s,jobId:e,job:c,scoring:s===\"vision\"||v.scoring===!0,checkAbort:u,resourceKey:a,priority:E,boosted:!!S?.boosted,oneOffPass:!!S?.oneOffPass,finishingBoost:!!S?.finishingBoost,cooldownProbe:!!S?.cooldownProbe,opKey:v.segmentType||null,quality:v.quality||null,signal:AbortSignal.any([p,Rn(),C.signal].filter(Boolean)),controller:C,closed:!1,chunkId:v.chunkId,segmentId:v.segmentId,parked:!1,released:!1}",
  "W=await OZ.run({jobId:e,lanes:M,leases:B},"
];
const boundaries=[
  {start:'async function rho(',end:"function i1s(",
    sha:'b7c0aae4a0c7a881698c4375602652ba8258d2b2e7e1f4e424a61eb99b4a9f26',
    from:'await t.render({compositionHtml:Y2e(n.html,o)',
    to:'await __vfMotion.render(t.render.bind(t),{jobId:r,licensedJobId:tI(),getScope:()=>OZ.getStore(),lane:U4("frameshift"),checkAbort:()=>Ks.get(r)?.checkAbort?.(),isAborted:()=>e.isJobAborted(r),outerSignal:Rn(),duration:o},{compositionHtml:Y2e(n.html,o)'},
  {start:'async function GSe(',end:"function iXn(",
    sha:'a8da78e80265d4b002a79af5007649667ff234c0933faa0a5d46253edd8b97a0',
    from:'await e.frameshift.render({compositionHtml:rXn(t)',
    to:'await __vfMotion.renderOverlay(e.frameshift.render.bind(e.frameshift),{kind:"frameshift-alpha-v1",jobId:OZ.getStore()?.jobId,licensedJobId:tI(),getLicensedJobId:()=>tI(),getScope:()=>OZ.getStore(),lane:U4("frameshift"),checkAbort:()=>Ks.get(OZ.getStore()?.jobId)?.checkAbort?.(),isAborted:()=>$e.isJobAborted(OZ.getStore()?.jobId),outerSignal:Rn()},{compositionHtml:rXn(t)'},
];

export function patchBundle(source,modulePath){
  if(typeof source!=='string'||typeof modulePath!=='string'||!modulePath)throw Error('native boundary changed');
  for(const anchor of leaseAnchors){
    if(source.split(anchor).length===2)continue;
    const owned=anchor.replace('boosted:!!S?.boosted,','boosted:S?.homeScope||!!S?.boosted,');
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

import fs from 'node:fs';
import crypto from 'node:crypto';
export function patchBundle(source,modulePath){
  if(crypto.createHash('sha256').update(source).digest('hex')!=='866ba28ec676eb8702daa24a21aa64a75511a0973731d98a72aed891f26e8c8e')throw Error('native version/hash changed');
  const start=source.indexOf('async function lUn('),end=source.indexOf('async function cUn(',start);
  if(start<0||end<start||source.indexOf('async function lUn(',start+1)!==-1)throw Error('native boundary changed');
  let body=source.slice(start,end);
  const anchor='await t.render({compositionHtml:Pxe(n.html,o)';
  if(body.split(anchor).length!==2||!source.includes('fhe.getStore()')||!source.includes('function RU()'))throw Error('native lease anchors changed');
  body=body.replace(anchor,'await __vfMotion.render(t.render.bind(t),{jobId:r,licensedJobId:RU(),getScope:()=>fhe.getStore(),lane:mF("frameshift"),checkAbort:()=>jp.get(r)?.checkAbort?.(),isAborted:()=>e.isJobAborted(r),outerSignal:Xl(),duration:o},{compositionHtml:Pxe(n.html,o)');
  return 'import*as __vfMotion from '+JSON.stringify(modulePath)+';\n'+source.slice(0,start)+body+source.slice(end);
}

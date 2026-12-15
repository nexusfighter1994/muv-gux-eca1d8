;(()=>{try{
  if(typeof Nst!=='function'||Nst.preflight)return 'skip:gop';
  const req=process.getBuiltinModule('module').createRequire('/app/server/dist/index.mjs');
  const hash=f=>req('node:crypto').createHash('sha256').update(String(f)).digest('hex').slice(0,16);
  if(hash(Nst)!=='b411df2109d7dfbf'||hash(crr)!=='44f0a12fd2d57741'||hash(uv)!=='d0b9f7da48817c6d'||
     hash(Ye)!=='1d727f9f08602099'||hash(mn)!=='e452e4560db1dc03')return 'skip:version';
  const m=req('./vf-custom/gop-preflight.cjs');
  Nst=m.wrap(Nst,mn,Ye,j9,reason=>rh(reason));
  globalThis.__vfGopPreflight=Nst.preflight.stats;
  return 'set:gop-preflight';
}catch{return 'skip:unsupported';}})();

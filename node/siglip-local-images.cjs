'use strict';
const fs=require('node:fs'),path=require('node:path');
const stats={local:0,bytes:0,http:0,fastReads:0,streamReads:0,rootCacheHits:0};
const types={'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp'};
const ROOT_CACHE_TTL_MS=60_000;
const SMALL_FILE_MAX_BYTES=4*1024*1024;

function parseTrustedBase(trusted,enabled=process.env.VIDFORGE_FFLOW_LOCAL_STAGING!=='0'){
  let base;try{base=new URL(trusted);}catch{}
  const ok=enabled&&base?.protocol==='http:'&&base.hostname==='127.0.0.1'&&!base.username&&!base.password&&base.pathname==='/'&&!base.search;
  return ok?base:null;
}

function isLocalImageUrl(input,{trusted,enabled=process.env.VIDFORGE_FFLOW_LOCAL_STAGING!=='0',method='GET'}={}){
  const base=trusted instanceof URL?trusted:parseTrustedBase(trusted,enabled);
  if(!base||String(method||'GET').toUpperCase()!=='GET')return false;
  try{
    const target=new URL(input),raw=String(input).split('://')[1]?.split('/').slice(1).join('/');
    const parts=raw?.split('/');
    return target.origin===base.origin&&!target.username&&!target.password&&!target.search&&!target.hash&&
      parts?.[0]==='v1'&&parts[1]==='download'&&['outputs','inputs'].includes(parts[2])&&parts.length>=4&&
      parts.slice(3).every(p=>/^[a-zA-Z0-9_.-]+$/.test(p)&&p!=='.'&&p!=='..')&&
      Boolean(types[path.extname(target.pathname).toLowerCase()]);
  }catch{return false;}
}

function integrityError(message){
  return Object.assign(Error(message),{vfLocalIntegrity:true});
}

// Only the native, loopback FFlow image store is eligible. Bytes and the
// caller's streaming transfer/buffer accounting remain unchanged.
// vf-custom:siglip-local-images-fastread-v1 (2026-11-28): cache verified (mediaDir, subdir)
// realpaths for 60s (invalidating on error) and read <=4 MiB thumbnails in a single buffer read
// with immediate FD release while preserving 100% of security and post-read mtime/size checks.
function createLocalImageFetch({trusted,fetcher=fetch,
  mediaDir=process.env.FFLOW_STORAGE_DIR||path.join(process.env.DATA_DIR||'/data','engines','fflow','media'),
  enabled=process.env.VIDFORGE_FFLOW_LOCAL_STAGING!=='0',
  rootCacheTtlMs=ROOT_CACHE_TTL_MS,
  smallFileMaxBytes=SMALL_FILE_MAX_BYTES,
  fsModule=fs,
  now=Date.now}={}){
  const base=parseTrustedBase(trusted,enabled);
  const rootCache=new Map();
  const rootInflight=new Map();

  async function resolveRoot(subdir){
    const key=mediaDir+'\0'+subdir;
    const t=now();
    const cached=rootCache.get(key);
    if(cached&&t<cached.expiresAt){stats.rootCacheHits++;return cached.root;}
    let pending=rootInflight.get(key);
    if(!pending){
      pending=(async()=>{
        const media=await fsModule.promises.realpath(mediaDir);
        const root=path.join(media,subdir);
        if(await fsModule.promises.realpath(root)!==root)throw Error('Local image root scope');
        rootCache.set(key,{root,expiresAt:now()+rootCacheTtlMs});
        return root;
      })();
      rootInflight.set(key,pending);
      pending.finally(()=>{if(rootInflight.get(key)===pending)rootInflight.delete(key);}).catch(()=>{});
    }
    try{return await pending;}
    catch(err){rootCache.delete(key);throw err;}
  }

  const fn=async function(input,options={}){
    options.signal?.throwIfAborted();let handle,response,cacheKey;
    try{
      if(isLocalImageUrl(input,{trusted:base,enabled,method:options.method})){
        const target=new URL(input),raw=String(input).split('://')[1]?.split('/').slice(1).join('/');
        const parts=raw?.split('/');
        const subdir=parts[2];
        cacheKey=mediaDir+'\0'+subdir;
        const root=await resolveRoot(subdir);
        const file=path.join(root,...parts.slice(3)),real=await fsModule.promises.realpath(file);
        if(real!==file||!real.startsWith(root+path.sep))throw Error('Local image path scope');
        handle=await fsModule.promises.open(file,fsModule.constants.O_RDONLY|(fsModule.constants.O_NOFOLLOW||0));
        const before=await handle.stat();if(!before.isFile()||before.size<1)throw Error('Local image type');
        options.signal?.throwIfAborted();
        const headers={'content-type':types[path.extname(target.pathname).toLowerCase()],'content-length':String(before.size)};
        if(before.size<=smallFileMaxBytes){
          const buf=Buffer.allocUnsafe(before.size);
          let position=0;
          while(position<before.size){
            options.signal?.throwIfAborted();
            const {bytesRead}=await handle.read(buf,position,before.size-position,position);
            options.signal?.throwIfAborted();
            if(!bytesRead)throw integrityError('Local image truncated');
            position+=bytesRead;
          }
          const after=await handle.stat();
          if(after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw integrityError('Local image changed during transfer');
          const owned=handle;handle=null;
          await owned.close();
          stats.bytes+=before.size;stats.local++;stats.fastReads++;
          response=new Response(buf,{headers});
        }else{
          const owned=handle;let position=0,closed=false;
          const close=async()=>{if(!closed){closed=true;await owned.close();}};
          const stream=new ReadableStream({
            async pull(controller){
              try{
                options.signal?.throwIfAborted();
                if(position===before.size){
                  const after=await owned.stat();
                  if(after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw Error('Local image changed during transfer');
                  await close();controller.close();return;
                }
                const buffer=Buffer.allocUnsafe(Math.min(65536,before.size-position));
                const {bytesRead}=await owned.read(buffer,0,buffer.length,position);
                options.signal?.throwIfAborted();if(!bytesRead)throw Error('Local image truncated');
                position+=bytesRead;stats.bytes+=bytesRead;controller.enqueue(buffer.subarray(0,bytesRead));
              }catch(error){await close();controller.error(error);}
            },async cancel(){await close();}
          },{highWaterMark:0});
          response=new Response(stream,{headers});
          handle=null;stats.local++;stats.streamReads++;
        }
      }
    }catch(error){
      if(cacheKey&&!options.signal?.aborted&&!error?.vfLocalIntegrity)rootCache.delete(cacheKey);
      options.signal?.throwIfAborted();
      if(error?.vfLocalIntegrity)throw error;
    }
    finally{if(handle)await handle.close();}
    if(response)return response;
    stats.http++;return fetcher(input,options);
  };
  fn.isLocalUrl=input=>isLocalImageUrl(input,{trusted:base,enabled});
  return fn;
}
module.exports={createLocalImageFetch,isLocalImageUrl,stats,ROOT_CACHE_TTL_MS,SMALL_FILE_MAX_BYTES};

const test=require('node:test'),assert=require('node:assert/strict');
const fsRaw=require('node:fs'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createLocalImageFetch,stats,SMALL_FILE_MAX_BYTES}=require('../node/siglip-local-images.cjs');

async function fixture(t,extraOpts={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'vf-siglip-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'outputs'));await fs.mkdir(path.join(root,'inputs'));
  const bytes=Buffer.from([255,216,255,0,1,2,3]);
  await fs.writeFile(path.join(root,'outputs','frame.jpg'),bytes);
  let remote=0;
  const fetcher=createLocalImageFetch({mediaDir:root,trusted:'http://127.0.0.1:8091',
    fetcher:async()=>{remote++;return new Response('remote');},...extraOpts});
  return {root,bytes,fetcher,remote:()=>remote};
}

test('local FFlow image <=4 MiB uses single-read fast path, returns exact bytes/headers and does not use HTTP',async t=>{
  const fastBefore=stats.fastReads,localBefore=stats.local;
  const f=await fixture(t),r=await f.fetcher('http://127.0.0.1:8091/v1/download/outputs/frame.jpg');
  assert.equal(r.headers.get('content-type'),'image/jpeg');
  assert.equal(r.headers.get('content-length'),String(f.bytes.length));
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),f.bytes);
  assert.equal(f.remote(),0);
  assert.equal(stats.fastReads,fastBefore+1);
  assert.equal(stats.local,localBefore+1);
});

test('foreign origin, unsupported extension, missing image and traversal use original HTTP',async t=>{
  const f=await fixture(t);
  for(const url of ['http://elsewhere/v1/download/outputs/frame.jpg','http://127.0.0.1:8092/v1/download/outputs/frame.jpg',
    'http://127.0.0.1:8091/v1/download/outputs/movie.mp4','http://127.0.0.1:8091/v1/download/outputs/missing.jpg',
    'http://127.0.0.1:8091/v1/download/outputs/%2e%2e/secret.jpg','http://127.0.0.1:8091/v1/download/outputs/a%2fb.jpg',
    'http://user:pass@127.0.0.1:8091/v1/download/outputs/frame.jpg'])assert.equal(await(await f.fetcher(url)).text(),'remote');
  assert.equal(f.remote(),7);
});

test('symlink escape is never read locally',async t=>{
  const f=await fixture(t);await fs.writeFile(path.join(f.root,'secret.jpg'),'secret');
  try{await fs.symlink(path.join(f.root,'secret.jpg'),path.join(f.root,'outputs','escape.jpg'));}
  catch(e){if(e.code==='EPERM'){t.skip('symlinks require Windows privilege; verified in Linux image');return;}throw e;}
  assert.equal(await(await f.fetcher('http://127.0.0.1:8091/v1/download/outputs/escape.jpg')).text(),'remote');
});

test('pre-aborted read preserves cancellation and never falls back',async t=>{
  const f=await fixture(t),c=new AbortController(),reason=Error('cancel');c.abort(reason);
  await assert.rejects(f.fetcher('http://127.0.0.1:8091/v1/download/outputs/frame.jpg',{signal:c.signal}),e=>e===reason);
  assert.equal(f.remote(),0);
});

test('large >4 MiB files use ReadableStream fallback and cancellation closes the stream',async t=>{
  const streamBefore=stats.streamReads;
  const f=await fixture(t);
  const largeSize=SMALL_FILE_MAX_BYTES+128*1024;
  await fs.writeFile(path.join(f.root,'outputs','large.png'),Buffer.alloc(largeSize,3));
  const c=new AbortController(),r=await f.fetcher('http://127.0.0.1:8091/v1/download/outputs/large.png',{signal:c.signal});
  assert.equal(r.headers.get('content-type'),'image/png');
  assert.equal(r.headers.get('content-length'),String(largeSize));
  assert.equal(stats.streamReads,streamBefore+1);
  const reader=r.body.getReader();assert.ok((await reader.read()).value.length<=65536);
  c.abort();await assert.rejects(reader.read());await reader.cancel().catch(()=>{});
});

test('isLocalUrl identifies eligible FFlow loopback URLs synchronously and rejects WAN/invalid URLs', async t => {
  const f = await fixture(t);
  assert.equal(f.fetcher.isLocalUrl('http://127.0.0.1:8091/v1/download/outputs/frame.jpg'), true);
  assert.equal(f.fetcher.isLocalUrl('http://127.0.0.1:8091/v1/download/inputs/sub/a.webp'), true);
  assert.equal(f.fetcher.isLocalUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg'), false);
  assert.equal(f.fetcher.isLocalUrl('http://127.0.0.1:8092/v1/download/outputs/frame.jpg'), false);
  assert.equal(f.fetcher.isLocalUrl('http://127.0.0.1:8091/v1/download/outputs/movie.mp4'), false);
  assert.equal(f.fetcher.isLocalUrl('http://127.0.0.1:8091/v1/download/outputs/../secret.jpg'), false);
});

test('root realpath cache avoids redundant realpath(mediaDir/root) calls within 60s TTL and invalidates on error', async t => {
  let fakeNow = 100000;
  const calls = [];
  const wrappedFs = {
    constants: fsRaw.constants,
    promises: {
      ...fsRaw.promises,
      realpath: async (p) => { calls.push(p); return fsRaw.promises.realpath(p); },
    },
  };
  const f = await fixture(t, { fsModule: wrappedFs, now: () => fakeNow });
  for (let i = 0; i < 5; i++) {
    const r = await f.fetcher('http://127.0.0.1:8091/v1/download/outputs/frame.jpg');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), f.bytes);
  }
  assert.equal(calls.length, 7, `expected 7 realpath calls across 5 reads, got ${calls.length}`);

  assert.equal(await (await f.fetcher('http://127.0.0.1:8091/v1/download/outputs/missing.jpg')).text(), 'remote');
  const beforeRevalidate = calls.length;
  const r2 = await f.fetcher('http://127.0.0.1:8091/v1/download/outputs/frame.jpg');
  assert.deepEqual(Buffer.from(await r2.arrayBuffer()), f.bytes);
  assert.equal(calls.length - beforeRevalidate, 3, 'cache invalidated on error: mediaDir + root + file re-verified');

  fakeNow += 61_000;
  const beforeExpire = calls.length;
  const r3 = await f.fetcher('http://127.0.0.1:8091/v1/download/outputs/frame.jpg');
  assert.deepEqual(Buffer.from(await r3.arrayBuffer()), f.bytes);
  assert.equal(calls.length - beforeExpire, 3, 'cache expired after 60s TTL');
});

test('single-read fast path rejects (no HTTP fallback) and closes FD if mtime or size changes during transfer', async t => {
  for (const mode of ['mtime', 'size']) {
    let closed = false;
    const wrappedFs = {
      constants: fsRaw.constants,
      promises: {
        ...fsRaw.promises,
        open: async (file, flags) => {
          const realHandle = await fsRaw.promises.open(file, flags);
          let statCalls = 0;
          return {
            read: (...a) => realHandle.read(...a),
            stat: async () => {
              statCalls++;
              const st = await realHandle.stat();
              if (statCalls === 2) {
                return {
                  isFile: () => st.isFile(),
                  size: mode === 'size' ? st.size + 1 : st.size,
                  mtimeMs: mode === 'mtime' ? st.mtimeMs + 1000 : st.mtimeMs,
                };
              }
              return st;
            },
            close: async () => { closed = true; return realHandle.close(); },
          };
        },
      },
    };
    const f = await fixture(t, { fsModule: wrappedFs });
    await assert.rejects(
      f.fetcher('http://127.0.0.1:8091/v1/download/outputs/frame.jpg'),
      /Local image changed during transfer/,
      `mode=${mode} must reject`
    );
    assert.equal(f.remote(), 0, `mode=${mode} must NOT fall back to HTTP`);
    assert.equal(closed, true, `mode=${mode} must close file handle`);
  }
});

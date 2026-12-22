// verifyOnce must accept and refuse exactly what worker.mjs verify() accepts and refuses. Needs ffmpeg/ffprobe in PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {verify} from './worker.mjs';
import {verifyOnce,verifyHeader,verifyReceived,fullEvery,decodedFrames} from './verify-once.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vf-verify-once-')),FF=process.env.VF_TEST_FFMPEG||'ffmpeg',FP=process.env.VF_TEST_FFPROBE||'ffprobe';
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const make=(name,{size='1920x1080',rate=24,frames=60,extra=[],inputs=[]}={})=>{const f=path.join(dir,name);
  execFileSync(FF,['-v','error','-y','-f','lavfi','-i',`testsrc2=size=${size}:rate=${rate}`,...inputs,'-frames:v',String(frames),'-c:v','libx264','-preset','ultrafast','-profile:v','high','-x264-params','8x8dct=1','-pix_fmt','yuv420p','-video_track_timescale','12288',...extra,'-f','mp4',f]);return f;};
const both=async(f,p)=>{const r=[];for(const fn of [verify,verifyOnce,verifyHeader])r.push(await fn(f,p,FP,FF).then(v=>({ok:true,frames:v.nb_read_frames,w:v.width}),()=>({ok:false})));return r;};
test('good clip: both accept, same frame count',async()=>{const [a,b,c]=await both(make('good.mp4'),{duration:2.5});assert.deepEqual(b,a);assert.deepEqual(c,a);assert.equal(b.ok,true);assert.equal(b.frames,'60');});
test('B-frames and a duration between two frames',async()=>{const [a,b,c]=await both(make('b.mp4',{frames:61,extra:['-preset','medium','-bf','3']}),{duration:2.51});assert.deepEqual(b,a);assert.deepEqual(c,a);assert.equal(b.ok,true);});
for(const [name,opt,duration] of [['short',{frames:59},2.5],['long',{frames:61},2.5],['size',{size:'1280x720'},2.5],['rate',{rate:25},2.5],['audio',{inputs:['-f','lavfi','-i','sine'],extra:['-shortest','-c:a','aac','-t','2.5']},2.5]])
  test('refused by both: '+name,async()=>{const [a,b,c]=await both(make(name+'.mp4',opt),{duration});assert.equal(a.ok,false);assert.equal(b.ok,false);assert.equal(c.ok,false);});
test('damaged and cut-off files are refused by both',async()=>{const good=fs.readFileSync(make('src.mp4',{extra:['-movflags','+faststart']}));
  const bad=Buffer.from(good);for(let i=Math.floor(bad.length*.4);i<bad.length*.6;i++)bad[i]=(i*31)&255;const f=path.join(dir,'bad.mp4');fs.writeFileSync(f,bad);
  const cut=path.join(dir,'cut.mp4');fs.writeFileSync(cut,good.subarray(0,Math.floor(good.length*.6)));
  for(const x of [f,cut]){const [a,b]=await both(x,{duration:2.5});assert.equal(a.ok,false);assert.equal(b.ok,false);}});
test('missing file and abort end with an error',async()=>{await assert.rejects(verifyOnce(path.join(dir,'none.mp4'),{duration:1},FP,FF));await assert.rejects(verifyOnce(make('ab.mp4'),{duration:2.5},FP,FF,AbortSignal.abort()));});
test('frame count needs a finished run',()=>{assert.equal(decodedFrames('frame=10\nprogress=continue\nframe=60\nprogress=end\n'),60);assert.ok(Number.isNaN(decodedFrames('frame=10\nprogress=continue\n')));});
test('sampling: every 20th by default, knob 1 = always, 0 = never',async()=>{
  assert.equal(fullEvery(''),20);assert.equal(fullEvery('{"fullEvery":1}'),1);assert.equal(fullEvery('{"fullEvery":-3}'),20);assert.equal(fullEvery('{"fullEvery":0}'),0);
  const good=make('s.mp4'),bytes=fs.readFileSync(good),f=path.join(dir,'inside.mp4');for(let i=Math.floor(bytes.length*.3);i<bytes.length*.5;i++)bytes[i]=(i*31)&255;fs.writeFileSync(f,bytes);
  const run=(r,knob)=>verifyReceived(f,{duration:2.5},FP,FF,undefined,{random:()=>r,knob}).then(()=>'ok',()=>'refused');
  assert.equal(await run(.01,''),'refused');assert.equal(await run(.9,''),'ok');assert.equal(await run(.9,'{"fullEvery":1}'),'refused');assert.equal(await run(0,'{"fullEvery":0}'),'ok');});

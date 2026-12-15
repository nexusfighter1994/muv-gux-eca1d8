import { fork, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { inspectArtifact } from './render-artifact.mjs';
const exec=promisify(execFile);
export async function runRenderChild({kind='map3d',options,childPath=new URL('./map-render-child.mjs',import.meta.url),
  signal,timeoutMs=45000,onPhase=()=>{},fallback,enabled=true}) {
  const abortError=()=>Object.assign(Error('Render canceled'),{code:'render_canceled'});
  if(signal?.aborted) throw abortError();
  if(!enabled) { if(fallback) return fallback(options); throw Error('Home renderer offline'); }
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>900000) throw Error('Invalid deadline');
  let child,closed=false,settle,fail,timer,receipt;
  const controller=new AbortController();
  const result=new Promise((resolve,reject)=>{settle=resolve;fail=reject;});
  const cancel=()=>{controller.abort();fail(abortError());};
  const env={SKIA_CANVAS_THREADS:'1'};
  for(const key of ['PATH','SystemRoot','WINDIR','TEMP','TMP']) if(process.env[key])env[key]=process.env[key];
  let failure;
  try {
    child=fork(childPath,[],{env,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','ignore','ignore','ipc']});
    child.on('error',fail);
    child.on('exit',()=>{closed=true;if(!receipt)fail(Error('Render child exited without artifact'));});
    const id=randomUUID();
    child.on('message',message=>{
      if(message.id!==id)return;
      if(message.type==='phase')onPhase(message.value);
      if(message.type==='error')fail(Error(message.message));
      if(message.type==='artifact'){receipt=message;settle(message);}
    });
    signal?.addEventListener('abort',cancel,{once:true});
    timer=setTimeout(()=>{controller.abort();fail(Object.assign(Error('Render deadline exceeded'),{code:'render_timeout'}));},timeoutMs);
    child.send({type:'render',id,kind,options},error=>{if(error)fail(error);});
    const message=await result;
    if(message.artifact?.outputPath!==options.outputPath)throw Error('Unexpected artifact path');
    const verified=await inspectArtifact(options.outputPath,options.params,{signal:controller.signal});
    if(verified.sha256!==message.artifact.sha256||verified.fileSize!==message.artifact.fileSize)throw Error('Artifact hash mismatch');
    receipt={...verified,metrics:message.metrics,hardwareFrames:message.hardwareFrames};
  } catch(error) { failure=error; }
  finally {
    clearTimeout(timer);signal?.removeEventListener('abort',cancel);
    if(child?.pid&&!closed){
      const exited=new Promise(resolve=>child.once('exit',resolve));
      try {
        if(process.platform==='win32')await exec('taskkill',['/PID',String(child.pid),'/T','/F'],{timeout:5000,windowsHide:true});
        else process.kill(-child.pid,'SIGKILL');
        let cleanupTimer;
        try{await Promise.race([exited,new Promise((_,reject)=>{cleanupTimer=setTimeout(()=>reject(Error('Child cleanup unconfirmed')),5000);})]);}
        finally{clearTimeout(cleanupTimer);}
      }catch(error){throw Object.assign(Error('Child cleanup unconfirmed'),{code:'render_cleanup_unconfirmed',cause:error});}
    }
  }
  if(signal?.aborted)throw abortError();
  if(failure)throw failure;
  return {...receipt,cleanupConfirmed:true};
}

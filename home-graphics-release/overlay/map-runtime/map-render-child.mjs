import { renderCartograph, _setCartographTestOverrides } from './cartograph-gpu/src/cartograph/render.js';
import { Worker } from 'node:worker_threads';
import { inspectArtifact } from './render-artifact.mjs';
let used = false, hardwareFrames = 0;
process.on('disconnect', () => process.exit(3));
const send = message => new Promise((resolve,reject) => process.send(message,e=>e?reject(e):resolve()));
process.on('message', async request => {
  if (used) return;
  used = true;
  const { id, kind, options } = request;
  try {
    if (request.type !== 'render' || kind !== 'map3d' || !options?.params) throw Error('Invalid render protocol');
    _setCartographTestOverrides({ createWorker(url) {
      const worker = new Worker(url);
      worker.on('message', message => { if(message.type === 'frame' && message.hardware?.engine?.renderer === 'GPU') hardwareFrames++; });
      return worker;
    } });
    await renderCartograph({ ...options, workers:1, timeoutMs:30000,
      onPhase:value=>process.send({type:'phase',id,value}),
      onArtifactClosed:async value => {
        const artifact = await inspectArtifact(value.outputPath,options.params,{strict:true});
        const expected=options.look==='paper'?Math.ceil(options.params.frames/2):options.params.frames;
        if(hardwareFrames!==expected) throw Error('Missing hardware frame receipts');
        await send({type:'artifact',id,artifact,metrics:value.metrics,hardwareFrames});
      } });
  } catch(error) { if(process.connected) await send({type:'error',id,message:error.message}); }
});

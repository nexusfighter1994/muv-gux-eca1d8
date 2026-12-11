// Exact 2026-10-18 / 2026-11-27 native callbacks. Opaque overlay wrappers also serve probes;
// these are admission candidates only: argv MUST qualify before any offload.
// Note: 2026.11.27 renderChunkLayers `()=>i(C,{signal:p,gpuEncode:T})` (chunk-layers-*.mp4)
// is excluded here because home-gpu-cuts.cjs offloads ALL chunk-layers recipes (blur-overlay,
// multi-layer, freeze, grade) directly at spawn via pc_node_media_cli.py; tagging it here
// caused ~97% qualify()===null fallbacks and double-slot contention in home-queue + runRecovery.
const CALLBACKS = new Map([
  ["()=>x(M,{...B,signal:c})", 'composite-overlay'],
  ["()=>Je([\"-y\",\"-i\",q,\"-filter:v\",\"hflip\",\"-c:v\",\"libx264\",\"-preset\",\"fast\",\"-crf\",\"18\",\"-an\",Y])", 'video-mirror'],
  ['()=>x($,{...L,signal:c})', 'composite-overlay'],
  ['()=>i(T,{signal:p})', 'composite-overlay'],
  ['()=>Ke(["-y","-i",U,"-filter:v","hflip","-c:v","libx264","-preset","fast","-crf","18","-an",W])', 'video-mirror'],
  // 2026.12.08.13
  ["()=>x($,{...B,signal:c})", 'composite-overlay'],
  ["()=>Ye([\"-y\",\"-i\",J,\"-filter:v\",\"hflip\",\"-c:v\",\"libx264\",\"-preset\",\"fast\",\"-crf\",\"18\",\"-an\",X])", 'video-mirror'],
]);

export function classifyHomeMediaCallback(callback) {
  const source = typeof callback === 'function' ? Function.prototype.toString.call(callback)
    : typeof callback === 'string' ? callback : null;
  return CALLBACKS.get(source) ?? null;
}

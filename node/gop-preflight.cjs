'use strict';
const crypto=require('node:crypto');
const fs=require('node:fs');
// Exact hashes of ffprobe -show_data for the two NVENC headers already rejected
// by the stock x264 splice. Never allow a partial splice on a weaker comparison.
const headers=new Map([
  ['Lavc61.19.101 h264_nvenc','6067155f98a2971aa6f088111b4f6b8d1f48f5b1ec6de406b138980a5f7bd4f3'],
  ['Lavc60.31.102 h264_nvenc','9900c6e19d3b8497370b3231f70a1bb3c1207f29f8ff1ec0071119fd924f3946']
]);
function matches(streams,hash){
  if(!Array.isArray(streams))return false;
  const videos=streams.filter(s=>s?.codec_type==='video'),v=videos[0];
  if(videos.length!==1||v.codec_name!=='h264'||v.width!==1920||v.height!==1080||
      v.r_frame_rate!=='24/1'||typeof v.extradata!=='string'||!v.extradata)return false;
  const expected=headers.get(v.tags?.encoder);
  return !!expected&&hash(v.extradata)===expected;
}
function wrap(original,probe,encode,nvenc,decline,
    hash=s=>crypto.createHash('sha256').update(s).digest('hex'),
    disabled=()=>fs.existsSync('/data/runtime/vf-gop-preflight.off')){
  const stats={checked:0,skipped:0,started:new Date().toISOString()};
  function guarded(o){
    if(!o?.basePath||o.probe||o.probeParams||o.nvencActive||o.run!==encode||
       o.signal?.aborted||nvenc()||disabled())return original(o);
    let first=true;
    return original({...o,probe:async(args,options)=>{
      const initial=first;first=false;
      const result=await probe(args,options);
      if(initial&&args.length===7&&args[0]==='-v'&&args[1]==='error'&&
         args[2]==='-show_streams'&&args[3]==='-show_data'&&args[4]===o.basePath&&
         args[5]==='-of'&&args[6]==='json'){
        let streams;
        try{streams=JSON.parse(result.stdout).streams;}catch{return result;}
        stats.checked++;
        if(matches(streams,hash)){
          stats.skipped++;
          decline('known_nvenc_x264_mismatch');
        }
      }
      return result;
    }});
  }
  guarded.preflight={stats,original};
  return guarded;
}
module.exports={wrap,matches};

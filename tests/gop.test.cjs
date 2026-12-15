const test=require('node:test');
const assert=require('node:assert/strict');
const {wrap}=require((require('node:fs').existsSync(__dirname+'/gop-preflight.cjs')?'./':'../node/')+'gop-preflight.cjs');
const v={codec_name:'h264',codec_type:'video',width:1920,height:1080,r_frame_rate:'24/1',extradata:'known',
  tags:{encoder:'Lavc61.19.101 h264_nvenc'}};
for(const mode of ['known','different','cpu','disabled','abort','gpu','custom','secondVideo','otherRate','malformed','later']){
  test('GOP '+mode,async()=>{
    let calls=0,passed=0;
    const stream={...v};
    if(mode==='different')stream.extradata='other';
    if(mode==='cpu')stream.tags={encoder:'libx264'};
    if(mode==='otherRate')stream.r_frame_rate='30/1';
    const result={stdout:mode==='malformed'?'':JSON.stringify({streams:mode==='secondVideo'?[stream,stream]:[stream]})};
    const probe=async()=>{calls++;return result},run=()=>{};
    const fn=wrap(async o=>{
      if(mode==='later')await (o.probe||probe)([]);
      const value=await (o.probe||probe)(['-v','error','-show_streams','-show_data','base','-of','json']);
      passed++;return value;
    },probe,run,()=>mode==='gpu',reason=>{throw Error(reason)},
      x=>x==='known'?'6067155f98a2971aa6f088111b4f6b8d1f48f5b1ec6de406b138980a5f7bd4f3':'',()=>mode==='disabled');
    const go=()=>fn({basePath:'base',run,probe:mode==='custom'?probe:null,signal:mode==='abort'?AbortSignal.abort():null});
    if(mode==='known')await assert.rejects(go,/known_nvenc_x264_mismatch/);
    else assert.equal(await go(),result);
    assert.equal(passed,mode==='known'?0:1);assert.equal(calls,mode==='later'?2:1);
  });
}

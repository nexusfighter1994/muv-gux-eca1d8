const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {timelineCueV2}=require('./semantic-cue.cjs'),{patchTimeline}=require('./candidate.cjs');
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
// 2026.12.08.13: numeric helpers MY/fIe (2026.11.27.14: RW/USe, identical after renaming); shared/spokenText.js is the
// new native file (upstream added the live mode for custom animations). render.mjs and the Timeline template are unchanged.
const CHILD='1e5ff1e46e4835a8c86b597b03688da3fbfb57fa95cd9f69d6174fedbafdeb3b',TS='eca0b7b15d2eb41b96bebf0c1da336af0b7209de2ae72a95519c4993cc753a82',SHARED='31d45355c5eb79d9adcf280e92bcf2e45b0455e72c2073bf14c64d3985cd460e';
function prepareChild({bundle,child,template,shared}){
 if(hash(child)!==CHILD||hash(template)!==TS)throw Error('Child/template hash fence failed');
 let pure='';
 for(const [name,expected] of [['MY','24699fa3f0621761b4d5b70156567bfd8ff509e5bc631580934d4a10a1e5ea80'],['fIe','61daef5e364f94c0f1b0ccf16dcecd75120bd15f0ef95a89ff7031120461d41a']]){
  const a=bundle.indexOf('function '+name+'('),b=bundle.indexOf('function ',a+10),fn=bundle.slice(a,b);
  if(a<0||b<0||hash(fn)!==expected)throw Error('Native numeric helper hash fence failed');pure+=fn+'\n';
 }
 const recovery=fs.readFileSync(path.join(__dirname,'shared/spokenText.js'),'utf8');
 if(hash(recovery)!==SHARED||(shared!=null&&hash(shared)!==SHARED))throw Error('Shared module hash fence failed');
 const helper=pure+timelineCueV2.toString()+`\nexport function applyTimelineChild({compositionId,inputProps,fps,frames}) {\n if(compositionId!=='Timeline'||!Array.isArray(inputProps?.spoken_text_words)||!inputProps.spoken_text_words.length||!Number.isFinite(fps)||!(fps>0)||!Number.isFinite(frames)||!(frames>0))return inputProps;\n const spoken_cue=timelineCueV2({data:inputProps,segment:{start_s:0,duration_sec:frames/fps},words:inputProps.spoken_text_words},fIe);\n return {...inputProps,spoken_cue};\n}\n`;
 const anchor='  if (inputProps.background_url == null && inputProps.background_video_url != null) {';
 if(child.split(anchor).length!==2)throw Error('Child parse hook drift');
 const childAfter=child.replace('import { bundle } from "@remotion/bundler";','import { applyTimelineChild } from "./timeline-semantic-cue-v2.mjs";\nimport { bundle } from "@remotion/bundler";').replace(anchor,'  inputProps = applyTimelineChild({ compositionId, inputProps, fps, frames });\n\n'+anchor);
 const templateAfter=patchTimeline(template);
 return {child:childAfter,template:templateAfter,helper,shared:recovery,hook:{id:'infographicTimelineChildSemanticCueV2',childBefore:CHILD,childAfter:hash(childAfter),templateBefore:TS,templateAfter:hash(templateAfter),helper:hash(helper),shared:SHARED,appBundleChanged:false}};
}
module.exports={prepareChild};
if(require.main===module){
 const args=process.argv.slice(2),root=args[args.indexOf('--root')+1];if(!args.includes('--root')||!root)throw Error('--root required; check-only default');
 const base=path.join(root,'render/remotion-engine/remotion'),child=path.join(base,'render.mjs'),template=path.join(base,'src/compositions/Timeline/index.tsx'),shared=path.join(root,'render/shared/spokenText.js');
 const r=prepareChild({bundle:fs.readFileSync(path.join(root,'server/dist/index.mjs'),'utf8'),child:fs.readFileSync(child,'utf8'),template:fs.readFileSync(template,'utf8'),shared:fs.existsSync(shared)?fs.readFileSync(shared,'utf8'):null});
 if(args.includes('--apply')){
  // Parent backs up targets. Stage all files first; child entry is the commit point.
  const files=[[shared,r.shared],[path.join(base,'timeline-semantic-cue-v2.mjs'),r.helper],[template,r.template],[child,r.child]];
  for(const [p,s]of files){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p+'.timeline-v2.tmp',s);}
  for(const [p]of files)fs.renameSync(p+'.timeline-v2.tmp',p);
 }
 console.log(JSON.stringify(r.hook,null,2));
}

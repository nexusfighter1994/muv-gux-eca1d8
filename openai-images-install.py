"""Reviewed thin native Images/Settings hooks; no app import or credential material."""
# 2026.12.08.13 names. Changes against 2026.11.27.14 (claude-watch/up/contracts_remap.py, objcmp.py, defs.py):
#  - image routes (contract tE): new option excludeRetiredAi33pro (AI33 Pro image API retired upstream);
#  - thumbnail generation (contract kFn): every catch rethrows xr(error) first (waiting-for-LLM retry signal),
#    mirrored in THUMBNAIL_BRANCH;
#  - image generate(): routes are filtered for retired providers before the loop; both patch points unchanged.
#  DFn, i1n, ECs and gLt are identical after renaming.
import hashlib
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent
MARK = '/* vf-custom:openai-images-v1 */'
UI_MARK = '/* vf-custom:openai-images-ui-v1 */'

def replace_once(text, old, new, label):
    if text.count(old) != 1:
        raise RuntimeError('OpenAI Images fingerprint mismatch: ' + label)
    return text.replace(old, new, 1)

SETUP = r'''
/* vf-custom:openai-images-v1 */
import __vfOpenAIImagesModule from './vf-custom/openai-images.cjs';
;(()=>{
 const id='openaiImages',model='gpt-image-2',enabled=()=>__vfCustom.modEnabled('openaiImages');
 const credentialAccess=ct;
 ct=function(name,...args){return name===id&&!enabled()?null:credentialAccess.call(this,name,...args)};
 Object.assign(ct,credentialAccess);
 if(!hCt.includes(id))hCt.push(id);
 for(const lane of ['images','refedits','thumbnails']){
  if(!s3[lane].includes(id))s3[lane].splice(s3[lane].indexOf('cliProxy')+1,0,id);
  if(!o9i[lane].includes(id))o9i[lane].push(id);
 }
 if(!s3.thumbnails.includes('openlux'))s3.thumbnails.splice(s3.thumbnails.indexOf(id)+1,0,'openlux');
 if(!o9i.thumbnails.includes('openlux'))o9i.thumbnails.push('openlux');
 kE=Object.freeze({...kE,[id]:Object.freeze({model})});
 JWr=Object.freeze({...JWr,[id]:Object.freeze({model})});
 kR=Object.freeze({...kR,[id]:Object.freeze({model}),openlux:Object.freeze({model})});
 nvr={...nvr,[id]:'OpenAI Images (direct)'};
 ovr={...ovr,[id]:{
  complete:ku,
  request:c=>({url:'https://api.openai.com/v1/models/gpt-image-2',headers:nd(c.apiKey)}),
  inspect:data=>data?.id===model?pl():Po('unexpected_response','OpenAI did not confirm gpt-image-2 access.')
 }};
 const dependencies={enabled,getCredential:(name,lane)=>ct(name,{pipelineId:lane}),
  order:(lane,rows)=>dT(lane,rows,op()),readModel:(lane,name)=>ZD(cy(),lane,name).model,
  openluxEnabled:()=>__vfCustom.modEnabled('thumbnailOpenlux')};
 const render=__vfOpenAIImagesModule.createOpenAIImagesRenderer({request:eGa,download:$r,recordUsage:Fr,emit:St});
 globalThis.__vfOpenAIImages={enabled,render,thumbnailRouting:true};
 nS=__vfOpenAIImagesModule.wrapImageRoutes(nS,dependencies);
 iWa=__vfOpenAIImagesModule.wrapThumbnailRoutes(iWa,dependencies);
 const checkModel=QWr;
 QWr=(lane,key,value)=>['images','refedits','thumbnails'].includes(lane)&&key.split('.').some(p=>p.split('#')[0]===id)&&value.model&&value.model!==model
  ?`${key}.model must be ${model}`:checkModel(lane,key,value);
 const transparentModel=$qn;
 $qn=route=>route?.provider===id?model:transparentModel(route);
 __vfCustom.report('openaiImages',true);
})();
'''

THUMBNAIL_BRANCH = r'''
if(m.provider==='openaiImages'||m.provider==='openlux'){
 try{
  await G2.generate({prompt:`${e}${Tso}`,aspectRatio:'16:9',referenceImagePaths:t?[t]:[],destPath:r,jobId:n,variant:'high',
   outputFormat:/\.jpe?g$/i.test(r)?'jpeg':'png',routesOverride:[m],maxPromptRewrites:0,
   usageMeta:{category:'thumbnails',operation:c}});
  const crop=await Vit(r);
  s?.({step:'thumbnails',message:`Thumbnail completed on ${m.provider} (${m.model}).`,data:{provider:m.provider,model:m.model,widescreenCrop:crop?.cropped===true}});
  return{targetPath:r,sourceUrl:null,provider:m.provider,model:m.model};
 }catch(error){
  if(xr(error)||error?.noFallback===true||Bi(error,{jobId:n,scheduler:Oe}))throw error;
  l.push({provider:m.provider,model:m.model,error});
 }
 continue;
}
'''

EDIT = r'''async function Ebs({prompt:e,refImageLocalPath:t,targetPath:r,jobId:n,deps:o,emit:i}){
 if(typeof o?.editImage==='function')return o.editImage({prompt:e,refImageLocalPath:t,targetPath:r,jobId:n});
 return Do()?Fso({targetPath:r}):VZt({prompt:e,refImageLocalPath:t,targetPath:r,jobId:n,kieAvailable:!!ct('kieai',{pipelineId:'thumbnails'})?.apiKey,
  referenceUploads:{},emit:i,operation:'thumbnail-edit'});
}'''

TRANSPARENT = r'''async function QGt({prompt:e,model:t=SE,aspectRatio:r='16:9',variant:n='low',referenceImagePaths:o=[],referenceImageUrls:i=[],destPath:a,jobId:s=null,usageMeta:c={}}){
 const routes=nS(t,{referenceImagePaths:o,referenceImageUrls:i}).map(route=>({...route,model:$qn(route)})).filter(route=>route.model);
 if(!routes.length)throw new Re({code:'not_configured',provider:'image',message:'No configured route supports native transparency',noRetry:true});
 return G2.generate({prompt:Xse(e),model:routes[0].model,variant:n,aspectRatio:r,background:'transparent',outputFormat:'png',destPath:a,jobId:s,usageMeta:c,
  referenceImagePaths:o,referenceImageUrls:i,routesOverride:routes,maxPromptRewrites:0});
}'''

def patch_node(text):
    if MARK in text:
        if text.count(MARK) != 1:
            raise RuntimeError('Duplicate OpenAI Images installation')
        return text
    contracts = json.loads((HERE / 'native-contracts.json').read_text())
    for name, contract in contracts.items():
        original = contract['source']
        if hashlib.sha256(original.encode()).hexdigest() != contract['sha256'] or text.count(original) != 1:
            raise RuntimeError('OpenAI Images native contract changed: ' + name)
    original = contracts['i1n']['source']
    amended = replace_once(original, '){let{provider:', '){if(e.provider==="openaiImages")return globalThis.__vfOpenAIImages.render(arguments[0]);let{provider:', 'renderer entry')
    text = replace_once(text, original, amended, 'renderer')
    original = contracts['kFn']['source']
    amended = replace_once(original, 'if(m.provider==="cli-proxy")', THUMBNAIL_BRANCH + 'if(m.provider==="cli-proxy")', 'thumbnail route dispatch')
    text = replace_once(text, original, amended, 'thumbnail generation')
    text = replace_once(text, contracts['ECs']['source'], EDIT, 'thumbnail editing')
    text = replace_once(text, contracts['gLt']['source'], TRANSPARENT, 'transparent routing')
    text = replace_once(text, '["openlux","surplus","fastgen","kieai","69labs"].includes(G.provider)', '["openlux","surplus","fastgen","kieai","69labs","openaiImages"].includes(G.provider)', 'image route dispatch')
    text = replace_once(text, 'usageMeta:Z});re?.model', 'usageMeta:Z,variant:n,background:i,outputFormat:a});re?.model', 'image output contract')
    return text + '\n' + SETUP

def patch_ui(text):
    _fm = re.search(r'\{name:"openlux",[^}]{0,400}fields:\[([\w$]+)\(\)\]', text)
    if not _fm: raise RuntimeError("OpenAI Images UI apiKey field helper missing")
    _field_fn = _fm.group(1)
    if UI_MARK in text:
        if text.count('id:"openaiImages"') != 3 or text.count('name:"openaiImages"') != 1:
            raise RuntimeError('OpenAI Images UI contract is incomplete')
        return text
    definition = '{name:"openaiImages",label:"OpenAI Images (direct)",role:"text-images",description:"Official OpenAI API for images, reference edits and thumbnails. GPT Image 2 only; billed separately from your ChatGPT plan.",aliases:["openai","direct","images","gpt-image-2","thumbnail"],fields:[Xt()]},'
    text = replace_once(text, '{name:"openlux",label:"OpenLux"', definition + '{name:"openlux",label:"OpenLux"', 'credential UI')
    leg = '{id:"openaiImages",credential:"openaiImages",note:"Official OpenAI API - GPT Image 2 only",models:["gpt-image-2"]},'
    for lane in ('images', 'refedits', 'thumbnails'):
        pattern = re.compile(r'(\{id:"' + lane + r'",label:.*?legs:\[)(\{id:"cliProxy"[^}]+\},)')
        matches = list(pattern.finditer(text))
        if len(matches) != 1:
            raise RuntimeError('OpenAI Images UI fingerprint mismatch: ' + lane)
        extra = leg
        if lane == 'thumbnails':
            extra += '{id:"openlux",credential:"openlux",note:"OpenLux reference thumbnail fallback",models:["gpt-image-2"]},'
        match = matches[0]
        text = text[:match.end()] + extra + text[match.end():]
    for lane in ('images', 'refedits'):
        text = replace_once(text, lane + ':["wavespeed","openlux"', lane + ':["openaiImages","wavespeed","openlux"', 'optional UI lane ' + lane)
    text = replace_once(text, 'thumbnails:["69labs"]', 'thumbnails:["69labs","openaiImages","openlux"]', 'optional thumbnail UI lanes')
    return text.replace('fields:[Xt()]', f'fields:[{_field_fn}()]') + '\n' + UI_MARK + '\n'

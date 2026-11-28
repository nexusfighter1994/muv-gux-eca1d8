"""Reviewed thin native Images/Settings hooks; no app import or credential material."""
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
 const credentialAccess=lt;
 lt=function(name,...args){return name===id&&!enabled()?null:credentialAccess.call(this,name,...args)};
 Object.assign(lt,credentialAccess);
 if(!u_t.includes(id))u_t.push(id);
 for(const lane of ['images','refedits','thumbnails']){
  if(!f4[lane].includes(id))f4[lane].splice(f4[lane].indexOf('cliProxy')+1,0,id);
  if(!qOi[lane].includes(id))qOi[lane].push(id);
 }
 if(!f4.thumbnails.includes('openlux'))f4.thumbnails.splice(f4.thumbnails.indexOf(id)+1,0,'openlux');
 if(!qOi.thumbnails.includes('openlux'))qOi.thumbnails.push('openlux');
 l_=Object.freeze({...l_,[id]:Object.freeze({model})});
 F6r=Object.freeze({...F6r,[id]:Object.freeze({model})});
 HC=Object.freeze({...HC,[id]:Object.freeze({model}),openlux:Object.freeze({model})});
 xdr={...xdr,[id]:'OpenAI Images (direct)'};
 wdr={...wdr,[id]:{
  complete:Du,
  request:c=>({url:'https://api.openai.com/v1/models/gpt-image-2',headers:xd(c.apiKey)}),
  inspect:data=>data?.id===model?Rl():$o('unexpected_response','OpenAI did not confirm gpt-image-2 access.')
 }};
 const dependencies={enabled,getCredential:(name,lane)=>lt(name,{pipelineId:lane}),
  order:(lane,rows)=>BS(lane,rows,Dd()),readModel:(lane,name)=>dO(ab(),lane,name).model,
  openluxEnabled:()=>__vfCustom.modEnabled('thumbnailOpenlux')};
 const render=__vfOpenAIImagesModule.createOpenAIImagesRenderer({request:QDa,download:Ir,recordUsage:Mr,emit:Rt});
 globalThis.__vfOpenAIImages={enabled,render,thumbnailRouting:true};
 FE=__vfOpenAIImagesModule.wrapImageRoutes(FE,dependencies);
 WFa=__vfOpenAIImagesModule.wrapThumbnailRoutes(WFa,dependencies);
 const checkModel=T6r;
 T6r=(lane,key,value)=>['images','refedits','thumbnails'].includes(lane)&&key.split('.').some(p=>p.split('#')[0]===id)&&value.model&&value.model!==model
  ?`${key}.model must be ${model}`:checkModel(lane,key,value);
 const transparentModel=RBn;
 RBn=route=>route?.provider===id?model:transparentModel(route);
 __vfCustom.report('openaiImages',true);
})();
'''

THUMBNAIL_BRANCH = r'''
if(m.provider==='openaiImages'||m.provider==='openlux'){
 try{
  await x2.generate({prompt:`${e}${xYn}`,aspectRatio:'16:9',referenceImagePaths:t?[t]:[],destPath:r,jobId:n,variant:'high',
   outputFormat:/\.jpe?g$/i.test(r)?'jpeg':'png',routesOverride:[m],maxPromptRewrites:0,
   usageMeta:{category:'thumbnails',operation:c}});
  const crop=await JZe(r);
  s?.({step:'thumbnails',message:`Thumbnail completed on ${m.provider} (${m.model}).`,data:{provider:m.provider,model:m.model,widescreenCrop:crop?.cropped===true}});
  return{targetPath:r,sourceUrl:null,provider:m.provider,model:m.model};
 }catch(error){
  if(error?.noFallback===true||wa(error,{jobId:n,scheduler:$e}))throw error;
  l.push({provider:m.provider,model:m.model,error});
 }
 continue;
}
'''

EDIT = r'''async function $es({prompt:e,refImageLocalPath:t,targetPath:r,jobId:n,deps:o,emit:i}){
 if(typeof o?.editImage==='function')return o.editImage({prompt:e,refImageLocalPath:t,targetPath:r,jobId:n});
 return Fo()?RYn({targetPath:r}):UGt({prompt:e,refImageLocalPath:t,targetPath:r,jobId:n,kieAvailable:!!lt('kieai',{pipelineId:'thumbnails'})?.apiKey,
  referenceUploads:{},emit:i,operation:'thumbnail-edit'});
}'''

TRANSPARENT = r'''async function xjt({prompt:e,model:t=c_,aspectRatio:r='16:9',variant:n='low',referenceImagePaths:o=[],referenceImageUrls:i=[],destPath:a,jobId:s=null,usageMeta:c={}}){
 const routes=FE(t,{referenceImagePaths:o,referenceImageUrls:i}).map(route=>({...route,model:RBn(route)})).filter(route=>route.model);
 if(!routes.length)throw new ke({code:'not_configured',provider:'image',message:'No configured route supports native transparency',noRetry:true});
 return x2.generate({prompt:Noe(e),model:routes[0].model,variant:n,aspectRatio:r,background:'transparent',outputFormat:'png',destPath:a,jobId:s,usageMeta:c,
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
    text = replace_once(text, '["openlux","surplus","fastgen","kieai","69labs"].includes(W.provider)', '["openlux","surplus","fastgen","kieai","69labs","openaiImages"].includes(W.provider)', 'image route dispatch')
    text = replace_once(text, 'usageMeta:Y});X?.model', 'usageMeta:Y,variant:n,background:i,outputFormat:a});X?.model', 'image output contract')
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

'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict'),path=require('node:path');
const {CALLBACKS}=require('../node/home-ocr.cjs');
const bundle=fs.readFileSync(process.argv[2]||'/app/server/dist/index.mjs','utf8');
for(const callback of CALLBACKS)assert.equal(bundle.split(callback).length-1,1,'Reviewed native OCR callback changed');
const nativeRoot=process.argv[3]||'/app/engines/siglip/app';
// The full reference copies (upstream code) stay out of the public export; there the SHA-256 list is the reference.
const hashes=JSON.parse(fs.readFileSync(path.join(__dirname,'home-ocr-native.sha256.json'),'utf8')).files;
const sha=t=>require('node:crypto').createHash('sha256').update(t,'utf8').digest('hex');
for(const file of ['ocr.py','image_io.py','schemas.py','concurrency.py']){
  const live=fs.readFileSync(path.join(nativeRoot,file),'utf8').replace(/\r\n/g,'\n');
  const copy=path.join(__dirname,'../home-ocr-worker/native/app',file);
  if(fs.existsSync(copy))assert.equal(live,fs.readFileSync(copy,'utf8').replace(/\r\n/g,'\n'),'Native OCR source changed: '+file);
  else assert.equal(sha(live),hashes[file],'Native OCR source changed: '+file);
}
console.log(JSON.stringify({homeOcrContract:'native-v1-20261029',callbacks:CALLBACKS.length,nativeFiles:4,ok:true}));

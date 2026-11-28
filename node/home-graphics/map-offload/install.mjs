import crypto from 'node:crypto';
export function patchGeomap(source,expectedSha256='c797ea83f24cdb1ab59ea9cc21afa5cba3d35ccfaabe5f6a9208caaccefd9250',hookPath){
  if(crypto.createHash('sha256').update(source).digest('hex')!==expectedSha256)throw Error('GeoMap source hash changed');
  const anchor='return renderCartograph({\n    params: parsed.data,';
  if(source.split(anchor).length!==2||!source.includes('renderRequestSchema.safeParse(candidate)')||source.includes('preprocessRenderParams'))throw Error('Validated Cartograph boundary changed');
  return `import { renderMapOffload } from ${JSON.stringify(hookPath)};\n`+source.replace(anchor,'return renderMapOffload(renderCartograph,{\n    params: parsed.data,');
}

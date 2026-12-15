import {execFile as blackExec} from 'node:child_process';
import {promisify as blackPromisify} from 'node:util';
import {tmpdir as blackTemp} from 'node:os';
const blackRun = blackPromisify(blackExec);

export function blackService(filePath, loaded) {
  const stats = {version:1, busy:0, done:0, failed:0,slowFit:1,slowDone:0,slowMiss:0};
  async function check(body,slow=false) {
    const {size,sha256,factor,duration} = body || {};
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
        !Number.isSafeInteger(size) || size < 1 || size > 16*1024*1024 ||
        Object.keys(body).length !== (slow?4:2)) return {state:'invalid'};
    if(slow && (typeof factor!=='string'||!/^1\.\d{4}$/.test(factor)||!(Number(factor)>1&&Number(factor)<=1.7)
      ||typeof duration!=='string'||!/^\d{1,2}\.\d{3}$/.test(duration)||!(Number(duration)>=.1&&Number(duration)<=60)))return {state:'invalid'};
    if (stats.busy >= 2 || loaded()) return {state:'busy'};
    stats.busy++;
    try {
      const src = filePath(sha256);
      const st = await fsp.lstat(src);
      if (!st.isFile() || st.size !== size) return {state:'missing'};
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(src)) hash.update(chunk);
      if (hash.digest('hex') !== sha256) return {state:'mismatch'};
      if(slow){
        const dir=await fsp.mkdtemp(blackTemp()+'/vf-slow-');
        try{
          const target=dir+'/render.mp4';
          await blackRun('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-xerror','-threads','1',
            '-filter_threads','1','-protocol_whitelist','file','-f','mov','-enable_drefs','0','-i',src,
            '-vf','setpts='+factor+'*PTS','-fps_mode','cfr','-an','-t',duration,
            '-c:v','libx264','-preset','veryfast','-crf','16','-pix_fmt','yuv420p',
            '-threads','1','-fs','16777216',target],{timeout:60000,killSignal:'SIGKILL',maxBuffer:65536});
          const {size}=await fsp.stat(target);
          if(!size||size>=16777216){stats.slowMiss++;return {state:'size'};}
          const data=await fsp.readFile(target);
          stats.slowDone++;
          return {state:'done',data,digest:crypto.createHash('sha256').update(data).digest('hex')};
        }finally{await fsp.rm(dir,{recursive:true,force:true});}
      }
      const {stdout,stderr} = await blackRun('ffmpeg', ['-nostdin','-hide_banner','-loglevel','info',
        '-nostats','-xerror','-threads','1','-filter_threads','1','-protocol_whitelist','file',
        '-f','mov','-enable_drefs','0','-i',src,'-an','-vf','blackdetect=d=0.08:pix_th=0.1',
        '-progress','pipe:1','-f','null','-'], {timeout:30000,killSignal:'SIGKILL',maxBuffer:262144});
      const frames = Number([...stdout.matchAll(/^frame=(\d+)\s*$/gm)].at(-1)?.[1]);
      if (!(frames>0) || !stdout.trimEnd().endsWith('progress=end') || /corrupt|Error while decoding/i.test(stderr))
        throw Error('decode');
      const runs=[];
      for (const line of stderr.split(/\r?\n/)) {
        if (!/black_start|black_end/.test(line)) continue;
        const m = /^\[(?:Parsed_)?blackdetect(?:_\d+)? @ [a-fA-F0-9x]+\]\s+black_start:(-?[\d.]+) black_end:([\d.]+) black_duration:[\d.]+\s*$/.exec(line);
        if (!m || runs.length>=128) throw Error('uncertain');
        runs.push(m.slice(1));
      }
      stats.done++;
      return {state:'done',version:1,frames,sha256,runs};
    } catch {if(slow)stats.slowMiss++;else stats.failed++;return {state:'inconclusive'};}
    finally {stats.busy--;}
  }
  return {check,stats};
}

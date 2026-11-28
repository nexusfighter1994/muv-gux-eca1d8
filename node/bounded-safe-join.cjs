'use strict';
const fs = require('node:fs');
const path = require('node:path');

const entries = 'stream=index,codec_type,codec_name,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate,time_base,start_time,duration,nb_frames,sample_rate,channels,channel_layout:format=duration,size,start_time';
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const video = info => info.streams?.find(s => s.codec_type === 'video');
const audio = info => info.streams?.find(s => s.codec_type === 'audio');
const rate = value => { const [n, d = 1] = String(value).split('/').map(Number); return n / d; };
const span = info => Math.max(number(info.format?.duration), number(video(info)?.duration), number(audio(info)?.duration));
const quote = file => "file '" + file.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
function checkAbort(signal) { signal?.throwIfAborted(); }

// 24.11.2026 (owner: "Kannst das fixen das das nicht mehr passiert?"): ba06a8e7 had one chunk composed on the RunPod
// pod (H.264 Main among 194 High chunks). The copy check failed with video_signature_mismatch and the fallback below
// re-encoded all 195 chunks one by one (~1/min, ~3.3 h). Now only the chunks whose video contract differs from the
// clear majority are re-encoded (video only, frames and audio kept as they are); the copy join and its full
// validation then run as before. Anything unexpected falls back to the full bounded normalization.
const SIGNATURE_FIELDS = ['codec', 'profile', 'pix_fmt', 'width', 'height', 'fps', 'time_base'];
const PROFILE_ARG = { High: 'high', Main: 'main' };
function reduced(value) {
  const m = /^(\d+)\/(\d+)$/.exec(String(value ?? ''));
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  if (!(a > 0 && b > 0)) return null;
  let x = a, y = b;
  while (y) [x, y] = [y, x % y];
  return `${a / x}/${b / x}`;
}
function videoSignature(info) {
  const v = video(info);
  if (!v) return null;
  return JSON.stringify([v.codec_name || null, v.profile || null, v.pix_fmt || null, number(v.width), number(v.height),
    reduced(v.r_frame_rate), reduced(v.time_base)]);
}
function differingFields(a, b) {
  const x = JSON.parse(a), y = JSON.parse(b);
  return SIGNATURE_FIELDS.filter((_, k) => x[k] !== y[k]);
}

function createSafeJoin({ probe, run, validateCopy }) {
  async function inspect(file, signal) {
    checkAbort(signal);
    const result = await probe(['-v', 'error', '-show_entries', entries, '-of', 'json', file], { signal, timeoutMs: 60000 });
    if (result?.code && result.code !== 0) throw Error('Safe join: media probe failed');
    const info = JSON.parse(typeof result === 'string' ? result : result.stdout);
    if (!video(info) || !(number(video(info).duration) > 0)) throw Error('Safe join: missing video or duration');
    return info;
  }
  // Re-encodes only the chunks whose video contract differs from the clear majority. Returns null when there is
  // nothing to do or when it cannot be done safely (then the caller keeps the original chunks).
  async function conformMinority({ chunkPaths, inputInfo, work, execute, signal, emit }) {
    const signatures = inputInfo.map(videoSignature);
    if (signatures.some(s => !s)) return null;
    const counts = new Map();
    for (const s of signatures) counts.set(s, (counts.get(s) || 0) + 1);
    if (counts.size < 2) return null;
    const [majority, majorityCount] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (majorityCount * 2 <= signatures.length) return null;
    const [codec, profile, pixFmt, width, height, fps, timeBase] = JSON.parse(majority);
    const [tbNum, tbDen] = String(timeBase).split('/').map(Number);
    if (codec !== 'h264' || !PROFILE_ARG[profile] || !pixFmt || !(width > 0) || !(height > 0) || !fps || tbNum !== 1 || !(tbDen > 0)) return null;
    const odd = signatures.map((s, i) => (s === majority ? -1 : i)).filter(i => i >= 0);
    const fields = [...new Set(odd.flatMap(i => differingFields(signatures[i], majority)))];
    emit({ level: 'warn', step: 'finalAssembly',
      message: `Safe join: ${odd.length} of ${chunkPaths.length} chunk(s) differ from the others (${fields.join(', ')}) - re-encoding only those to match.`,
      data: { chunks: odd.map(i => i + 1), fields } });
    const frequency = rate(fps), gop = String(Math.max(1, Math.round(frequency * 2)));
    const paths = [...chunkPaths], info = [...inputInfo];
    for (const i of odd) {
      checkAbort(signal);
      const source = video(inputInfo[i]), duration = number(source.duration), file = path.join(work, 'conformed-' + i + '.mp4');
      const videoFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=${pixFmt}`;
      await execute(['-i', chunkPaths[i], '-map', '0:v:0', ...(audio(inputInfo[i]) ? ['-map', '0:a:0'] : []), '-vf', videoFilter,
        '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-profile:v', PROFILE_ARG[profile], '-pix_fmt', pixFmt,
        '-fps_mode', 'passthrough', '-video_track_timescale', String(tbDen), '-g', gop, '-keyint_min', gop, '-sc_threshold', '0',
        '-c:a', 'copy', '-movflags', '+faststart', file],
      { signal, timeoutMs: Math.max(1800000, Math.ceil(duration * 2500)) });
      const out = await inspect(file, signal), v = video(out);
      if (videoSignature(out) !== majority || number(v.nb_frames) !== number(source.nb_frames) ||
          Math.abs(number(v.duration) - duration) > 1 / frequency + 0.001 || JSON.stringify(audio(out)?.codec_name || null) !== JSON.stringify(audio(inputInfo[i])?.codec_name || null)) {
        emit({ level: 'warn', step: 'finalAssembly', message: `Safe join: re-encoded chunk ${i + 1} did not match; using bounded normalization.` });
        return null;
      }
      paths[i] = file; info[i] = out;
    }
    return { paths, info, conformed: odd.length };
  }
  async function verifiedCopy({ chunkPaths, targetPath, signal, emit = () => {} }) {
    if (!chunkPaths?.length) throw Error('Safe join: no chunks');
    checkAbort(signal);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const work = fs.mkdtempSync(path.join(path.dirname(targetPath), '.vf-safe-join-'));
    const execute = arguments[0].run || run;
    const inputInfo = [];
    try {
      for (const file of chunkPaths) inputInfo.push(await inspect(file, signal));
      const duration = inputInfo.reduce((sum, info) => sum + span(info), 0);
      const candidate = path.join(work, 'copy.mp4'), manifest = path.join(work, 'copy.txt');
      let joinPaths = chunkPaths, joinInfo = inputInfo, conformedCount = 0;
      try {
        const conformed = await conformMinority({ chunkPaths, inputInfo, work, execute, signal, emit });
        if (conformed) { joinPaths = conformed.paths; joinInfo = conformed.info; conformedCount = conformed.conformed; }
      } catch (error) {
        checkAbort(signal);
        if (error?.name === 'AbortError') throw error;
        emit({ level: 'warn', step: 'finalAssembly', message: 'Safe join: re-encoding the differing chunks failed; using bounded normalization.' });
      }
      fs.writeFileSync(manifest, joinPaths.map(quote).join('\n'));
      // The validator checks stream contracts and exact frame preservation, not only duration.
      try {
        await execute(['-f', 'concat', '-safe', '0', '-i', manifest, '-c', 'copy', '-movflags', '+faststart', candidate],
          { signal, timeoutMs: Math.max(600000, Math.ceil(duration * 200)) });
        const outputInfo = await inspect(candidate, signal), proof = validateCopy(joinInfo, outputInfo);
        if (proof.ok) {
          checkAbort(signal); fs.renameSync(candidate, targetPath);
          return { method: conformedCount ? 'copy-verified-conformed' : 'copy-verified', conformedChunks: conformedCount,
            durationSec: number(video(outputInfo).duration), frameCount: number(video(outputInfo).nb_frames) };
        }
        emit({ level: 'warn', step: 'finalAssembly', message: 'Safe join: copy integrity requires bounded normalization.', data: { reason: proof.reason } });
      } catch (error) {
        checkAbort(signal);
        if (error?.name === 'AbortError') throw error;
        emit({ level: 'warn', step: 'finalAssembly', message: 'Safe join: packet-copy failed; using bounded normalization.' });
      }
      const reference = video(inputInfo[0]), fps = reference.r_frame_rate || reference.avg_frame_rate;
      const frequency = rate(fps), width = number(reference.width), height = number(reference.height);
      if (!(frequency > 0 && width > 0 && height > 0)) throw Error('Safe join: invalid reference contract');
      const gop = String(Math.max(1, Math.round(frequency * 2))), normalized = [], normalizedInfo = [];
      for (let i = 0; i < chunkPaths.length; i++) {
        checkAbort(signal);
        const file = path.join(work, 'normalized-' + i + '.mov'), inputDuration = number(video(inputInfo[i]).duration);
        const videoFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},format=yuv420p,setpts=PTS-STARTPTS[v]`;
        // AAC timestamp rounding must not shorten the normalized PCM sample sequence.
        const audioSamples = Math.round(inputDuration * 48000);
        const audioFilter = `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=end_sample=${audioSamples},asetpts=N/SR/TB[a]`;
        const filters = `[0:v:0]${videoFilter};` + (audio(inputInfo[i]) ? `[0:a:0]${audioFilter}` : `anullsrc=r=48000:cl=stereo,atrim=end_sample=${audioSamples},asetpts=N/SR/TB[a]`);
        emit({ step: 'finalAssembly', message: `Safe join: normalizing chunk ${i + 1}/${chunkPaths.length} (one decoder).` });
        // PCM avoids one AAC priming delay per chunk. AAC is encoded exactly once in the final join.
        await execute(['-i', chunkPaths[i], '-filter_complex', filters, '-map', '[v]', '-map', '[a]',
          '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-r', fps,
          '-g', gop, '-keyint_min', gop, '-sc_threshold', '0', '-flags', '+cgop', '-color_range', 'tv',
          '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
          '-c:a', 'pcm_s24le', '-ar', '48000', '-ac', '2', file],
        { signal, timeoutMs: Math.max(1800000, Math.ceil(inputDuration * 2500)) });
        const info = await inspect(file, signal), v = video(info), a = audio(info);
        if (v.codec_name !== 'h264' || v.profile !== 'High' || v.pix_fmt !== 'yuv420p' || v.width !== width || v.height !== height ||
            !(number(v.nb_frames) > 0) || Math.abs(number(v.duration) - inputDuration) > 1 / frequency + 0.001 ||
            a?.codec_name !== 'pcm_s24le' || Math.abs(number(a.duration) - inputDuration) > 0.001) {
          throw Error('Safe join: normalized chunk failed stream/frame/duration validation');
        }
        normalized.push(file); normalizedInfo.push(info);
      }
      const finalList = path.join(work, 'normalized.txt'), assembled = path.join(work, 'assembled.mp4');
      fs.writeFileSync(finalList, normalized.map(quote).join('\n'));
      await execute(['-f', 'concat', '-safe', '0', '-i', finalList, '-map', '0:v:0', '-map', '0:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', assembled],
      { signal, timeoutMs: Math.max(1800000, Math.ceil(duration * 2500)) });
      const finalInfo = await inspect(assembled, signal), finalVideo = video(finalInfo), finalAudio = audio(finalInfo);
      const expectedFrames = normalizedInfo.reduce((sum, info) => sum + number(video(info).nb_frames), 0);
      const expectedDuration = normalizedInfo.reduce((sum, info) => sum + span(info), 0);
      if (number(finalVideo.nb_frames) !== expectedFrames || finalVideo.codec_name !== 'h264' || finalVideo.profile !== 'High' ||
          finalVideo.width !== width || finalVideo.height !== height || finalVideo.pix_fmt !== 'yuv420p' ||
          finalAudio?.codec_name !== 'aac' || Math.abs(span(finalInfo) - expectedDuration) > Math.max(0.1, 2 / frequency) ||
          Math.abs(number(finalAudio.duration) - expectedDuration) > Math.max(0.1, 2 / frequency)) {
        throw Error('Safe join: bounded output failed frame/stream/duration validation');
      }
      checkAbort(signal); fs.renameSync(assembled, targetPath);
      return { method: 'bounded-reencode', durationSec: number(finalVideo.duration), frameCount: expectedFrames, maxDecoders: 1 };
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
  return verifiedCopy;
}

module.exports = { createSafeJoin, entries };

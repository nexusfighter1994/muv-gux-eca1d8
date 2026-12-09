// Integration check on the Home PC: the pinned alpha worker (execute + verify) with a stand-in render that delivers a
// REAL oversized ProRes 4444 result, once with and once without the shrink step.
//   node alpha-shrink-integration.mjs <release motion-offload dir> <sample.mov> [more samples]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import cp from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
const execFile = promisify(cp.execFile);
try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
const [motionDir, ...samples] = process.argv.slice(2);
const M = await import(new URL('./alpha-shrink-worker.mjs', import.meta.url));
const alpha = await import(pathToFileURL(path.join(motionDir, 'alpha-worker.mjs')));
const config = JSON.parse(await fs.readFile(path.join(motionDir, 'runtime.json'), 'utf8'));
for (const sample of samples) {
  const probe = JSON.parse((await execFile(config.ffprobe, ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', sample])).stdout).streams[0];
  const frames = Number(probe.nb_read_frames);
  const payload = () => ({version: 1, id: crypto.randomBytes(16).toString('hex'), contract: config.contract, kind: alpha.KIND, format: 'mov',
    compositionHtml: '<!doctype html><div data-duration="1">test</div>', renderOnlyHtml: '', assets: [], fps: 24, resolution: '1920x1080',
    workers: 1, sourceWorkers: 1, quality: 'standard', duration: frames / 24, timeoutMs: 600000});
  const stand = shrink => async (options) => {
    await fs.copyFile(sample, options.targetPath);
    await fs.mkdir(path.join(options.workDir, '.debug'), {recursive: true});
    await fs.writeFile(path.join(options.workDir, '.debug', 'perf-summary.json'), JSON.stringify({observability: {capture: {browserGpuMode: 'software'}}}));
    if (shrink) stand.outcome = await M.shrinkIfOversized(options.targetPath, {ffmpeg: config.ffmpeg, limitBytes: alpha.MAX_OUTPUT, targetBytes: 116 * 1024 * 1024, frames, signal: options.signal});
    return {videoPath: options.targetPath};
  };
  const size = (await fs.stat(sample)).size;
  let without;
  try { await alpha.execute(payload(), config, {renderNative: stand(false)}); without = 'ACCEPTED (unexpected)'; }
  catch (error) { without = 'refused: ' + error.message; }
  const started = Date.now();
  const p = payload();
  const result = await alpha.execute(p, config, {renderNative: stand(true)});
  const bytes = Buffer.from(result.data, 'base64');
  const checks = {idAndContract: result.id === p.id && result.contract === config.contract && result.kind === alpha.KIND && result.format === 'mov',
    backend: result.backend, sha256: crypto.createHash('sha256').update(bytes).digest('hex') === result.sha256,
    underLimit: bytes.length <= alpha.MAX_OUTPUT, probe: result.probe && `${result.probe.codec} ${result.probe.profile} ${result.probe.pixFmt} ${result.probe.frames}f ${result.probe.timeBase}`,
    alphaRange: result.probe && result.probe.alpha && [result.probe.alpha.min, result.probe.alpha.max],
    responseMb: Math.round(Buffer.byteLength(JSON.stringify(result)) / 1048576)};
  console.log(JSON.stringify({sample: path.basename(sample), sizeMb: Math.round(size / 1048576), frames, withoutShrink: without,
    withShrink: {afterMb: Math.round(bytes.length / 1048576), passes: stand.outcome && stand.outcome.passes, shrinkMs: stand.outcome && stand.outcome.ms, totalMs: Date.now() - started}, checks}));
}

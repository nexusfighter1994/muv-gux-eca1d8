// build-release.mjs (2026-12-15): assembles a frozen Home graphics release (motion, map and scene offload) on the
// Windows Home PC. The FFmpeg worker only enables /motion, /map and the Home scene path when start.ps1 finds such a
// release (pointer <ffmpeg worker>/runtime/graphics-release.json); without it every request answers 503 graphics_offline.
//
// node build-release.mjs --out E:/VidForgeHomeBoost/graphics-releases/<name>
//   --bin <dir with node.exe, ffmpeg.exe, ffprobe.exe>      (versions in README.md)
//   --chrome <Chrome for Testing win64 folder with chrome.exe>
//   --frameshift <copy of /app/render/frameshift from YOUR VidForge container>
//   --geomap <copy of /app/render/geomap from YOUR VidForge container>
//   --fflow-scenes <copy of /app/engines/fflow/src/core/scenes.py from YOUR container>
//   --fflow-camera <copy of /app/engines/fflow/src/core/camera_path.py from YOUR container>
//   --python <python.exe of the camera venv (camera-requirements.txt)>
//   [--node-modules npm (default) | --node-modules-from <existing release>]
//   [--camera-ffmpeg <ffmpeg.exe for the scene path, default bin/ffmpeg.exe>]
//   [--blob-root <FFmpeg worker blob dir, default <root>/vf-speed-20261002/ffmpeg/runtime/blobs>]
//   [--activate <FFmpeg worker dir>]   writes the pointer; restart the worker afterwards
// Nothing is downloaded here except npm packages (npm ci, pinned by the package-lock files in overlay/).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  if (!key.startsWith('--') || process.argv[i + 1] === undefined) throw Error('expected --name value pairs, got ' + key);
  args[key.slice(2)] = process.argv[i + 1];
}
const need = key => { if (!args[key]) throw Error('--' + key + ' is required'); return path.resolve(args[key]); };
const step = message => console.log('[build] ' + message);
const fwd = p => p.split(path.sep).join('/');
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const isCache = p => p.split(/[\\/]/).includes('__pycache__') || /\.py[co]$/i.test(p);
const copyDir = (src, dst, skip = () => false) => {
  if (!fs.statSync(src).isDirectory()) throw Error('not a folder: ' + src);
  fs.cpSync(src, dst, {recursive: true, errorOnExist: true, force: false, filter: p => !skip(p)});
};

const out = need('out');
if (path.basename(path.dirname(out)).toLowerCase() !== 'graphics-releases') throw Error('--out must be <root>/graphics-releases/<name>');
if (!fwd(out).toLowerCase().startsWith('e:/vidforgehomeboost/graphics-releases/'))
  console.warn('[build] WARNING: start.ps1 only accepts releases under E:\\VidForgeHomeBoost\\graphics-releases\\ (see README: subst E:)');
if (fs.existsSync(out)) throw Error('release already exists: ' + out);
const inputs = {bin: need('bin'), chrome: need('chrome'), frameshift: need('frameshift'), geomap: need('geomap'), python: need('python'),
  scenes: need('fflow-scenes'), camera: need('fflow-camera')};
for (const key of ['scenes', 'camera']) if (!fs.existsSync(inputs[key])) throw Error('--fflow-' + key + ' not found');
for (const f of ['node.exe', 'ffmpeg.exe', 'ffprobe.exe']) if (!fs.existsSync(path.join(inputs.bin, f))) throw Error('--bin lacks ' + f);
if (!fs.existsSync(path.join(inputs.chrome, 'chrome.exe'))) throw Error('--chrome lacks chrome.exe');
if (!fs.existsSync(path.join(inputs.frameshift, 'lib/render.js'))) throw Error('--frameshift lacks lib/render.js (copy /app/render/frameshift)');
if (!fs.existsSync(path.join(inputs.geomap, 'src/cartograph/render.js'))) throw Error('--geomap lacks src/cartograph/render.js (copy /app/render/geomap)');
if (!fs.existsSync(inputs.python)) throw Error('--python not found');

step('our code (overlay)');
copyDir(path.join(here, 'overlay'), out, isCache);
step('binaries');
fs.mkdirSync(path.join(out, 'bin'));
for (const f of ['node.exe', 'ffmpeg.exe', 'ffprobe.exe']) fs.copyFileSync(path.join(inputs.bin, f), path.join(out, 'bin', f));
step('browser');
copyDir(inputs.chrome, path.join(out, 'browser'), p => path.basename(p) === 'debug.log');
const noModules = p => p.split(/[\\/]/).includes('node_modules') || isCache(p);
step('VidForge engines from your container');
copyDir(inputs.frameshift, path.join(out, 'motion-offload/runtime/frameshift'), noModules);
copyDir(inputs.geomap, path.join(out, 'map-runtime/cartograph-gpu'), noModules);

// npm packages: public registry, exact versions from the lock files (motion: hyperframes, linkedom, sharp;
// map: @napi-rs/canvas, d3-*, skia-canvas). Temporary package files are removed again.
for (const [dir, lock] of [['motion-offload/runtime', 'motion-offload/package-lock.json'], ['map-runtime', 'map-runtime/package-lock.json']]) {
  const target = path.join(out, dir);
  if (args['node-modules-from']) {
    step('node_modules copied for ' + dir);
    copyDir(path.join(path.resolve(args['node-modules-from']), dir, 'node_modules'), path.join(target, 'node_modules'));
    continue;
  }
  if ((args['node-modules'] || 'npm') !== 'npm') throw Error('--node-modules must be npm (or use --node-modules-from)');
  step('npm ci in ' + dir);
  const lockData = JSON.parse(fs.readFileSync(path.join(out, lock), 'utf8'));
  const root = lockData.packages[''];
  const temp = [];
  const pkg = path.join(target, 'package.json');
  if (!fs.existsSync(pkg)) { fs.writeFileSync(pkg, JSON.stringify({name: root.name, version: root.version, private: true, dependencies: root.dependencies}, null, 2)); temp.push(pkg); }
  const lockTarget = path.join(target, 'package-lock.json');
  if (!fs.existsSync(lockTarget)) { fs.copyFileSync(path.join(out, lock), lockTarget); temp.push(lockTarget); }
  try {
    execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], {cwd: target, stdio: 'inherit', shell: process.platform === 'win32'});
  } finally { for (const f of temp) fs.rmSync(f); }
}

step('native camera + scene files from your FFlow (pinned)');
execFileSync(inputs.python, [path.join(here, 'make-native-camera.py'), inputs.scenes, inputs.camera, path.join(out, 'native-camera')], {stdio: 'inherit'});

step('manifests');
const generated = new Set(['runtime.json', 'release.json', 'map-runtime.json', 'motion-offload/runtime.json', 'map-offload/runtime.json']);
const files = {};
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    const rel = fwd(path.relative(out, full));
    if (isCache(full) || rel === 'native-camera' || rel.startsWith('native-camera/')) continue;
    if (entry.isSymbolicLink()) throw Error('link in release: ' + rel);
    if (entry.isDirectory()) walk(full);
    else if (!generated.has(rel)) files[fwd(full)] = sha(full);
  }
})(out);
const contract = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex');
const at = rel => fwd(path.join(out, rel));
const motion = {
  contract, files, node: at('bin/node.exe'), ffmpeg: at('bin/ffmpeg.exe'), ffprobe: at('bin/ffprobe.exe'),
  renderModule: at('motion-offload/runtime/frameshift/lib/render.js'),
  cli: at('motion-offload/runtime/node_modules/hyperframes/bin/hyperframes.mjs'),
  browser: at('browser/chrome.exe'), kinds: ['frameshift-alpha-v1'], maxOutputBytes: 134217728, maxResponseBytes: 184549376,
};
for (const key of ['node', 'ffmpeg', 'ffprobe', 'renderModule', 'cli', 'browser']) if (!fs.existsSync(motion[key])) throw Error('missing ' + key + ': ' + motion[key]);
const map = {contract: 'vf27-cartograph-vulkan-v1', files, node: motion.node};
const write = (rel, value) => fs.writeFileSync(path.join(out, rel), JSON.stringify(value, null, 2));
write('motion-offload/runtime.json', motion);
write('runtime.json', motion);
write('map-offload/runtime.json', map);
write('map-runtime.json', map);
write('release.json', {version: 2, contract, base: 'build-release.mjs', files, change: 'built from home-graphics-release/overlay'});
const cameraFiles = {};
for (const name of fs.readdirSync(path.join(out, 'native-camera'))) {
  const full = path.join(out, 'native-camera', name);
  if (name !== 'runtime.json' && fs.statSync(full).isFile() && !isCache(full)) cameraFiles[fwd(full)] = sha(full);
}
const homeRoot = path.dirname(path.dirname(out));
write('native-camera/runtime.json', {
  contract: 'vf27-cartograph-vulkan-v1', python: fwd(inputs.python),
  ffmpeg: fwd(args['camera-ffmpeg'] ? path.resolve(args['camera-ffmpeg']) : path.join(out, 'bin/ffmpeg.exe')),
  ffprobe: at('bin/ffprobe.exe'), files: cameraFiles,
  blobRoot: fwd(args['blob-root'] ? path.resolve(args['blob-root']) : path.join(homeRoot, 'vf-speed-20261002/ffmpeg/runtime/blobs')),
  sceneContracts: [contract],
});

if (args.activate) {
  const pointer = path.join(path.resolve(args.activate), 'runtime', 'graphics-release.json');
  fs.mkdirSync(path.dirname(pointer), {recursive: true});
  fs.writeFileSync(pointer, JSON.stringify({activatedAt: new Date().toISOString(), root: fwd(out)}, null, 2));
  step('activated: ' + pointer + ' (restart the FFmpeg worker)');
}
console.log(JSON.stringify({release: fwd(out), contract, pinnedFiles: Object.keys(files).length, cameraFiles: Object.keys(cameraFiles).length}));

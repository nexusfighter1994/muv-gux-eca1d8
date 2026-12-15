# Home graphics release (motion, map and scene offload on the Home PC)

The Home FFmpeg worker only serves `/motion/*` and `/map/*`, and the Home scene path, when `start.ps1` finds a
**frozen graphics release**. Without one, `VF_GRAPHICS_ROOT` stays unset, those requests answer
`503 graphics_offline`, and every scene and animation sent to the PC waits, fails, and falls back to the server.
That is the most likely reason why a "Full Power" Home PC is slower than "Work Mode".

`start.ps1` (in `home-boost/ffmpeg/`, live copy `vf-speed-20261002/ffmpeg/`) sets `VF_GRAPHICS_ROOT` only if:
1. `<ffmpeg worker>/runtime/graphics-release.json` exists (`{"root": "..."}`),
2. the root is under `E:\VidForgeHomeBoost\graphics-releases\`,
3. `<root>/motion-offload/runtime.json` exists.

Our live release is `graphics-releases/20261019-quarantine-g12` (987 MB). This folder rebuilds it.
Test on 2026-12-15 (inputs taken from g12 and our FFlow, offline): `build-release.mjs` produced 7,651 files plus the 6 native
camera files, all with sha256 identical to g12, and every manifest field identical apart from the release path. The only
files missing were the 4 that are left out on purpose (see Notes).

## What is in here

| Path | What |
|---|---|
| `overlay/` | our code, exactly as frozen in g12 (41 files): motion offload, map offload, map runtime adapters, shared graphics bootstrap, native camera + scene workers (incl. the GPU decode stream), worker clones, tests |
| `build-release.mjs` | assembles a release folder, writes all manifests (sha256 of every file + contract), optionally the pointer |
| `make-native-camera.py` | builds `native-camera/scenes_native.py` + `camera_native.py` from your FFlow files (called by the build) |
| `camera-requirements.txt` | Python packages of the camera/scene venv (pip freeze of ours) |

Not in git (get them yourself, versions below): Chrome for Testing, `node.exe`, `ffmpeg.exe`/`ffprobe.exe`,
npm packages (installed by `npm ci` from the lock files), and two VidForge engines from **your own** VidForge container.

## Components and versions we run

| Component | Version | Where it goes | sha256 of ours |
|---|---|---|---|
| Node.js (`node.exe`, win-x64) | v22.18.0 | `bin/node.exe` | `c22d1c59a1f767a1ed0178445a027f2257d318c55430fc819d48f269586822b7` |
| FFmpeg (gyan.dev full build) | 9.0.1 | `bin/ffmpeg.exe` | `cf6b46df53d3672e86af7662358bbd2b21c90cc78c133f3f81f46e63acc387b3` |
| FFprobe (same build) | 9.0.1 | `bin/ffprobe.exe` | `0c49675a5f3098b881b1508368deb22e23d22fe56fa7a197df1b98c4e5ea79bf` |
| Chrome for Testing (win64) | 151.0.7922.34 | `browser/` (whole folder) | `chrome.exe`: `409805a16d6416087e6b2f778df1cf8f7bbb267d6b99f6b5bb0a618eace234f2` |
| npm (motion) | hyperframes 0.7.90, linkedom 0.18.12, sharp 0.35.3 | `motion-offload/runtime/node_modules` | pinned by `overlay/motion-offload/package-lock.json` |
| npm (map) | @napi-rs/canvas 1.0.8, d3-array 2.12.1, d3-geo 2.0.2, internmap 1.0.1, skia-canvas 3.0.8 | `map-runtime/node_modules` | pinned by `overlay/map-runtime/package-lock.json` |
| VidForge `@vidforge/frameshift` | from your image | `motion-offload/runtime/frameshift` | container `/app/render/frameshift` |
| VidForge `@vidforge/geomap` | from your image | `map-runtime/cartograph-gpu` | container `/app/render/geomap` |
| FFlow scene module | sha256 `4b047b178e6508561bb3ac13ec6abcde8a24c9e07d7076fa3450b4d46db6fc55` | `native-camera/scenes_native.py` (+ our lean patch) | container `/app/engines/fflow/src/core/scenes.py` |
| FFlow camera math | sha256 `260174a4753b2f470c7940404237ce902a749e28234a431322c132db4e2159bf` | `native-camera/camera_native.py` (extract) | container `/app/engines/fflow/src/core/camera_path.py` |
| Camera/scene venv | Python 3.13.14, scenedetect 0.7, opencv 5.0.0.93, numpy 2.5.1 | anywhere (`--python`) | `camera-requirements.txt` |

Other versions of Node, FFmpeg or Chrome will probably work, but they are not what we tested. The scene path
is quality-checked against these exact versions.

## Build

1. **Drive layout.** Everything assumes `E:\VidForgeHomeBoost` with the FFmpeg worker in
   `E:\VidForgeHomeBoost\vf-speed-20261002\ffmpeg` (see CLAUDE-SETUP.md section 5). Without a free `E:` drive,
   map a folder: `subst E: C:\VidForge` (re-run after reboot, or adapt the paths in `start.ps1`,
   `overlay/motion-offload/adapter.py`, the two `pc_ffmpeg_worker.*clone.py` and `shared-graphics-worker/bootstrap_test.py`).
2. **VidForge parts.** On the server:
   `docker cp <vidforge container>:/app/render/frameshift ./frameshift`,
   `docker cp <vidforge container>:/app/render/geomap ./geomap`,
   `docker cp <vidforge container>:/app/engines/fflow/src/core/scenes.py ./scenes.py`,
   `docker cp <vidforge container>:/app/engines/fflow/src/core/camera_path.py ./camera_path.py`,
   then copy all four to the PC. If our lean scene patch is already applied to your server's `scenes.py`, take the stock
   file (md5 `1ad0cbbef79210336d381e3fa261da78`) from your image instead.
3. **Binaries.** Put `node.exe`, `ffmpeg.exe`, `ffprobe.exe` in one folder, and unpack Chrome for Testing (win64) to another.
4. **Camera venv.** `py -3.13 -m venv E:\VidForgeHomeBoost\camera-runtime` then
   `E:\VidForgeHomeBoost\camera-runtime\Scripts\pip install -r camera-requirements.txt`.
5. **Build** (needs `npm` on PATH for the two `npm ci` runs):
   ```
   node build-release.mjs --out E:/VidForgeHomeBoost/graphics-releases/my-g1 --bin <bin folder> --chrome <chrome folder>
     --frameshift <frameshift folder> --geomap <geomap folder> --fflow-scenes <scenes.py> --fflow-camera <camera_path.py>
     --python E:/VidForgeHomeBoost/camera-runtime/Scripts/python.exe
     --activate E:/VidForgeHomeBoost/vf-speed-20261002/ffmpeg
   ```
   Without `--activate` nothing changes on the running worker. With it, the pointer file is written; restart the
   FFmpeg worker (`start-home-boost.ps1`). Releases are frozen: never edit one in place, build a new one and switch the pointer.
6. **Check.** `/motion/*` and `/map/*` must stop answering 503 `graphics_offline`. The server then routes Home scenes
   (`SCENE_SLOTS`, see CLAUDE-SETUP section 6) and Home motion renders to the PC.

## Notes

- `overlay/` holds the versions frozen in our release. Newer server-side copies of some of these files live in
  `node/home-graphics/`; the Home release must match the contract the server expects
  (`kinds: ["frameshift-alpha-v1"]`, map contract `vf27-cartograph-vulkan-v1`).
- Left out on purpose (VidForge code): `motion-offload/native-bundle.clone.mjs` (patched clone of the VidForge server
  bundle), `map-offload/geomap-index.patched.mjs`, and the two tests that read them (`motion-offload/binding.test.mjs`,
  `map-offload/qualification.test.mjs`). The running worker never loads any of them.
- Scene detection on the PC needs no WSL in this path (`native-camera/scenes_native.py`, lean scenes + GPU decode stream).
  The older WSL runner (`home-ffmpeg-worker/ffmpeg/pc_scene_runner.py` + FFlow's `scene/raw_detect.py`) is not needed.
- Our patchers (`motion-offload/install.mjs`, `map-offload/install.mjs`, `shared-graphics-worker/installer.py`) are pinned
  by sha256 to the exact source versions they were written for and refuse anything else. With another VidForge version,
  adapt their anchors instead of removing the checks.

# VidForge Custom Mods

**Setting this up with Claude?** Give it [CLAUDE-SETUP.md](CLAUDE-SETUP.md) first: what the
mods do, which secrets you create yourself (none are in this repository), install, runtime
knobs, recommended Compose env vars and production lessons (state **2026-11-28**).

Current server overlay: pinned to native VidForge **2026.12.08.13** (`Dockerfile` contract
`vf-custom-81-20261209`, see `RELEASE-20261209.md`). All server hotfixes and engine patches (through **2026-12-09**) are
modularized as idempotent installers (`*-install.py`), Node modules (`node/`), FFlow hooks
(`fflow/`), bin wrappers (`bin/`), and unit tests (`tests/`) so stock VidForge stays clean
across updates.

This repository contains the mod source, installers, tests and optional Home
worker integration helpers. It is not a Docker image download and does not
include production data, credentials, licenses or a preconfigured Home tunnel.
Use your own licensed upstream image and your own provider/worker configuration.

Highlights include:
- Independent Home rendering, NVENC GPU offload (`home-ffmpeg-worker/`, `node/home-gpu-cuts.cjs`) and Motion dispatch with counted server recovery.
- 2026-11-28 performance & stability overlay: SQLite turbo + search DB lock serialization (`node/vf-sqlite-turbo.cjs`, `search-db-lock-install.py`), VPS-local FFmpeg optimizer (`node/vf-ffmpeg-boost.cjs`, `bin/hf-ffmpeg-vps.sh`), ultrafast FX transition window encoding (`fxtransitions-ultrafast-install.py`), async `/proc` scan cache, warm Chromium probe pool, Tier-0 job priority & SigLIP/OCR decoupling.
- Final assembly stream compatibility, thumbnail identity/guard, and `/custom` controls.

The Dockerfile pins the reviewed stock base. Build-time checks fail on unknown
upstream changes; do not bypass them or build on an older custom image.
Five earlier custom patches are now supplied natively and remain retired.

See [the update gate](update-tools/README.md) for backup, verification and
rollback boundaries. No build command by itself authorizes a production restart.
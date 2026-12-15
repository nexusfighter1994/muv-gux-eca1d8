# PC SigLIP GPU Service

## Parent Integration

Apply to the parent's combined bundle, not the scratch bundle:

```powershell
node vf-speed-20261002/siglip/patch.cjs <combined-index.mjs>
powershell.exe -NoProfile -ExecutionPolicy Bypass -File <workspace>\vf-speed-20261002\siglip\start.ps1
```

`patch.cjs` needs `hook.js` alongside it. It is idempotent, asserts one exact native submit anchor and syntax-checks before replacing the given bundle. The native licensed-operation gate is preserved. No server deployment, jobs, providers, licenses, or parent files are modified by this assignment.

The launcher is idempotent, starts a hidden process, refuses an unknown listener, reads but never prints the shared token. `-Foreground` runs under a supervisor instead. Parent owns the recurring startup/tunnel tasks. Service logs are `service.stdout.log` and `service.stderr.log`.

Server runtime config: `/data/runtime/pc-boost.json`; shared token: `/data/runtime/pc-boost-token`. Overrides: `VF_PC_BOOST_CONFIG`, `VF_PC_BOOST_TOKEN_FILE`, `VF_PC_BOOST_SIGLIP_URL` (default `http://10.0.3.1:18194`). Parent's SSH tunnel binds the private Docker bridge, not WAN:

```text
-R 10.0.3.1:18194:127.0.0.1:18194
```

## Endpoint Contract

Listen: `127.0.0.1:18194`. All endpoints require `Authorization: Bearer <shared token>` from `../private/pc-boost-token.txt`.

- `GET /health`: `ready`, `model_loaded`, `model_id`, `model_revision`, `device`, `device_name`, `cuda_available`, `dtype`, measured `active_tasks`, `completed_gpu_tasks`, `failed_gpu_tasks`, GPU allocated/reserved/peak MiB and configured concurrency.
- `GET /config` and `PUT /config`: shared keys `enabled`, `cpuWorkers` 0..32, `gpuWorkers` 0..16, `siglipEnabled`, `siglipConcurrency` 1..8. Invalid fields/types rejected. Server runtime config is authoritative; hook synchronizes this before each request. Service availability starts enabled, but server offload still requires both runtime booleans true.
- `POST /rank`: `{query, candidates:[{id,image_base64,metadata}]}`. Returns `{status:"completed",results:[{id,score,rank,metadata,error:null}],failed_count:0,model_id,model_revision,processing_seconds}`. No async PC task ID is exposed. Partial/incomplete/nonfinite scores are rejected by the server hook.

The PC consumes original image bytes, never retrieves arbitrary image URLs/files. Node performs bounded downloads with native `br.authHeaders()` only for the exact configured FFlow origin and `/v1/download/` route. No JPEG recompression, resolution reduction, quantization or model substitution. Redirecting image sources fall back to native processing.

## Bounds and Fallback

At most one actual GPU inference executes, regardless of admission concurrency; one shared FP32 model and batch size one. Configured admission concurrency is1..8, GPU-lock wait capped10s. GPU allocator capped32% of6GB (about1.92GB); actual measured peak1464.3MiB and reserved1554MiB. Body <=64MiB, image <=20MiB/40million pixels, candidates <=200; inference120s. OOM/failure/busy yields503 and unchanged server fallback, not lower precision or fewer candidates.

Disabled/offline/wrong model/config errors/incomplete results revert to the original async `/embed` submission and polling on the SAME native task ID. No PC task ID can leak to native polling. User cancellation propagates, never starts fallback. Health/config1200ms; image transfer15s; whole PC route at most120s and reserves15s of original deadline. Timers cover response bodies, not just headers. Failure cooldown10s. A nearly expired (<20s) operation goes straight to the native path.

## Verified Evidence

- 18:08 follow-up: Node suite now11/11 PASS. Two real HTTP socket-drop cases after complete `/rank` acceptance, before response headers and mid-response JSON body, recover through the unchanged native `dIn` submit/poll branch in19ms/45ms. PC result is null, original candidate URL and licensed flag preserved, only the returned native task ID polled, and successful ranking returned without candidate error. Native engine replies are stubbed; no live PC shutdown or full-video failure test was performed. No implementation change or redeploy was needed.

- Production public weights pinned to `google/siglip2-base-patch16-384` revision `f775b65a79762255128c981547af89addcfe0f88`; production/local SHA256 both `ed72c0ace85020ae610fc817c2538b9cae5a477b012a50859c60af5b3ad30857`. Service uses complete `model-hub/` folder.
- Native GTX980Ti CUDA verified using PyTorch2.5.1+cu121. Same Transformers5.16.1 and Pillow11.3.0 as production. CPU production uses PyTorch2.12.0+cpu.
- `parity-result.json`: six synthetic PNGs x four queries =24 score comparisons, identical orders and zero six-decimal difference. CPU20.594s, GPU1.532s (13.44x inference benchmark, not end-to-end render speed).
- `production-parity-result.json`: actual unchanged production `app/model.py` CPU versus local GPU, same24 scores and orders, zero six-decimal difference. No job or DB use.
- `local-frame-parity-result.json`: three existing local real video-frame JPGs x four queries =12 comparisons, identical orders, largest rounded-score difference0.000001. This is measured numerical parity on those fixtures, not a guarantee for every future near-tied ranking.
- `http-result.json`: unauthenticated401, invalid configuration400, invalid input400, actual authenticated CUDA ranking completed, completed GPU count increased exactly one and active count returned to zero.
- Five Python unit tests and nine Node hook/integration tests pass, including a real stalled response body timeout at about1.23s, offline fallback, native-task affinity and license denial.

```powershell
& ./vf-speed-20261002/siglip/.venv/Scripts/python.exe -m unittest discover -s vf-speed-20261002/siglip -p test_service.py
node --test vf-speed-20261002/siglip/hook.test.cjs
& ./vf-speed-20261002/siglip/.venv/Scripts/python.exe ./vf-speed-20261002/siglip/verify_http.py
```

Node integration tests use `index.test.mjs`, the isolated scratch bundle already generated by patch.cjs. Never deploy that scratch bundle independently of the parent's changes.

Docker was not restarted: WSL was stopped and the existing AF compose has auto-restart policies, risking canceled work. Native CUDA needs no Docker. The production-frame download was blocked by auto-review; testing switched to synthetic and already-local frames without bypassing that restriction. Parent owns consolidated Brain writeback after deployment; the durable facts are collected here.

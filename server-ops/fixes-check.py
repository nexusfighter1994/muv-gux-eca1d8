#!/usr/bin/env python3
"""fixes-check.py (2026-12-15, owner: "Schau das unsere fixes einen neustart immer ueberleben sonst drehen wir uns im
kreis"): are all our fixes present in the running API, in its bundle and on disk?

A fix can get lost in three ways: it was only put into the running process (gone after the next API start), it was
only patched into the bundle of the running container (gone after the next image build), or the container file and
the build source drifted apart. This compares the live state with a baseline and prints ONE line:
  FIXES ok: ...            everything of the baseline is there
  FIX FEHLT: ...           what is missing (hook names, bundle markers, drifting module files)
night15.py puts a "FIX FEHLT" line into its warnings, so the 2-hour round reports it.

  fixes-check.py              check
  fixes-check.py --baseline   write the baseline from the current live state (after adding or removing a fix)
Read-only except: it re-installs the API monitor (rp/apimon-install.js, a plain evaluate) when it is missing.
"""
import base64, json, os, re, subprocess, sys, time
W = "/opt/aufsetzen/claude-watch"; C = "aufsetzen-vidforge"; BASE = W + "/fixes-baseline.json"; SRC = "/opt/aufsetzen/vf-custom/node"
# handles that exist only for a test or a diagnosis, or that code creates on first use: never required
OPTIONAL = {"__vfQueueFullStop", "__vfTokenrouterPause", "__vfAnyTrace", "__vfApiMon", "__vfAnyUnpin", "__vfSqlSweep", "__vfHomeSiglip503Retry", "__vfMattePrimary", "__vfRunpodOffers", "__vfDispatchLimitBefore", "__vfBlackCap"}
JS = r"""(() => { const G = globalThis; const names = Object.keys(G).filter(k => /^__vf/.test(k)).sort();
  const relay = AbortSignal.any && AbortSignal.any.__vfAnyRelay; const boot = G.__vfBootHotInstalls || {};
  const checks = { openaiImagesOnly: !!(G.__vfOpenAIImagesOnly && (() => { let f = G.fetch; for (let i = 0; f && i < 12; i++) { if (f.__vfOpenAIImagesOnly) return true; f = f.original; } return false; })()), unpin: !!(G.__vfAnyUnpin || (relay && relay.stats && 'unpinned' in relay.stats)),
    laneRelease: !!G.__vfLaneRelease, homeImageShare: !!G.__vfHomeImageShare,
    remoteAdmit: !!(G.__vfRemoteAdmit && G.__vfRemoteAdmit.installed),
    ramGate: typeof G.__vfRealHeadroom === 'function', sqlSweep: !!((G.__vfSqlSweep && G.__vfSqlSweep.on) || /v3\.[3-9]/.test((G.__vfQueueTurbo && G.__vfQueueTurbo.stats && G.__vfQueueTurbo.stats.version) || '')),
    homeAwayPod: !!(G.__vfHomeAwayPod && G.__vfHomeAwayPod.state && G.__vfHomeAwayPod.state.version),
    frameBatch: /^installed/.test(String(boot.frameBatch || '')), leaderboardDaily: /^installed/.test(String(boot.leaderboardDaily || '')),
    imageSearchDeadline: Number(process.env.VIDFORGE_IMAGE_SEARCH_DEADLINE_MS) >= 3600000 };
  return JSON.stringify({ names, checks, apimon: !!G.__vfApiMon, up: Math.round(process.uptime()) }); })()"""

def sh(cmd, timeout=60):
    try: return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout, errors="replace").stdout.strip()
    except Exception: return ""
def evaluate(expr, timeout=40):
    sh("docker cp %s/rp/evp.mjs %s:/tmp/evp.mjs" % (W, C), 20)
    return sh("docker exec -e PORT=9229 %s timeout 30 node /tmp/evp.mjs '%s'" % (C, base64.b64encode(expr.encode()).decode()), timeout)
def live():
    raw = evaluate(JS)
    try: state = json.loads(raw)
    except ValueError: return None, "API-Innenwerte nicht lesbar (%s)" % raw[:80]
    markers = sorted(set(sh("docker exec %s sh -c \"grep -o 'vf-custom:[A-Za-z0-9._-]*' /app/server/dist/index.mjs | sort -u\"" % C, 60).split()))
    dist = dict(reversed(l.split(None, 1)) for l in sh("docker exec %s sh -c 'cd /app/server/dist/vf-custom && md5sum *.cjs *.mjs *.js 2>/dev/null'" % C, 60).splitlines() if l.strip())
    src = dict(reversed(l.split(None, 1)) for l in sh("cd %s && md5sum *.cjs *.mjs *.js 2>/dev/null" % SRC, 60).splitlines() if l.strip())
    # 2026-12-17: the search app's patches (proxy-health, proxy-probe, brave, direct-bing, db-lock) live in its .py files
    smark = sorted(set(m.rstrip('.') for m in sh("docker exec %s sh -c \"grep -rhoE 'vf-custom:[A-Za-z0-9._-]+' /app/engines/search/app --include=*.py\"" % C, 60).split()))
    # 2026-12-17: the Remotion infographic patches (timeline cue, heading, early start, chart values) live in its sources,
    # and the prebundle must match them: a stale one makes every infographic render bundle webpack again.
    rmark = sorted(set(m.rstrip('.') for m in sh("docker exec %s sh -c \"grep -rhoE 'vf-custom:[A-Za-z0-9._-]+' /app/render/remotion-engine/remotion/src /app/render/remotion-engine/remotion/render.mjs /app/render/remotion-engine/remotion/encoder-threads.mjs /app/node_modules/hyperframes/dist/cli.js /app/engines/siglip/app/api.py /app/engines/siglip/app/segment.py /app/render/remotion-engine/remotion/node_modules/@remotion/renderer/dist/esm/index.mjs\"" % C, 60).split()))
    pjs = 'import {computeSourceHash,findPrebundle} from "/app/render/remotion-engine/remotion/bundle-cache.mjs"; const r=findPrebundle({sourceHash:computeSourceHash()}); console.log(r.dir ? "ok" : "stale " + r.reason);'
    pre = sh("docker exec %s sh -c 'echo %s | base64 -d | timeout 40 node --input-type=module -'" % (C, base64.b64encode(pjs.encode()).decode()), 60)
    state.update(markers=markers, dist=dist, src=src, smarkers=smark, rmarkers=rmark, prebundle=pre)
    return state, None

state, err = live()
if err: print("FIX-PRUEFUNG nicht moeglich: " + err); sys.exit(0)
if "--baseline" in sys.argv:
    need = [n for n in state["names"] if n not in OPTIONAL]
    json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "globals": need, "checks": sorted(k for k, v in state["checks"].items() if v),
               "markers": state["markers"], "modules": sorted(state["dist"]), "search_markers": state["smarkers"], "render_markers": state["rmarkers"]}, open(BASE + ".tmp", "w"), indent=1)
    os.replace(BASE + ".tmp", BASE)
    print("Grundlage geschrieben: %d Hooks, %d Pruefungen, %d Bundle-Marken, %d Module, %d Such-Marken, %d Render-Marken" % (len(need), sum(state["checks"].values()), len(state["markers"]), len(state["dist"]), len(state["smarkers"]), len(state["rmarkers"]))); sys.exit(0)
try: base = json.load(open(BASE))
except Exception: print("FIX-PRUEFUNG: keine Grundlage (%s --baseline)" % os.path.basename(sys.argv[0])); sys.exit(0)
missing = []
have = set(state["names"])
missing += [n for n in base.get("globals", []) if n not in have and n not in OPTIONAL]
missing += ["Pruefung " + k for k in base.get("checks", []) if not state["checks"].get(k)]
missing += ["Bundle-Marke " + m.replace("vf-custom:", "") for m in base.get("markers", []) if m not in set(state["markers"])]
missing += ["Modul fehlt " + m for m in base.get("modules", []) if m not in state["dist"]]
missing += ["Such-Marke " + m.replace("vf-custom:", "") for m in base.get("search_markers", []) if m not in set(state["smarkers"])]
missing += ["Render-Marke " + m.replace("vf-custom:", "") for m in base.get("render_markers", []) if m not in set(state["rmarkers"])]
if state["prebundle"].startswith("stale"): missing.append("Remotion-Bundle passt nicht zu den Quellen (%s)" % state["prebundle"][6:80])
drift = [m for m in sorted(state["dist"]) if m in state["src"] and state["src"][m] != state["dist"][m] and not m.endswith((".test.cjs", ".test.mjs"))]
missing += ["Modul weicht von der Build-Quelle ab: " + m for m in drift]
missing += ["Modul nicht in der Build-Quelle: " + m for m in sorted(state["dist"]) if m not in state["src"]]
if not state["apimon"]:
    r = evaluate(open(W + "/rp/apimon-install.js").read())
    note = " | API-Monitor neu eingespielt (%s)" % r[:40]
else: note = ""
if missing: print("FIX FEHLT (%d): %s%s" % (len(missing), "; ".join(missing)[:600], note))
else: print("FIXES ok: %d Hooks, %d Pruefungen, %d Bundle-Marken, %d Module gleich der Build-Quelle, %d Such-Marken, %d Render-Marken%s (API laeuft %d min)%s" % (
    len(base.get("globals", [])), len(base.get("checks", [])), len(base.get("markers", [])), len(state["dist"]), len(base.get("search_markers", [])), len(base.get("render_markers", [])),
    ", Remotion-Bundle frisch" if state["prebundle"] == "ok" else "", state["up"] // 60, note))

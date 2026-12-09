#!/usr/bin/env python3
"""Dry run of the search part of the image build against the search files of a published stock image.
Nothing of the running system is touched: everything happens in a temp folder (HOST side).

  test-search-build.py <tag> [<tag> ...]      e.g. 2026.11.27.1 2026.11.30.1
Needs the stock files under /opt/aufsetzen/claude-watch/up/search-<tag>/ (up/up-search-fetch.py <tag> <dir>).
Steps, in the order apply.py runs them: python-memory-install (task_runner.py), search-db-lock-install
(database.py), search-proxy-health-install, search-direct-bing-install (settings.yml + searxng.py +
engine file), search-brave-images-install. Then every changed file is compiled, the result is compared
with the files of the running container, and the unit tests run against the built tree in the container.
"""
import hashlib
import os
import runpy
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent          # /opt/aufsetzen/vf-custom
UP = Path("/opt/aufsetzen/claude-watch/up")
CONTAINER = "aufsetzen-vidforge"
WORK = Path("/tmp/vf-search-build")


def md5(path):
    return hashlib.md5(Path(path).read_bytes()).hexdigest()


def live(path_in_container):
    done = subprocess.run(["docker", "exec", CONTAINER, "md5sum", path_in_container], capture_output=True, text=True)
    return done.stdout.split()[0] if done.returncode == 0 and done.stdout.split() else None


def build(tag):
    source = UP / f"search-{tag}"
    if not source.is_dir():
        raise SystemExit(f"{source} missing: run up/up-search-fetch.py {tag} {source}")
    root = WORK / tag
    shutil.rmtree(root, ignore_errors=True)
    shutil.copytree(source, root)
    app = root / "app/engines/search/app"
    settings = root / "etc/searxng/settings.yml"
    engines = root / "engine-dir"
    engines.mkdir()
    (engines / "bing_images.py").write_text("# stand-in for the stock engine file (owner and mode are copied from it)\n")

    memory = runpy.run_path(str(HERE / "python-memory-install.py"))
    runner = app / "services/task_runner.py"
    runner.write_text(memory["patch_source"](runner.read_text(), memory["TARGETS"]["search/app/services/task_runner.py"]))
    runpy.run_path(str(HERE / "search-db-lock-install.py"))["install"](app / "database.py")
    changed = runpy.run_path(str(HERE / "search-proxy-health-install.py"))["install"](app)
    again = runpy.run_path(str(HERE / "search-proxy-health-install.py"))["install"](app)

    bing = runpy.run_path(str(HERE / "search-direct-bing-install.py"))
    scope = bing["build"].__globals__
    scope.update(SETTINGS=[str(settings), str(root / "etc/searxng/runtime-settings.yml")], SEARXNG_PY=str(app / "services/searxng.py"), ENGINE_DIR=str(engines))
    first = bing["build"]()
    second = bing["build"]()
    brave = runpy.run_path(str(HERE / "search-brave-images-install.py"))
    brave_first = brave["build"](str(app / "services/searxng.py"))
    brave_second = brave["build"](str(app / "services/searxng.py"))

    for path in [runner, app / "services/proxy_pool.py", app / "database.py", app / "services/searxng.py", engines / "bing_images_curl.py"]:
        compile(path.read_text(encoding="utf-8"), str(path), "exec")
    leftovers = [p.name for p in root.rglob("*.before-*")] + [p.name for p in root.rglob("*.tmp-*")]
    print(f"== {tag}: proxy health changed {changed}, second run {again or 'nothing'}; direct bing {first} / {second}; brave {brave_first} / {brave_second}; backup files left: {leftovers or 'none'}")
    text = settings.read_text()
    print(f"   settings.yml: direct bing entry {text.count('name: direct bing images')}x | searxng.py engines:",
          [line.strip() for line in (app / 'services/searxng.py').read_text().split('DEFAULT_IMAGE_ENGINES = [')[1].split(']')[0].splitlines() if line.strip().startswith('"')])
    same = {}
    for rel, where in (("services/task_runner.py", "/app/engines/search/app/services/task_runner.py"), ("services/proxy_pool.py", "/app/engines/search/app/services/proxy_pool.py"),
                       ("database.py", "/app/engines/search/app/database.py"), ("services/searxng.py", "/app/engines/search/app/services/searxng.py")):
        same[rel] = md5(app / rel) == live(where)
    print("   identical to the running container:", same)
    print("   engine file identical to the running container:", md5(engines / "bing_images_curl.py") == live("/opt/searxng/lib/python3.12/site-packages/searx/engines/bing_images_curl.py"))

    # Unit tests in the container against the built tree.
    shadow = f"/tmp/sp-build-{tag}"
    subprocess.run(["docker", "exec", CONTAINER, "sh", "-c", f"rm -rf {shadow} && mkdir -p {shadow}"], check=True)
    subprocess.run(["docker", "cp", "-q", str(app), f"{CONTAINER}:{shadow}/app"], check=True)
    subprocess.run(["docker", "cp", "-q", str(HERE / "tests/test_search_proxy_health.py"), f"{CONTAINER}:{shadow}/test_proxy_health.py"], check=True)
    subprocess.run(["docker", "cp", "-q", str(HERE / "python/memory_reclaim.py"), f"{CONTAINER}:{shadow}/vf_memory_reclaim.py"], check=True)
    done = subprocess.run(["docker", "exec", "-w", shadow, "-e", "PYTHONDONTWRITEBYTECODE=1", CONTAINER, "python3.12", "-m", "unittest", "test_proxy_health"], capture_output=True, text=True)
    tail = [line for line in (done.stdout + done.stderr).splitlines() if line.startswith(("Ran ", "OK", "FAILED"))]
    print("   unit tests on the built tree:", " | ".join(tail) or (done.stdout + done.stderr)[-300:])
    return done.returncode == 0


if __name__ == "__main__":
    ok = all([build(tag) for tag in sys.argv[1:]])
    sys.exit(0 if ok else 1)

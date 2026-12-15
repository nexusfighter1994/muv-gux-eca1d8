"""Bundle the byte-verified dependency inside the Hyperframes child, never in user HTML."""
from pathlib import Path
import base64
import hashlib
import os
import stat
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
DIGEST = "3d1bea374ab1b703cc5c4105358eec63c4465efdc573931dc116e34a0a190c1b"
MARK = "// vf-custom:gsap-local-1"
CALL = "await vfLocalGsap(page);"
HOOKS = {
    "validateInBrowser": "await installPageFunctionGuard(page);",
    "openSettledCompositionPage": "await installPageFunctionGuard(page);",
    "runLayoutAudit": "await installPageFunctionGuard(page);",
    "constructCaptureSession": "onPageCreated(page);",
    "openCompositionPage": "const page = await browser.newPage();",
}


def patch(source):
    data = (ROOT / "gsap.min.js").read_bytes()
    if hashlib.sha256(data).hexdigest() != DIGEST:
        raise ValueError("GSAP asset integrity mismatch")
    helper = (ROOT / "local.mjs").read_text(encoding="utf-8")
    token = "__VF_VERIFIED_GSAP_BODY__"
    if helper.count(token) != 1 or helper.count(MARK) != 1:
        raise ValueError("GSAP helper changed")
    helper = helper.replace(token, base64.b64encode(data).decode("ascii"))
    header = "#!/usr/bin/env node\n"
    if not source.startswith(header):
        raise ValueError("unexpected Hyperframes entry point")
    installed = MARK in source
    if installed:
        if not source.startswith(header + helper) or source.count(MARK) != 1 or source.count(CALL) != len(HOOKS):
            raise ValueError("partial or different GSAP patch")
    elif "vfLocalGsap" in source:
        raise ValueError("GSAP hook collision")
    for name, anchor in HOOKS.items():
        sig = "async function " + name + "("
        if source.count(sig) != 1:
            raise ValueError("unknown Hyperframes function: " + name)
        start = source.index(sig)
        end = source.index("\n}", start)
        block = source[start:end]
        if block.count(anchor) != 1 or block.count(".newPage()") != 1:
            raise ValueError("unexpected page creation: " + name)
        pos = start + block.index(anchor)
        if pos < start + block.index(".newPage()") and not anchor.endswith(".newPage();"):
            raise ValueError("unexpected page order: " + name)
        if ".goto(" in source[start:pos]:
            raise ValueError("late page hook: " + name)
        indent = source[source.rfind("\n", start, pos) + 1:pos]
        if indent.strip():
            raise ValueError("unexpected page statement: " + name)
        addition = "\n" + indent + CALL
        at = pos + len(anchor)
        if installed:
            if not source.startswith(addition, at):
                raise ValueError("missing hook: " + name)
        else:
            source = source[:at] + addition + source[at:]
    return source if installed else header + helper + source[len(header):]


def install(cli):
    cli = Path(cli)
    if cli.is_symlink() or not cli.is_file():
        raise ValueError("expected regular Hyperframes CLI")
    old = cli.read_bytes()
    new = patch(old.decode("utf-8")).encode("utf-8")
    if old != new:
        if patch(new.decode("utf-8")).encode("utf-8") != new:
            raise ValueError("non-idempotent GSAP patch")
        meta = cli.stat()
        with tempfile.NamedTemporaryFile(dir=cli.parent, suffix=".mjs", delete=False) as out:
            tmp = Path(out.name)
            out.write(new)
        try:
            subprocess.run(["node", "--check", str(tmp)], check=True, timeout=30)
            os.chown(tmp, meta.st_uid, meta.st_gid)
            os.chmod(tmp, stat.S_IMODE(meta.st_mode))
            if cli.read_bytes() != old:
                raise RuntimeError("Hyperframes changed during install")
            os.replace(tmp, cli)
        finally:
            tmp.unlink(missing_ok=True)
    print("[vf-custom] GSAP 3.15.1 offline:", len(HOOKS), "Hyperframes hooks verified")


if __name__ == "__main__":
    install("/app/node_modules/hyperframes/dist/cli.js")

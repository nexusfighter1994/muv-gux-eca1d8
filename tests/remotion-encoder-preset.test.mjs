// node remotion-encoder-preset.test.mjs <patched encoder-threads.mjs>
import assert from "node:assert/strict"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { pathToFileURL } from "node:url";
const m = await import(pathToFileURL(path.resolve(process.argv[2])));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vfpre-")), knob = path.join(dir, "p"), none = path.join(dir, "none");
const base = ["-r", "24", "-f", "image2", "-i", "a%03d.jpeg", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-y", "out.mp4"];
assert.deepEqual(m.withEncoderPreset(base, none), [...base.slice(0, -1), "-preset", "superfast", "out.mp4"]);
fs.writeFileSync(knob, "veryfast\n"); assert.equal(m.withEncoderPreset(base, knob).at(-2), "veryfast");
fs.writeFileSync(knob, "off"); assert.equal(m.withEncoderPreset(base, knob), base);
fs.writeFileSync(knob, "x; rm"); assert.equal(m.withEncoderPreset(base, knob), base);
const own = [...base.slice(0, -1), "-preset", "slow", "out.mp4"]; assert.equal(m.withEncoderPreset(own, none), own);
const pro = base.map(a => a === "libx264" ? "prores_ks" : a); assert.equal(m.withEncoderPreset(pro, none), pro);
const copy = ["-i", "x.mp4", "-c:v", "copy", "out.mp4"]; assert.equal(m.withEncoderPreset(copy, none), copy);
process.env.VF_REMOTION_PRESET_FILE = none;
const out = m.encoderThreadsOverride(1)({ args: base });
assert.equal(out.at(-1), "out.mp4"); assert.ok(out.includes("superfast") && out.includes("-threads") && out[0] === "-filter_threads"); assert.equal(m.encoderThreadsOverride(null), undefined);
fs.rmSync(dir, { recursive: true }); console.log("remotion preset ok");

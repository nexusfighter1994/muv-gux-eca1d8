"""Adds the render-priority switch to alpha-shrink-worker.mjs and its tests (01.12.2026, owner: more priority on animations)."""
import io


def edit(path, pairs):
    text = io.open(path, encoding="utf-8", newline="").read()
    assert "\r\n" not in text, path
    for old, new in pairs:
        assert text.count(old) == 1, (path, old[:70], text.count(old))
        text = text.replace(old, new)
    io.open(path, "w", encoding="utf-8", newline="\n").write(text)


edit("alpha-shrink-worker.mjs", [
    ("""export async function readKnob(file) {""",
     """// Priority of an animation render on the Home PC. The pinned entry point lowers every render to below normal, so
// in busy phases the scenes and trims (normal priority) took the CPU first and Home animations waited (render p50 up
// to 245 s). Owner 01.12.2026: "noch mehr Prioritaet auf Animationen". Switch file runtime/motion-render-priority.json
// {"animation": "normal"} keeps renders at the Home worker's normal priority; missing file or any other value = below
// normal as before. Read for every job.
export async function renderPriority(file) {
  try {
    const knob = JSON.parse(await fs.readFile(file, 'utf8'));
    return knob && knob.animation === 'normal' ? 'normal' : 'below_normal';
  } catch { return 'below_normal'; }
}

export async function readKnob(file) {"""),
    ("""  if (payload.operation !== 'native-scenes-cpu-v1') { try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* keep normal */ } }""",
     """  if (payload.operation !== 'native-scenes-cpu-v1' && await renderPriority(path.join(runtimeDir, 'motion-render-priority.json')) !== 'normal') {
    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* keep normal */ }
  }"""),
])

T = "alpha-shrink-worker.test.mjs"
text = io.open(T, encoding="utf-8", newline="").read()
assert "\r\n" not in text
text = text.rstrip("\n") + """

test('render priority switch: normal only with "animation": "normal", below normal otherwise', async () => {
  const knob = path.join(root, 'motion-render-priority.json');
  assert.strictEqual(await M.renderPriority(knob), 'below_normal');
  await fs.writeFile(knob, '{"animation": "normal"}'); assert.strictEqual(await M.renderPriority(knob), 'normal');
  await fs.writeFile(knob, '{"animation": "below_normal"}'); assert.strictEqual(await M.renderPriority(knob), 'below_normal');
  await fs.writeFile(knob, '{"animation": "high"}'); assert.strictEqual(await M.renderPriority(knob), 'below_normal');
  await fs.writeFile(knob, 'not json'); assert.strictEqual(await M.renderPriority(knob), 'below_normal');
});
"""
io.open(T, "w", encoding="utf-8", newline="\n").write(text)
print("patched")

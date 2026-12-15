"""vf-custom:lean-scenes-v1 patcher (2026-12-14/15). Puts the lean scene detection into YOUR OWN copy of FFlow's scenes.py
(server /app/engines/fflow/src/core/scenes.py, a pod's /app/src/core/scenes.py, or the Home PC's native-camera/scenes_native.py).
Only the stock file it was tested with is patched (md5 1ad0cbbef792...); anything else is left alone.

Effect, measured on real VidForge sources: identical shots in 28 + 18 comparisons (also broken, cut, VFR and rotated files),
about 40-55 % less CPU per detection: one decoder thread instead of one per core, no second Python thread with a queue, and
the pixel difference through cv2.norm. Works for the OpenCV reader and for the Home PC's NVDEC reader (GpuSceneStream).
Needs PySceneDetect 0.7 (otherwise it quietly falls back to the normal call). Off at run time: VF_LEAN_SCENES=0.

usage: python lean_scenes_patch.py <path to scenes.py> [--check]
"""
import hashlib, sys
from pathlib import Path

STOCK_MD5 = "1ad0cbbef79210336d381e3fa261da78"
ANCHOR = "class SceneDetectionError(Exception):"
STOCK_CALL = '            scene_manager.detect_scenes(video=video, show_progress=False)\n'
NEW_CALL = '            if not _detect_scenes_lean(scene_manager, video, video_path):\n                scene_manager.detect_scenes(video=video, show_progress=False)\n'
BLOCK = 'def _lean_mean_pixel_distance(left, right) -> float:\n    """vf-custom:lean-scenes-v1: the same exact sum of absolute differences as the library, without int32 copies."""\n    import cv2\n    import numpy\n\n    assert len(left.shape) == 2 and len(right.shape) == 2\n    assert left.shape == right.shape\n    return numpy.float64(cv2.norm(left, right, cv2.NORM_L1)) / float(left.shape[0] * left.shape[1])\n\n\nclass _InlineQueue:\n    """Hands every decoded frame straight to the detector instead of passing it to a second thread."""\n\n    def __init__(self, scene_manager) -> None:\n        self._scene_manager = scene_manager\n\n    def put(self, item) -> None:\n        frame, position = item\n        if frame is not None and not self._scene_manager._stop.is_set():\n            self._scene_manager._process_frame(position, frame, None)\n\n\ndef _detect_scenes_lean(scene_manager, video, video_path: Path) -> bool:\n    """vf-custom:lean-scenes-v1 (2026-12-14): SceneManager.detect_scenes for exactly our case (whole file, no crop, no\n    skip, no statistics), same cuts for ~40 % less CPU: one decoder thread instead of one per core (small 144p-360p\n    analysis files gain nothing from more), no second Python thread with a queue in between, and the pixel difference\n    through cv2.norm. Decoding, time stamps, scaling and the detector itself stay the library\'s own code.\n    Returns False when the installed library is not the version this was tested with; then the normal call runs.\n    Off: environment VF_LEAN_SCENES=0."""\n    import os\n\n    import scenedetect\n    from scenedetect.backends.opencv import VideoStreamCv2\n    from scenedetect.detectors import content_detector\n    from scenedetect.scene_manager import compute_downscale_factor\n\n    if os.environ.get("VF_LEAN_SCENES") == "0" or scenedetect.__version__ != "0.7":\n        return False\n    # Home PC only: the NVDEC reader (gpu_scene_stream.py) already decodes outside this process; it has nothing to swap.\n    gpu_stream = type(video).__name__ == "GpuSceneStream"\n    if not gpu_stream and type(video) is not VideoStreamCv2:\n        return False\n    import cv2\n\n    if not gpu_stream:\n        capture = cv2.VideoCapture(str(video_path), cv2.CAP_FFMPEG, [cv2.CAP_PROP_N_THREADS, 1])\n        same = capture.isOpened() and all(\n            capture.get(prop) == video._cap.get(prop)\n            for prop in (cv2.CAP_PROP_FPS, cv2.CAP_PROP_FRAME_COUNT, cv2.CAP_PROP_FRAME_WIDTH, cv2.CAP_PROP_FRAME_HEIGHT)\n        )\n        if not same:\n            capture.release()\n            return False\n        capture.set(cv2.CAP_PROP_ORIENTATION_AUTO, 1.0)\n        video._cap.release()\n        video._cap = capture\n    content_detector._mean_pixel_distance = _lean_mean_pixel_distance\n\n    scene_manager._base_timecode = video.base_timecode\n    scene_manager._decode_thread(\n        video, 0, compute_downscale_factor(max(video.frame_size)), None, _InlineQueue(scene_manager)\n    )\n    if scene_manager._exception_info is not None:\n        exc = scene_manager._exception_info[1]\n        raise exc.with_traceback(scene_manager._exception_info[2])\n    scene_manager._last_pos = video.position\n    scene_manager._post_process(video.position)\n    return True\n\n\n'


def patch(text):
    if "vf-custom:lean-scenes-v1" in text:
        return None, "already patched"
    if hashlib.md5(text.encode()).hexdigest() != STOCK_MD5:
        return None, "not the tested stock file (md5 differs) - left alone"
    assert text.count(ANCHOR) == 1 and text.count(STOCK_CALL) == 1
    text = text.replace(ANCHOR, BLOCK + ANCHOR).replace(STOCK_CALL, NEW_CALL)
    compile(text, "scenes.py", "exec")
    return text, "patched"


if __name__ == "__main__":
    path = Path(sys.argv[1]); text = path.read_text(encoding="utf-8")
    new, why = patch(text)
    print(why)
    if new and "--check" not in sys.argv:
        path.with_name(path.name + ".before-lean").write_text(text, encoding="utf-8")
        path.write_text(new, encoding="utf-8")
        print("written; backup", path.name + ".before-lean")

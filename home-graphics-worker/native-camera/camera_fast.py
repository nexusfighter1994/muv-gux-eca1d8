"""camera-fast-v1 (2026-12-21, owner: "maximale segmente pro minute ... ohne qualiverlust"): the same camera frames for less CPU.

camera_native.py (the application's own code, unchanged) draws "tall" and "card" stills by warping a four-channel float
picture over the whole 1080p frame, building the whole blurred backdrop and mixing both everywhere: ~300 ms per frame, up to
58 cpu-s per clip. About 80 % of those pixels are fully covered by the picture. FastRenderer splits the frame:
- inside the picture (all samples from fully opaque source pixels): only the 8-bit colour warp, same interpolation;
- the rest (backdrop, shadow, rounded corners, border): the original formula, but only for these strips.
Rotation, fades (alpha < 1) and flat stills with nothing to gain use the original code. Values are rounded instead of cut
off, so they differ from the original by at most a few of 255 levels (test_camera_fast.py checks this).
Off: environment VF_CAMERA_FAST=0 or the file camera-fast.off next to this module."""
import math
import os
from pathlib import Path

import cv2
import numpy as np

from camera_native import CameraPathRenderer, camera_matrix

OFF = Path(__file__).resolve().parent / 'camera-fast.off'


def enabled():
    return os.environ.get('VF_CAMERA_FAST') != '0' and not OFF.exists()


def opaque_box(alpha):
    """Largest simple box (x0, y0, x1, y1) in which every alpha is 1: rows/columns are cut from the outside inwards."""
    solid = alpha >= 0.999999
    height, width = solid.shape
    x0, y0, x1, y1 = 0, 0, width, height
    while x0 < x1 and y0 < y1:
        region = solid[y0:y1, x0:x1]
        sides = (np.count_nonzero(~region[:, 0]) / (y1 - y0), np.count_nonzero(~region[:, -1]) / (y1 - y0),
                 np.count_nonzero(~region[0]) / (x1 - x0), np.count_nonzero(~region[-1]) / (x1 - x0))
        worst = int(np.argmax(sides))
        if sides[worst] == 0:
            break
        step = 1
        if worst == 0: x0 += step
        elif worst == 1: x1 -= step
        elif worst == 2: y0 += step
        else: y1 -= step
    return (x0, y0, x1, y1) if x1 > x0 and y1 > y0 and bool(solid[y0:y1, x0:x1].all()) else None


class FastRenderer(CameraPathRenderer):
    def __init__(self, image, path, width, height, duration_frames):
        super().__init__(image, path, width, height, duration_frames)
        self.box = None
        self.fast_frames = 0
        # one way for the whole clip: never switch between the two within a clip
        moves = self._direct is None or any(abs(v) > 1e-6 for key in ('ox', 'oy') for v in path.track.get(key) or [0.0])
        plain = all(abs(v) <= 1e-9 for v in path.track.get('rot') or [0.0]) and all(v >= 0.999 for v in path.track.get('alpha') or [1.0])
        if moves and plain:
            self.box = opaque_box(self.sprite.pixels[:, :, 3])
            if self.box and not all(self._worth(self._inside(self._matrix(self.state(i)))) for i in range(duration_frames)):
                self.box = None
            if self.box:
                self.colour = np.clip(np.rint(self.sprite.pixels[:, :, :3]), 0, 255).astype(np.uint8)

    def _matrix(self, st):
        return camera_matrix(zoom=st['zoom'], cx=st['cx'], cy=st['cy'], rot=st['rot'], ox=st['ox'], oy=st['oy'],
                             src_w=self.src_w, src_h=self.src_h, width=self.width, height=self.height, sprite=self.sprite)

    def _worth(self, inside):
        left, top, right, bottom = inside
        return right > left and bottom > top and (right - left) * (bottom - top) >= 0.1 * self.width * self.height

    def _inside(self, matrix):
        """Output box whose samples (bicubic/lanczos kernel included) lie inside the opaque source box."""
        k, tx, ty = float(matrix[0, 0]), float(matrix[0, 2]), float(matrix[1, 2])
        reach = 4 if self.flag == cv2.INTER_LANCZOS4 else 2
        x0, y0, x1, y1 = self.box
        left = max(0, math.ceil((x0 + reach) * k + tx) + 1)
        top = max(0, math.ceil((y0 + reach) * k + ty) + 1)
        right = min(self.width, math.floor((x1 - 1 - reach) * k + tx) - 1)
        bottom = min(self.height, math.floor((y1 - 1 - reach) * k + ty) - 1)
        return left, top, right, bottom

    def _part(self, pixels, matrix, x, y, w, h, **border):
        moved = matrix.astype(np.float64).copy()
        moved[0, 2] -= x
        moved[1, 2] -= y
        return cv2.warpAffine(pixels, moved, (w, h), flags=self.flag, **border)

    def _backdrop_work(self, blur, zoom, x, y, w, h):
        """Backdrop.frame() for one box of the output: quarter-size warp and blur with margin, then enlarged."""
        b = self.backdrop
        if b.flat is not None:
            return b.flat[y:y + h, x:x + w]
        d = b.WORK_DIVISOR
        z = int(round(max(1.0, zoom) * 2000)) / 2000.0
        sigma = (int(round(max(0.0, blur) * 2)) / 2.0) / d
        margin = (int(round(sigma * 8 + 1)) | 1) // 2 + 2 if sigma > 0.3 else 2
        fx, fy = self.width / b.work_w, self.height / b.work_h
        ax, ay = max(0, int(x / fx) - margin), max(0, int(y / fy) - margin)
        bx, by = min(b.work_w, math.ceil((x + w) / fx) + margin), min(b.work_h, math.ceil((y + h) / fy) + margin)
        sh, sw = b.small.shape[:2]
        matrix = np.array([[z, 0.0, b.work_w / 2.0 - z * sw / 2.0 - ax], [0.0, z, b.work_h / 2.0 - z * sh / 2.0 - ay]], np.float64)
        work = cv2.warpAffine(b.small, matrix, (bx - ax, by - ay), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
        if sigma > 0.3:
            work = cv2.GaussianBlur(work, (0, 0), sigma)
        # output pixel p -> work pixel (p + 0.5) / f - 0.5, the mapping of cv2.resize
        back = np.array([[1 / fx, 0.0, (x + 0.5) / fx - 0.5 - ax], [0.0, 1 / fy, (y + 0.5) / fy - 0.5 - ay]], np.float64)
        return cv2.warpAffine(work, back, (w, h), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)

    def _mix(self, out, st, matrix, x, y, w, h):
        if w <= 0 or h <= 0:
            return
        fg = self._part(self.sprite.pixels, matrix, x, y, w, h, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
        rest = 1.0 - np.clip(fg[:, :, 3:4], 0.0, 1.0)
        mixed = self._backdrop_work(st['bg_blur'], st['bg_zoom'], x, y, w, h) * rest
        mixed += fg[:, :, :3]
        mixed += 0.5
        np.clip(mixed, 0, 255, out=mixed)
        out[y:y + h, x:x + w] = mixed.astype(np.uint8)

    def frame(self, frame_index):
        if self.box is None:
            return super().frame(frame_index)
        st = self.state(frame_index)
        matrix = self._matrix(st)
        left, top, right, bottom = self._inside(matrix)
        out = np.empty((self.height, self.width, 3), np.uint8)
        out[top:bottom, left:right] = self._part(self.colour, matrix, left, top, right - left, bottom - top, borderMode=cv2.BORDER_REPLICATE)
        self._mix(out, st, matrix, 0, 0, self.width, top)
        self._mix(out, st, matrix, 0, bottom, self.width, self.height - bottom)
        self._mix(out, st, matrix, 0, top, left, bottom - top)
        self._mix(out, st, matrix, right, top, self.width - right, bottom - top)
        self.fast_frames += 1
        return out


def make_renderer(image, path, width, height, frames):
    return (FastRenderer if enabled() else CameraPathRenderer)(image, path, width, height, frames)

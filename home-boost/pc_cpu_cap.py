"""Hard CPU cap for all Home boost work (FFmpeg/graphics worker, SigLIP worker and their children).

Owner 2026-11-05: the Home PC must stay usable, so VidForge may use at most ~90 % of the CPU.
Each worker puts itself into its OWN new Windows job object with a hard CPU rate cap; every process
it starts (FFmpeg, Node, Chromium) inherits the job. One shared job does not work: a process that
already runs inside the watchdog's job may only join an EMPTY job (AssignProcessToJobObject error 5).
The split keeps the sum at the owner's 90 %: cpu-cap.json next to this file, re-applied live:
{"ffmpeg": 75, "siglip": 15}. A value >= 100 (or 0) lifts that worker's cap; missing = default.
"""
import ctypes
import json
import os
import threading
from ctypes import wintypes
from pathlib import Path

SETTINGS = Path(__file__).resolve().parent / 'cpu-cap.json'
DEFAULTS = {'ffmpeg': 75, 'siglip': 15}
_CPU_RATE_INFO = 15  # JobObjectCpuRateControlInformation
_ENABLE, _HARD_CAP = 0x1, 0x4


class _CpuRate(ctypes.Structure):
    _fields_ = [('ControlFlags', wintypes.DWORD), ('CpuRate', wintypes.DWORD)]


def read_percent(role, path=SETTINGS):
    default = DEFAULTS.get(role, 75)
    try:
        value = json.loads(Path(path).read_text(encoding='utf-8')).get(role)
    except (OSError, ValueError, AttributeError):
        return default
    return value if isinstance(value, (int, float)) and 0 <= value <= 100 else default


def rate_info(percent):
    """Job CPU rate settings: 1/100 % of all processors; None/0 flags lift the cap."""
    if not 0 < percent < 100:
        return _CpuRate(0, 0)
    return _CpuRate(_ENABLE | _HARD_CAP, max(1, min(9999, int(round(percent * 100)))))


class CpuCap:
    def __init__(self, role, path=SETTINGS):
        self.role, self.path, self.job, self.percent, self.error = role, Path(path), None, None, None
        if os.name != 'nt':
            return
        self.kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        self.kernel.CreateJobObjectW.restype = wintypes.HANDLE
        self.kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.kernel.GetCurrentProcess.restype = wintypes.HANDLE
        self.kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        self.kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        job = self.kernel.CreateJobObjectW(None, None)
        if not job:
            self.error = 'CreateJobObject failed: %d' % ctypes.get_last_error()
            return
        self.job = job
        self.apply()
        if not self.kernel.AssignProcessToJobObject(job, self.kernel.GetCurrentProcess()):
            self.error = 'AssignProcessToJobObject failed: %d' % ctypes.get_last_error()

    def apply(self):
        percent = read_percent(self.role, self.path)
        if self.job is None or percent == self.percent:
            return self.percent
        info = rate_info(percent)
        if self.kernel.SetInformationJobObject(self.job, _CPU_RATE_INFO, ctypes.byref(info), ctypes.sizeof(info)):
            self.percent, self.error = percent, None
        else:
            self.error = 'SetInformationJobObject failed: %d' % ctypes.get_last_error()
        return self.percent

    def watch(self, stopping=None, interval=15):
        def run():
            while not (stopping.wait(interval) if stopping else threading.Event().wait(interval)):
                try:
                    self.apply()
                except Exception as exc:  # never take the worker down for the cap
                    self.error = str(exc)[:200]
        threading.Thread(target=run, daemon=True, name='cpu-cap').start()
        return self

    def status(self):
        return {'cpuCapPercent': self.percent, 'cpuCapError': self.error}


def install(role, stopping=None):
    try:
        return CpuCap(role).watch(stopping)
    except Exception as exc:
        cap = CpuCap.__new__(CpuCap)
        cap.role, cap.path, cap.job, cap.percent, cap.error = role, SETTINGS, None, None, str(exc)[:200]
        return cap

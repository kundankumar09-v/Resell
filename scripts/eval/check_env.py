import sys
import platform
import subprocess

print("Python:", sys.version.split()[0])
print("OS:", platform.platform())

import winreg
import ctypes

try:
    key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
    cpu_name, _ = winreg.QueryValueEx(key, "ProcessorNameString")
    print("CPU:", cpu_name.strip())
except Exception as e:
    print("CPU error:", e)

try:
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong),
            ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]
    stat = MEMORYSTATUSEX()
    stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat))
    print("RAM (GB):", round(stat.ullTotalPhys / (1024**3), 2))
except Exception as e:
    print("RAM error:", e)

packages = ["torch", "torchvision", "transformers", "timm", "open_clip", "pdqhash", "onnxruntime"]
for pkg in packages:
    try:
        mod = __import__(pkg)
        print(pkg + ": " + getattr(mod, "__version__", "installed"))
    except ImportError:
        print(pkg + ": NOT installed")

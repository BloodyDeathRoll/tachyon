"""What differs between a Linux PC and a Windows PC, in one place: a venv's python, a program's
real path (Windows runs npm's tools through .cmd shims), a child that outlives its parent, a
file lock, a scratch folder, and a path as a claude prompt writes it.

Claude Code on Windows runs its Bash tool in Git Bash, so a path in a prompt or an allowed-tools
rule is written with forward slashes there too (`.venv/Scripts/python.exe`, `C:/Users/...`).
"""

from __future__ import annotations

import ntpath
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

WINDOWS = os.name == "nt"


def venv_python(venv: Path) -> Path:
    """The python of a venv: <venv>/Scripts/python.exe on Windows, <venv>/bin/python elsewhere."""
    return venv / ("Scripts/python.exe" if WINDOWS else "bin/python")


# the repo venv's python as prompts and allowed-tools rules name it (relative to the checkout)
VENV = ".venv/Scripts/python.exe" if WINDOWS else ".venv/bin/python"


def sh(path: Path | str) -> str:
    """A path as a shell command in a prompt writes it: forward slashes (Git Bash on Windows)."""
    return Path(path).as_posix()


def fmt(f: str) -> str:
    """A strftime format with an unpadded field ("%-d"): Windows writes it "%#d" and refuses "%-d"."""
    return f.replace("%-", "%#") if WINDOWS else f


def which(name: str) -> str | None:
    """shutil.which, and on Windows also where Claude Code's installer puts claude.exe
    (%USERPROFILE%\\.local\\bin): a task started at logon may not have that folder on its PATH yet."""
    found = shutil.which(name)
    if not found and WINDOWS and name == "claude":
        own = Path.home() / ".local" / "bin" / "claude.exe"
        found = str(own) if own.exists() else None
    return found


CMDLINE_MAX = 30_000   # Windows caps a command line at 32,767 characters


# every `claude -p` the runs start: the operator's choice after testing the models, whatever the
# PC's own Claude Code default is (2026-12-17 that default was Fable, and a week's run hit the limit)
CLAUDE_MODEL = "opus"


def call(cmd: list[str]) -> tuple[list[str], dict]:
    """The argv to start and the extra subprocess keywords. Elsewhere: unchanged, none.
    On Windows: a program PATH has only as a .cmd/.bat shim (npx, an npm-installed claude) is
    named by its full path, since CreateProcess finds .exe files only; and a `claude -p <prompt>`
    whose prompt cannot ride on the command line (a shim's cmd.exe cuts it at the first newline,
    or the line is too long) gets the prompt on stdin instead (`claude -p` reads it there)."""
    if not WINDOWS or not cmd:
        return cmd, {}
    found = which(cmd[0])
    shim = bool(found) and not found.lower().endswith(".exe")
    if found and (shim or not shutil.which(cmd[0])):   # a shim, or a program PATH does not have
        cmd = [found, *cmd[1:]]
    # only the shape every caller uses: `-p` first, the prompt right after it. A call with flags
    # before `-p` keeps its prompt on the command line, so a new caller keeps to this shape
    if ntpath.splitext(ntpath.basename(cmd[0]))[0].lower() == "claude" and len(cmd) > 2 and cmd[1] == "-p":
        if shim or len(subprocess.list2cmdline(cmd)) > CMDLINE_MAX:
            return [cmd[0], "-p", *cmd[3:]], {"input": cmd[2]}
    return cmd, {}


def detached() -> dict:
    """Popen keywords for a child that outlives the one who started it (its own session/group)."""
    if WINDOWS:
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


def alive(pid: int) -> bool:
    """Whether a process runs (Windows: os.kill(pid, 0) there would end it, not probe it)."""
    if not WINDOWS:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            pass
        return True
    import ctypes
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    # a handle is pointer-sized: every call that returns or takes one says so (64-bit truncation)
    k.OpenProcess.restype = ctypes.c_void_p
    k.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    k.GetExitCodeProcess.restype = ctypes.c_int
    k.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    k.CloseHandle.restype = ctypes.c_int
    k.CloseHandle.argtypes = [ctypes.c_void_p]
    h = k.OpenProcess(0x1000, False, pid)   # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return ctypes.get_last_error() == 5   # access denied: it exists
    try:
        code = ctypes.c_ulong()
        return bool(k.GetExitCodeProcess(h, ctypes.byref(code))) and code.value == 259   # STILL_ACTIVE
    finally:
        k.CloseHandle(h)


def lock(f, *, wait: bool = True) -> bool:
    """An exclusive lock on an open file (an object or a descriptor), held until it is closed.
    wait=False: True if taken, False if another process holds it."""
    fd = f if isinstance(f, int) else f.fileno()
    if WINDOWS:
        import msvcrt
        while True:
            os.lseek(fd, 0, os.SEEK_SET)   # the lock is one byte at offset 0, past the end is fine
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return True
            except OSError:
                if not wait:
                    return False
                time.sleep(0.2)
    import fcntl
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        return True
    except BlockingIOError:
        return False


def scratch() -> str:
    """A folder for throwaway files (stills a prompt asks for), as a prompt writes it."""
    return sh(tempfile.gettempdir())

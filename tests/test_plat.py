"""spine/plat.py: what differs on a Windows PC (venv python, .cmd shims, the claude prompt, locks,
a process check that must not kill). Runs on Linux and on the Windows CI job (.github/workflows/windows.yml)."""

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from spine import plat


def test_venv_python_per_platform(monkeypatch):
    monkeypatch.setattr(plat, "WINDOWS", True)
    assert plat.venv_python(Path("v")) == Path("v/Scripts/python.exe")
    monkeypatch.setattr(plat, "WINDOWS", False)
    assert plat.venv_python(Path("v")) == Path("v/bin/python")


def test_the_repo_venv_is_where_this_platform_puts_it():
    assert plat.VENV == (".venv/Scripts/python.exe" if sys.platform == "win32" else ".venv/bin/python")
    assert "\\" not in plat.scratch()   # a prompt's shell command (Git Bash on Windows)
    assert plat.sh(Path("a") / "b" / "c.png") == "a/b/c.png"


def test_call_leaves_everything_alone_off_windows(monkeypatch):
    monkeypatch.setattr(plat, "WINDOWS", False)
    cmd = ["claude", "-p", "line one\nline two", "--allowedTools", "Read"]
    assert plat.call(cmd) == (cmd, {})


def test_call_on_windows_names_a_shim_and_moves_its_prompt_to_stdin(monkeypatch):
    monkeypatch.setattr(plat, "WINDOWS", True)
    found = {"npx": r"C:\nodejs\npx.cmd", "claude": r"C:\npm\claude.cmd", "ffmpeg": r"C:\ff\ffmpeg.exe"}
    monkeypatch.setattr(plat.shutil, "which", lambda name: found.get(name))
    assert plat.call(["npx", "tsc", "--noEmit"]) == ([r"C:\nodejs\npx.cmd", "tsc", "--noEmit"], {})
    assert plat.call(["ffmpeg", "-i", "x"]) == (["ffmpeg", "-i", "x"], {})   # an .exe: CreateProcess finds it
    assert plat.call(["nothing-here", "a"]) == (["nothing-here", "a"], {})
    # cmd.exe would cut a shim's prompt at its first newline: it goes on stdin
    argv, kw = plat.call(["claude", "-p", "line one\nline two", "--allowedTools", "Read"])
    assert argv == [r"C:\npm\claude.cmd", "-p", "--allowedTools", "Read"] and kw == {"input": "line one\nline two"}


def test_call_on_windows_keeps_a_native_claudes_prompt_unless_too_long(monkeypatch):
    monkeypatch.setattr(plat, "WINDOWS", True)
    monkeypatch.setattr(plat.shutil, "which", lambda name: r"C:\Users\t\.local\bin\claude.exe")
    short = ["claude", "-p", "a prompt\nwith lines", "--permission-mode", "acceptEdits"]
    assert plat.call(short) == (short, {})
    long = "x" * (plat.CMDLINE_MAX + 1)
    assert plat.call(["claude", "-p", long, "--add-dir", "."]) == (["claude", "-p", "--add-dir", "."], {"input": long})


def test_detached_keywords(monkeypatch):
    monkeypatch.setattr(plat, "WINDOWS", False)
    assert plat.detached() == {"start_new_session": True}
    if sys.platform == "win32":
        monkeypatch.setattr(plat, "WINDOWS", True)
        assert plat.detached() == {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}


HOLD = """
import sys, time
sys.path.insert(0, {root!r})
from spine import plat
f = open({path!r}, "a")
plat.lock(f)
print("held", flush=True)
time.sleep(30)
"""


def test_lock_is_exclusive_across_processes(tmp_path):
    path = str(tmp_path / ".x.lock")
    child = subprocess.Popen([sys.executable, "-c", HOLD.format(root=str(Path(__file__).resolve().parents[1]), path=path)],
                             stdout=subprocess.PIPE, text=True)
    try:
        assert child.stdout.readline().strip() == "held"
        with open(path, "a") as f:
            assert plat.lock(f, wait=False) is False   # the other process has it
            fd = os.open(path, os.O_CREAT | os.O_WRONLY)
            try:
                assert plat.lock(fd, wait=False) is False   # by descriptor too (spine/formats.py start)
            finally:
                os.close(fd)
    finally:
        child.kill()
        child.wait()
    with open(path, "a") as f:   # released when its holder is gone
        deadline = time.monotonic() + 10
        while not plat.lock(f, wait=False):
            assert time.monotonic() < deadline
            time.sleep(0.2)
        with open(path, "a") as g:   # and a waiting lock gets it once the first is closed
            assert plat.lock(g, wait=False) is False


def test_alive_probes_without_killing():
    assert plat.alive(os.getpid())
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        assert plat.alive(sleeper.pid)
        assert plat.alive(sleeper.pid)
        assert sleeper.poll() is None   # still running: probing it did not end it (os.kill(pid, 0) on Windows would)
    finally:
        sleeper.kill()
        sleeper.wait()
    assert not plat.alive(sleeper.pid)


def test_formats_alive_does_not_end_the_process():
    from spine import formats as F
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        assert F._alive(sleeper.pid) and sleeper.poll() is None
    finally:
        sleeper.kill()
        sleeper.wait()
    assert not F._alive(sleeper.pid) and not F._alive(None) and not F._alive("x")


@pytest.mark.skipif(sys.platform != "win32", reason="the Windows paths themselves")
def test_paths_on_windows():
    from spine import caption, revise, voice
    assert str(voice.DIA_PY).endswith(r"tachyon-tts\venv\Scripts\python.exe")
    assert str(caption.WHISPER_PY).endswith(r"tachyon-tts\venv\Scripts\python.exe")
    assert revise.SAT_PY.endswith("tachyon-sat/venv/Scripts/python.exe") and "\\" not in revise.SAT_PY
    assert ".venv/Scripts/python.exe tools/spots.py" in revise.LOOKUPS

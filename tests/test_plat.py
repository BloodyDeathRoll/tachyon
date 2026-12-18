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


def test_claude_is_found_in_its_installers_folder_when_path_lacks_it(tmp_path, monkeypatch):
    monkeypatch.setattr(plat, "WINDOWS", True)
    monkeypatch.setattr(plat.shutil, "which", lambda name: None)
    monkeypatch.setattr(plat.Path, "home", classmethod(lambda cls: tmp_path))
    assert plat.which("claude") is None and plat.call(["claude", "--version"]) == (["claude", "--version"], {})
    own = tmp_path / ".local" / "bin" / "claude.exe"
    own.parent.mkdir(parents=True)
    own.write_bytes(b"")
    assert plat.which("claude") == str(own) and plat.which("ffmpeg") is None
    assert plat.call(["claude", "-p", "hi", "--add-dir", "."]) == ([str(own), "-p", "hi", "--add-dir", "."], {})
    from spine import worker
    assert worker.caps() == ["claude"]   # the PC says it can run a study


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


def test_fmt_writes_an_unpadded_day_on_this_platform():
    from datetime import date
    assert date(2026, 12, 5).strftime(plat.fmt("%a %-d %b")) == "Sat 5 Dec"


def test_no_strftime_with_a_bare_unpadded_field():
    """'%-d' raises "Invalid format string" on Windows: every such format goes through plat.fmt."""
    import re
    root = Path(__file__).resolve().parents[1]
    bare = [f"{p.relative_to(root)}:{n}" for d in ("spine", "tools") for p in (root / d).rglob("*.py")
            for n, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1)
            if re.search(r"%-[a-zA-Z]", line) and "plat.fmt(" not in line and p.name != "plat.py"]
    assert not bare, bare


# what tests/test_lookups.py and test_learning.py assert with the Linux path, for this platform's venv
def test_the_writers_rules_and_prompts_name_this_platforms_venv(tmp_path, monkeypatch):
    import json
    from spine import clients as C, revise as R, week as W
    for allowed in (R.ALLOWED, R.ALLOWED_HTML, W.ALLOWED_FILM):
        got = R.tools(allowed)
        assert f"Bash({plat.VENV} tools/spots.py:*)" in got and f"Bash({plat.VENV} tools/spotfilm/country.py:*)" in got
        assert f"Bash({plat.VENV} -m spine.capture:*)" in got and "-m" not in got
        assert not [rule for rule in got if "\\" in rule]   # Git Bash on Windows: forward slashes
    assert f"Bash({plat.VENV} tools/spots.py:*)" in R.tools(W.ALLOWED_PLAN)
    prompt = W.plan_prompt("rosa", "2099-W02", ["2099-01-12T06:30:00+00:00"], W.ROOT / "x.yaml")
    assert f"`{plat.VENV} tools/spots.py rosa find <name, town or country>`" in prompt
    assert f"`{plat.VENV} tools/spots.py rosa pumping [country or region]`" in prompt
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    sd = tmp_path / "demo" / "posts" / "s1"
    sd.mkdir(parents=True)
    (tmp_path / "demo" / "grants.yaml").write_text("display_name: Demo\napp: {captures: engines/remotion/public/captures}\n")   # an account whose videos show its app: the app's lookups are its
    (sd / "brief.md").write_text("# T\n\nHook: x\n\nbrief")
    (sd / "meta.json").write_text(json.dumps({"title": "T", "film": {"engine": "html", "dir": "clients/demo/posts/s1/film"}}))
    for p in (W.html_prompt("demo", "s1"), W.film_prompt("demo", "s1")):
        assert f"`{plat.VENV} tools/spots.py demo find <name, town or country>`" in p
        assert f"`{plat.VENV} tools/spotfilm/country.py <lat> <lon> <width_km> <out_prefix> [px]`" in p
        assert not plat.WINDOWS or ".venv/bin/python" not in p


def test_spawn_starts_the_job_apart_from_its_parent(tmp_path, monkeypatch):
    from spine import jobs as J
    monkeypatch.setenv("TACHYON_API", "")
    forked = []
    monkeypatch.setattr(subprocess, "Popen", lambda cmd, **kw: forked.append((cmd, kw)))
    assert J.spawn("revise", "rosa", "s", ["spine.revise", "run", "rosa", "s"], tmp_path / "x.log") is None
    cmd, kw = forked[0]
    assert cmd == [sys.executable, "-m", "spine.revise", "run", "rosa", "s"]
    assert plat.detached().items() <= kw.items()

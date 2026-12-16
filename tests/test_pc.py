"""A PC set up by the one-file installer (spine/pc.py): the Worker's keys and clients, a newer
bundle, and the job loop's part in both (spine/worker.py bundle_sync)."""

from __future__ import annotations

import hashlib
import io
import json
import zipfile

import pytest
import yaml

from spine import clients as C
from spine import pc as P
from spine import remote as R
from spine import worker as W
from tests.fakes import FakeWorker

CFG = {"api": "http://w", "token": "t", "host": "pc-a"}


def bundle(version: str, files: dict[str, str], deps: str = "d1") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
        z.writestr("bundle.json", json.dumps({"version": version, "files": sorted(files), "deps": deps}))
    return buf.getvalue()


@pytest.fixture
def pc(tmp_path, monkeypatch):
    """A bundle install at tmp_path/app, version v1, signed in."""
    root = tmp_path / "app"
    root.mkdir()
    monkeypatch.setattr(P, "ROOT", root)
    monkeypatch.setattr(P, "MARK", root / "bundle.json")
    monkeypatch.setattr(C, "CLIENTS", root / "clients")
    monkeypatch.setenv("TACHYON_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("TACHYON_API", "http://w")
    monkeypatch.setenv("TACHYON_TOKEN", "t")
    monkeypatch.setenv("TACHYON_HOST", "pc-a")
    monkeypatch.setenv("TACHYON_ENV", str(root / ".env.local"))
    P.unpack(bundle("v1", {"spine/a.py": "a1", "spine/gone.py": "x", "deploy/run-pc.ps1": "r1"}), root)
    return root


def fake(monkeypatch, *answers) -> FakeWorker:
    f = FakeWorker(*answers)
    monkeypatch.setattr(R, "opener", f)
    return f


def test_a_checkout_is_not_a_bundle_install(tmp_path, monkeypatch):
    monkeypatch.setattr(P, "MARK", tmp_path / "bundle.json")
    assert not P.installed() and P.version() == ""
    assert P.main(["update"]) == 0   # nothing asked of the Worker: no opener is set
    assert W.bundle_sync(CFG) is False


def test_keys_go_into_env_local_and_leave_the_other_lines(pc):
    env = pc / ".env.local"
    env.write_text("FACEBOOK_ACCESS_TOKEN=abc\nPIXABAY_KEY=old\n", encoding="utf-8")
    assert P.keep_keys({"GEMINI_API_KEY": "g1", "PIXABAY_KEY": "p1", "SOMETHING_ELSE": "no"}) == ["GEMINI_API_KEY", "PIXABAY_KEY"]
    assert env.read_bytes() == b"FACEBOOK_ACCESS_TOKEN=abc\nGEMINI_API_KEY=g1\nPIXABAY_KEY=p1\n"   # UTF-8, no byte-order mark, \n
    assert P.keep_keys({"GEMINI_API_KEY": "g1", "PIXABAY_KEY": "p1"}) == []   # unchanged: not rewritten
    assert P.keep_keys({"GEMINI_API_KEY": "g2"}) == ["GEMINI_API_KEY"]
    assert "GEMINI_API_KEY=g2" in env.read_text(encoding="utf-8") and "PIXABAY_KEY=p1" in env.read_text(encoding="utf-8")
    assert P.keep_keys({"GEMINI_API_KEY": "two\nlines"}) == []   # never a second line


def test_the_users_clients_get_their_folders_here(pc, monkeypatch):
    pulled = []

    def pull(name):
        if name == "down":
            raise R.RemoteError(503, "db")
        pulled.append(name)
        (C.CLIENTS / name).mkdir(parents=True, exist_ok=True)
        (C.CLIENTS / name / "grants.yaml").write_text(yaml.safe_dump(C.DEFAULT_GRANTS))
        return ["grants.yaml"]

    monkeypatch.setattr(C, "pull", pull)
    assert P.hold(["talou", "down"]) == ["talou"]
    assert (C.CLIENTS / "talou" / "assets").is_dir()
    assert W.host_clients() == ["talou"]   # what the job loop registers with
    assert P.hold(["talou", "down"]) == [] and pulled == ["talou"]   # held already: not pulled again; the other next time


def test_sync_reads_the_worker_once(pc, monkeypatch):
    monkeypatch.setattr(C, "pull", lambda name: (C.CLIENTS / name).mkdir(parents=True, exist_ok=True) or (C.CLIENTS / name / "grants.yaml").write_text("{}") and [])
    f = fake(monkeypatch, (200, {"bundle": {"version": "v1", "sha": "x", "size": 1}, "clients": ["talou"], "keys": {"GEMINI_API_KEY": "g", "PIXABAY_KEY": "p"}}))
    st = P.sync(CFG)
    assert f.calls[0][:2] == ("GET", "http://w/api/pc/state") and len(f.calls) == 1
    assert not P.newer(st)
    assert (pc / ".env.local").read_text(encoding="utf-8") == "GEMINI_API_KEY=g\nPIXABAY_KEY=p\n"
    assert (C.CLIENTS / "talou" / "assets").is_dir()


def test_update_installs_a_newer_bundle_and_keeps_what_is_not_its_own(pc, monkeypatch):
    (pc / ".env.local").write_text("PIXABAY_KEY=p\n")
    (pc / "clients" / "talou").mkdir(parents=True)
    (pc / "clients" / "talou" / "brand.md").write_text("brand")
    v2 = bundle("v2", {"spine/a.py": "a2", "spine/new.py": "n", "deploy/run-pc.ps1": "r1"})
    st = {"bundle": {"version": "v2", "sha": hashlib.sha256(v2).hexdigest(), "size": len(v2)}, "clients": [], "keys": {}}
    f = fake(monkeypatch, (200, st), (200, v2))
    assert P.update(CFG) == P.UPDATED
    assert [c[1] for c in f.calls] == ["http://w/api/pc/state", "http://w/api/pc/bundle"]
    assert (pc / "spine" / "a.py").read_text() == "a2" and (pc / "spine" / "new.py").read_text() == "n"
    assert not (pc / "spine" / "gone.py").exists()   # the last bundle's file this one dropped
    assert (pc / ".env.local").read_text() == "PIXABAY_KEY=p\n" and (pc / "clients" / "talou" / "brand.md").read_text() == "brand"
    assert P.version() == "v2"
    fake(monkeypatch, (200, st))
    assert P.update(CFG) == 0   # the same version: nothing fetched


def test_update_says_when_what_the_setup_installs_changed(pc, monkeypatch):
    v2 = bundle("v2", {"spine/a.py": "a2"}, deps="d2")
    fake(monkeypatch, (200, {"bundle": {"version": "v2", "sha": hashlib.sha256(v2).hexdigest()}}), (200, v2))
    assert P.update(CFG) == P.DEPS
    # the mark for the launcher: the setup runs again until it ends well (deploy/run-pc.ps1 removes it then)
    assert (pc / P.PENDING).read_text(encoding="utf-8") == "d1 -> d2\n"


def test_an_update_that_installs_the_same_leaves_no_mark(pc, monkeypatch):
    v2 = bundle("v2", {"spine/a.py": "a2"})
    fake(monkeypatch, (200, {"bundle": {"version": "v2", "sha": hashlib.sha256(v2).hexdigest()}}), (200, v2))
    assert P.update(CFG) == P.UPDATED
    assert not (pc / P.PENDING).exists()


def test_a_key_with_a_line_break_of_either_kind_is_not_written(pc):
    assert P.keep_keys({"GEMINI_API_KEY": "g\rX=1", "PIXABAY_KEY": "p\nY=2"}, pc / ".env.local") == []
    assert not (pc / ".env.local").exists()


def test_a_damaged_or_hostile_bundle_is_not_installed(pc, monkeypatch):
    v2 = bundle("v2", {"spine/a.py": "a2"})
    fake(monkeypatch, (200, {"bundle": {"version": "v2", "sha": "0" * 64}}), (200, v2))
    with pytest.raises(RuntimeError, match="not the file its sha names"):
        P.update(CFG)
    assert (pc / "spine" / "a.py").read_text() == "a1" and P.version() == "v1"
    for name in ("../outside.py", "/abs.py", "C:/x.py"):
        with pytest.raises(ValueError, match="outside its folder"):
            P.unpack(bundle("v3", {name: "x"}), pc)
    assert not (pc.parent / "outside.py").exists() and P.version() == "v1"


def test_the_job_loop_stops_for_a_newer_bundle_between_two_jobs(pc, monkeypatch):
    monkeypatch.setattr(C, "pull", lambda name: [])
    monkeypatch.setattr(W, "TOLD", 0)   # the hourly ask, at every round
    same = {"bundle": {"version": "v1", "sha": "x"}, "clients": [], "keys": {}}
    new = {"bundle": {"version": "v2", "sha": "y"}, "clients": [], "keys": {}}
    # the start's sync, register, an idle poll (no clients: nothing to send up), then the hour's sync says v2
    f = fake(monkeypatch, (200, same), (200, {"clients": [], "dropped": []}), (204, None), (200, new))
    slept = []
    assert W.run(CFG, sleep=slept.append) == P.UPDATE
    assert slept == [W.POLL] and f.answers == []
    assert [c[1] for c in f.calls] == ["http://w/api/pc/state", "http://w/api/hosts", "http://w/api/jobs/next?host=pc-a", "http://w/api/pc/state"]
    assert "a newer bundle waits" in (W.log_dir() / "worker.log").read_text()
    # `serve` hands the code on: the launcher updates and starts it again
    fake(monkeypatch, (200, same), (200, {"clients": [], "dropped": []}), (204, None), (200, new))
    assert W.serve(dict(CFG), sleep=lambda s: None) == P.UPDATE


def test_a_worker_that_cannot_say_does_not_stop_the_jobs(pc, monkeypatch):
    fake(monkeypatch, (500, {"error": "internal"}))
    assert W.bundle_sync(CFG) is False
    assert "keys and clients not read: 500" in (W.log_dir() / "worker.log").read_text()
    fake(monkeypatch, (401, {"error": "auth"}))
    with pytest.raises(R.RemoteError):   # a refused sign-in is the loop's to hear
        W.bundle_sync(CFG)

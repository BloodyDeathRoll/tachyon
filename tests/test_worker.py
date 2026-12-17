"""spine/worker.py and spine/jobs.py against a scripted Worker (tests/fakes.py), and once
against the real one in Miniflare (the `worker` fixture, conftest.py)."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import time

import pytest
import yaml

from spine import clients as C
from spine import jobs as J
from spine import remote as R
from spine import week
from spine import worker as W
from tests.fakes import FakeWorker

CFG = {"api": "http://w", "token": "t", "host": "pc-a"}
REAL_PULL = C.pull   # a job pulls the client's files first (tests/test_clients_remote.py); the scripted tests skip it
# the sync and the status file around a job have their own tests below; the loop's tests skip them
PULL_SLOT, PUSH_CHANGED, BEFORE = W.pull_slot, W.push_changed, W.before


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("TACHYON_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("TACHYON_API", "http://w")
    monkeypatch.setenv("TACHYON_TOKEN", "t")
    monkeypatch.setenv("TACHYON_HOST", "pc-a")
    monkeypatch.setattr(C, "CLIENTS", tmp_path / "clients")
    monkeypatch.setattr(C, "pull", lambda name: [])
    monkeypatch.setattr(W, "pull_slot", lambda client, slot: [])
    monkeypatch.setattr(W, "push_changed", lambda client, since: {})
    monkeypatch.setattr(W, "before", lambda *a: None)
    for name, assets in (("rosa", True), ("acme", False)):
        d = tmp_path / "clients" / name
        (d / "posts").mkdir(parents=True)
        (d / "grants.yaml").write_text(yaml.safe_dump(C.DEFAULT_GRANTS))
        if assets:
            (d / "assets").mkdir()
    return tmp_path


def fake(monkeypatch, *answers) -> FakeWorker:
    f = FakeWorker(*answers)
    monkeypatch.setattr(R, "opener", f)
    return f


def test_register_names_the_clients_with_assets(env, monkeypatch):
    f = fake(monkeypatch, (200, {"clients": ["rosa"], "dropped": []}))
    assert W.host_clients() == ["rosa"]
    assert W.register(CFG) == {"clients": ["rosa"], "dropped": []}
    method, url, body, headers = f.calls[0]
    assert (method, url) == ("POST", "http://w/api/hosts")
    assert body["id"] == "pc-a" and body["clients"] == ["rosa"] and isinstance(body["caps"], list)
    assert headers["Authorization"] == "Bearer t"


def test_once_runs_the_argv_and_reports_the_file(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "w01-s1"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"vid")
    job = {"id": 7, "kind": "produce", "client": "rosa", "slot_id": "w01-s1", "payload": '{"argv": ["spine.manual", "produce", "rosa", "w01-s1"]}'}
    f = fake(monkeypatch, (200, job), (200, {"ok": True}))
    ran = []

    def runner(cmd, **kw):
        ran.append(cmd)
        kw["stdout"].write("made it\n")
        return subprocess.CompletedProcess(cmd, 0)

    assert W.once(CFG, runner=runner) is True
    assert ran == [[sys.executable, "-m", "spine.manual", "produce", "rosa", "w01-s1"]]
    method, url, body, _ = f.calls[1]
    assert (method, url) == ("POST", "http://w/api/jobs/7/done")
    assert body["host"] == "pc-a"
    assert body["result"]["media"] == {"host": "pc-a", "path": str(sd / "video.mp4"), "sha": hashlib.sha256(b"vid").hexdigest(), "size": 3}
    assert (env / "home" / "logs" / "job-7.log").read_text() == "made it\n"


def test_no_job_is_a_quiet_poll(env, monkeypatch):
    f = fake(monkeypatch, (204, None))
    assert W.once(CFG) is False
    assert f.calls[0][:2] == ("GET", "http://w/api/jobs/next?host=pc-a")


def test_a_failed_job_reports_its_tail(env, monkeypatch):
    job = {"id": 8, "kind": "revise", "client": "rosa", "slot_id": "s", "payload": {"argv": ["spine.revise", "run", "rosa", "s"]}}
    f = fake(monkeypatch, (200, job), (200, {"ok": True}))

    def runner(cmd, **kw):
        kw["stdout"].write("boom\n")
        return subprocess.CompletedProcess(cmd, 1)

    W.once(CFG, runner=runner)
    assert f.calls[1][1].endswith("/api/jobs/8/fail") and f.calls[1][2]["result"] == "exit 1: boom\n"


def test_a_week_stopped_by_claude_s_limit_fails_its_job_with_the_line_the_overview_reads(env, monkeypatch):
    job = {"id": 9, "kind": "plan", "client": "rosa", "slot_id": None, "payload": {"argv": ["spine.week", "prepare", "rosa", "2099-W02"]}}
    f = fake(monkeypatch, (200, job), (200, {"ok": True}))

    def runner(cmd, **kw):   # spine/week.py prepare after LimitReached: its last line, exit 3
        kw["stdout"].write(f"{week.LIMIT_LINE}You've hit your 5-hour limit · resets 1pm (Asia/Jerusalem)\n")
        return subprocess.CompletedProcess(cmd, 3)

    W.once(CFG, runner=runner)
    assert f.calls[1][1].endswith("/api/jobs/9/fail")
    assert "Claude limit reached: You've hit your 5-hour limit · resets 1pm (Asia/Jerusalem)" in f.calls[1][2]["result"]


def test_a_failed_job_still_sends_its_edited_files_up(env, monkeypatch):
    """w50-01: the edit rewrote meta.json, the voice-over failed; the re-run pulled the old meta.json back."""
    job = {"id": 8, "kind": "revise", "client": "rosa", "slot_id": "s", "payload": {"argv": ["spine.revise", "run", "rosa", "s"]}}
    fake(monkeypatch, (200, job), (200, {"ok": True}))
    pushed = []
    monkeypatch.setattr(W, "push_changed", lambda client, since: pushed.append(client) or {})
    W.once(CFG, runner=lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1))
    assert pushed == ["rosa"]
    # a push that breaks never hides the job's own error
    f = fake(monkeypatch, (200, job), (200, {"ok": True}))
    monkeypatch.setattr(W, "push_changed", lambda client, since: json.loads("not json"))
    W.once(CFG, runner=lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1))
    assert f.calls[1][1].endswith("/api/jobs/8/fail") and f.calls[1][2]["result"].startswith("exit 1:")
    assert "the edited files were not sent up" in f.calls[1][2]["result"]


@pytest.mark.parametrize("kind, slot, argv", [
    ("revise", "s", ["os"]),
    ("revise", "s", ["spine.publisher.publish", "rosa", "s"]),               # not the kind's command
    ("revise", "s", ["spine.revise", "run", "acme", "s"]),                    # another client
    ("revise", "s", ["spine.revise", "run", "rosa", "other"]),                # another slot
    ("plan", None, ["spine.week", "prepare", "acme", "2026-W10"]),            # another client's week
    ("auto", None, ["spine.week", "auto", "acme"]),                           # another client's auto
    ("produce", "s", ["spine.manual", "produce", "rosa"]),                    # too short
    ("upload", "s", None),                                                    # kinds without argv are the worker's own
])
def test_a_job_runs_only_its_kind_s_command_for_its_own_client(env, monkeypatch, kind, slot, argv):
    ran = []
    job = {"id": 9, "kind": kind if argv else "voice", "client": "rosa", "slot_id": slot, "payload": {"argv": argv} if argv else None}
    with pytest.raises(ValueError):
        W.run_job(job, CFG, runner=lambda cmd, **kw: ran.append(cmd))
    assert ran == []


def test_a_video_making_job_sends_its_new_cut_at_once(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "s"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"vid")
    sent = []
    monkeypatch.setattr(W, "sync_videos", lambda clients, cfg, only=None: sent.append((tuple(clients), only)) or [])
    ok = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0)  # noqa: E731
    for kind, argv in (("caption", ["spine.caption", "write", "rosa", "s"]), ("revise", ["spine.revise", "run", "rosa", "s"])):
        fake(monkeypatch, (200, {"id": 1, "kind": kind, "client": "rosa", "slot_id": "s", "payload": {"argv": argv}}), (200, {"ok": True}))
        assert W.once(CFG, runner=ok) is True
    assert sent == [(("rosa",), "s")]   # the edit's cut, not the caption's


def test_only_video_making_jobs_report_a_file(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "s"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"vid")
    ok = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0)  # noqa: E731
    assert W.run_job({"id": 1, "kind": "caption", "client": "rosa", "slot_id": "s", "payload": {"argv": ["spine.caption", "write", "rosa", "s"]}}, CFG, runner=ok)["media"] is None
    assert W.run_job({"id": 3, "kind": "auto", "client": "rosa", "slot_id": None, "payload": {"argv": ["spine.week", "auto", "rosa"]}}, CFG, runner=ok)["media"] is None
    assert W.run_job({"id": 2, "kind": "revise", "client": "rosa", "slot_id": "s", "payload": {"argv": ["spine.revise", "run", "rosa", "s"]}}, CFG, runner=ok)["media"]["size"] == 3


def test_a_lost_lease_drops_the_result_and_a_flaky_report_is_tried_again(env, monkeypatch):
    import urllib.error
    job = {"id": 10, "kind": "plan", "client": "rosa", "slot_id": None, "payload": {"argv": ["spine.week", "prepare", "rosa", "2026-W10"]}}
    ok = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0)  # noqa: E731
    fake(monkeypatch, (200, job), (409, {"error": "lease"}))
    assert W.once(CFG, runner=ok) is True
    f = fake(monkeypatch, (200, job), (200, {"ok": True}))
    first = f.answers.copy()
    calls = {"n": 0}

    def flaky(req, timeout=0):
        if req.full_url.endswith("/done") and calls["n"] < 2:
            calls["n"] += 1
            raise urllib.error.URLError("down")
        return f(req, timeout)

    monkeypatch.setattr(R, "opener", flaky)
    slept = []
    assert W.once(CFG, runner=ok, sleep=slept.append) is True
    assert calls["n"] == 2 and slept == [W.POLL, W.POLL] and f.answers == [] and first[1] == (200, {"ok": True})


def test_a_5xx_report_is_tried_again_and_a_revoked_beat_stops(env, monkeypatch):
    job = {"id": 11, "kind": "plan", "client": "rosa", "slot_id": None, "payload": {"argv": ["spine.week", "prepare", "rosa", "2026-W10"]}}
    ok = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0)  # noqa: E731
    f = fake(monkeypatch, (200, job), (502, {"error": "upstream"}), (200, {"ok": True}))
    slept = []
    assert W.once(CFG, runner=ok, sleep=slept.append) is True
    assert slept == [W.POLL] and f.answers == []
    beats = fake(monkeypatch, (401, {"error": "auth"}), (200, {"ok": True}))
    import threading
    stop = threading.Event()
    monkeypatch.setattr(W, "HEARTBEAT", 0)
    W._beat(11, CFG, stop)   # returns on the 401 instead of beating forever
    assert beats.answers == [(200, {"ok": True})]


def test_a_refused_job_marks_its_status_failed(env, monkeypatch):
    from spine import revise, week as WK
    WK._status("rosa", "2026-W10", state="running")
    with pytest.raises(ValueError, match="refused"):
        W.run_job({"id": 1, "kind": "plan", "client": "rosa", "slot_id": None, "payload": {"argv": ["spine.publisher", "publish", "rosa", "2026-W10"]}}, CFG)
    assert WK.status("rosa", "2026-W10")["state"] == "failed"
    (env / "clients" / "rosa" / "posts" / "w01-s1").mkdir()
    revise._write_status("rosa", "w01-s1", state="running")
    with pytest.raises(ValueError, match="refused"):
        W.run_job({"id": 2, "kind": "revise", "client": "rosa", "slot_id": "w01-s1", "payload": {"argv": ["spine.revise", "run", "rosa", "w09-s9"]}}, CFG)
    assert revise.status("rosa", "w01-s1")["state"] == "failed"
    (env / "clients" / "rosa" / "posts" / "w01-s1" / "caption.writing").touch()
    with pytest.raises(ValueError, match="refused"):
        W.run_job({"id": 3, "kind": "caption", "client": "rosa", "slot_id": "w01-s1", "payload": {"argv": ["spine.caption", "write", "rosa", "w09-s9"]}}, CFG)
    assert not (env / "clients" / "rosa" / "posts" / "w01-s1" / "caption.writing").exists()
    evil = env / "clients" / "rosa" / "evil" / "caption.writing"   # where posts/../evil would land
    evil.parent.mkdir()
    evil.touch()   # a slot that is a path marks nothing
    with pytest.raises(ValueError, match="refused"):
        W.run_job({"id": 4, "kind": "caption", "client": "rosa", "slot_id": "../evil", "payload": {"argv": ["spine.caption", "write", "rosa", "w09-s9"]}}, CFG)
    assert evil.exists()
    # a client that is a path: refused, and no status is written anywhere
    before = sorted(str(x) for x in env.rglob("*"))
    with pytest.raises(ValueError, match="refused"):
        W.run_job({"id": 5, "kind": "plan", "client": "../x", "slot_id": None, "payload": {"argv": ["spine.week", "prepare", "rosa", "2026-W10"]}}, CFG)
    assert sorted(str(x) for x in env.rglob("*")) == before


def test_upload_puts_the_video_the_cover_and_the_text_files(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "w01-s1"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"vid")
    (sd / "cover.jpg").write_bytes(b"jpg")
    (sd / "caption.txt").write_text("Hi\n")
    (sd / "meta.json").write_text('{"is_ai_generated": true}\n')
    f = fake(monkeypatch, (200, {"key": "rosa/w01-s1/aa.mp4"}), (200, {"key": "rosa/w01-s1/bb.jpg"}), (200, {"result": True}))
    assert W.run_job({"id": 1, "kind": "upload", "client": "rosa", "slot_id": "w01-s1"}, CFG) == {
        "keys": {"video": "rosa/w01-s1/aa.mp4", "cover": "rosa/w01-s1/bb.jpg", "files": ["caption.txt", "meta.json"]}}
    method, url, body, headers = f.calls[0]
    assert (method, url, body) == ("PUT", "http://w/api/media/rosa/w01-s1/video", b"vid")
    assert headers["Content-type"] == "video/mp4" and headers["Content-length"] == "3"
    assert f.calls[1][1].endswith("/cover") and f.calls[1][3]["Content-type"] == "image/jpeg"
    assert f.calls[2][:3] == ("POST", "http://w/api/db/rosa/set_files", {"slot_id": "w01-s1", "files": {"caption.txt": "Hi\n", "meta.json": '{"is_ai_generated": true}\n'}})
    (sd / "video.mp4").unlink()
    with pytest.raises(FileNotFoundError):
        W.upload("rosa", "w01-s1", CFG)


def test_enqueue_and_push_files(env, monkeypatch):
    f = fake(monkeypatch, (200, {"id": 5}), (200, {"result": True}))
    assert J.enqueue("upload", "rosa", "w01-s1") == 5
    assert f.calls[0][2] == {"kind": "upload", "client": "rosa", "slot_id": "w01-s1", "payload": None}
    sd = env / "clients" / "rosa" / "posts" / "w01-s1"
    sd.mkdir()
    assert J.push_files("rosa", "w01-s1") == {} and len(f.calls) == 1   # nothing to send, no request
    (sd / "first_comment.txt").write_text("Which spot?\n")
    assert J.push_files("rosa", "w01-s1") == {"first_comment.txt": "Which spot?\n"}
    assert f.calls[1][2] == {"slot_id": "w01-s1", "files": {"first_comment.txt": "Which spot?\n"}}


def test_pull_slot_writes_the_online_files(env, monkeypatch):
    f = fake(monkeypatch, (200, {"result": {"caption.txt": "Online\n", "meta.json": "{}\n", "../../evil.txt": "x"}}))
    assert PULL_SLOT("rosa", "new-1") == ["caption.txt", "meta.json"]   # only the post's files, never a path
    sd = env / "clients" / "rosa" / "posts" / "new-1"   # made on the way: a slot planned elsewhere
    assert (sd / "caption.txt").read_text() == "Online\n" and (sd / "meta.json").read_text() == "{}\n"
    assert not (env / "clients" / "evil.txt").exists()
    assert f.calls[0][:3] == ("POST", "http://w/api/db/rosa/files", {"slot_id": "new-1"})
    # a job's pull: the client's files, then the slot's; the network is tried again, a refusal is not
    import urllib.error
    pulled = []
    monkeypatch.setattr(C, "pull", lambda name: pulled.append(name) or [])

    def flaky(client, slot):
        pulled.append(slot)
        if len(pulled) < 3:
            raise urllib.error.URLError("down")
        return []

    monkeypatch.setattr(W, "pull_slot", flaky)
    slept = []
    W.pull("rosa", "s", sleep=slept.append)
    assert pulled == ["rosa", "s", "rosa", "s"] and slept == [W.PULL_WAIT]
    monkeypatch.setattr(W, "pull_slot", lambda c, s: (_ for _ in ()).throw(R.RemoteError(403, "x")))
    with pytest.raises(RuntimeError, match="could not pull"):
        W.pull("rosa", "s", sleep=slept.append)
    assert slept == [W.PULL_WAIT]


def test_push_changed_sends_only_what_the_job_wrote(env, monkeypatch):
    import os
    import time
    posts = env / "clients" / "rosa" / "posts"
    for s in ("a", "b"):
        (posts / s).mkdir()
        (posts / s / "caption.txt").write_text(f"{s}\n")
        (posts / s / "meta.json").write_text("{}\n")
        for p in (posts / s).iterdir():
            os.utime(p, (time.time() - 60, time.time() - 60))
    since = time.time() - 30
    (posts / "b" / "caption.txt").write_text("new b\n")
    f = fake(monkeypatch, (200, {"result": True}))
    assert PUSH_CHANGED("rosa", since) == {"b": ["caption.txt"]}
    assert f.calls[0][:3] == ("POST", "http://w/api/db/rosa/set_files", {"slot_id": "b", "files": {"caption.txt": "new b\n"}})


def test_before_writes_the_status_the_dashboard_would_have(env, monkeypatch):
    from spine import formats, manual, revise
    sd = env / "clients" / "rosa" / "posts" / "s"
    sd.mkdir()
    (sd / "meta.json").write_text('{"film": {"engine": "html", "dir": "nowhere"}, "title": "T"}\n')
    (sd / "brief.md").write_text("old\n")
    produce = ["spine.manual", "produce", "rosa", "s"]
    with pytest.raises(ValueError, match="no prompt"):   # nothing moves for an empty prompt
        BEFORE("produce", "rosa", "s", produce, {"prompt": " "})
    assert (sd / "brief.md").exists() and not (sd / "versions").exists()
    BEFORE("produce", "rosa", "s", produce, {"prompt": " A wave ", "engine": "html"})
    st = revise.status("rosa", "s")
    assert st["state"] == "running" and st["kind"] == "new" and st["notes"] == "A wave"
    assert (sd / "prompt.txt").read_text() == "A wave\n" and not (sd / "brief.md").exists()
    assert not (sd / "versions").exists()   # operator 2026-12-04: the old cut is deleted; no notes, no version
    meta = json.loads((sd / "meta.json").read_text())
    assert "film" not in meta and meta["engine_choice"] == "html" and meta["title"] == "T"
    # the same prompt again after a failure is the Worker's retry: the half-made plan stays, nothing moves
    revise._write_status("rosa", "s", state="failed")
    (sd / "brief.md").write_text("planned\n")
    BEFORE("produce", "rosa", "s", produce, {"prompt": "A wave"})
    assert (sd / "brief.md").exists() and not (sd / "versions" / "v2").exists() and revise.status("rosa", "s")["state"] == "running"
    # revise: notes open a round; the same notes again after a failure past the edit only render again
    rev = ["spine.revise", "run", "rosa", "s"]
    BEFORE("revise", "rosa", "s", rev, {"notes": "louder"})
    st = revise.status("rosa", "s")
    assert st["notes"] == "louder" and [r["notes"] for r in st["rounds"]] == ["louder"] and not st["skip_edit"]
    revise._write_status("rosa", "s", state="failed", step="rendering")
    BEFORE("revise", "rosa", "s", rev, {"notes": "louder"})
    st = revise.status("rosa", "s")
    assert st["state"] == "running" and st["skip_edit"] is True and len(st["rounds"]) == 1
    BEFORE("formats", "rosa", "s", ["spine.formats", "make", "rosa", "s", "16x9", "1x1"], {})
    assert formats.status("rosa", "s")["wanted"] == ["16x9", "1x1"] and formats.status("rosa", "s")["current"] == "16x9"
    monkeypatch.setattr(week, "free_slot_times", lambda c, w, own=False: ["t1", "t2"])
    BEFORE("plan", "rosa", None, ["spine.week", "prepare", "rosa", "2026-W10"], {"instructions": "surf ", "engine": "remotion"})
    st = week.status("rosa", "2026-W10")
    assert st["state"] == "running" and st["total"] == 2 and st["instructions"] == "surf" and st["engine"] == "remotion"


def test_spec_downloads_the_file_and_checks_it(env, monkeypatch):
    from spine.publisher import spec_check
    seen = []
    monkeypatch.setattr(spec_check, "check_file", lambda p: seen.append(p.read_bytes()) or ["too long"])
    f = fake(monkeypatch, (200, b"bytes-of-video"))
    assert W.run_job({"id": 2, "kind": "spec", "client": "rosa", "slot_id": "w01-s1"}, CFG) == {"issues": ["too long"]}
    assert f.calls[0][:2] == ("GET", "http://w/api/media/rosa/w01-s1/video") and seen == [b"bytes-of-video"]


def test_spawn_enqueues_with_a_worker_and_forks_without(env, monkeypatch, tmp_path):
    f = fake(monkeypatch, (200, {"id": 3}))
    log = tmp_path / "x.log"
    assert J.spawn("revise", "rosa", "s", ["spine.revise", "run", "rosa", "s"], log) == 3
    assert f.calls[0][2] == {"kind": "revise", "client": "rosa", "slot_id": "s", "payload": {"argv": ["spine.revise", "run", "rosa", "s"]}}
    assert not log.exists()
    monkeypatch.setenv("TACHYON_API", "")
    forked = []
    monkeypatch.setattr(subprocess, "Popen", lambda cmd, **kw: forked.append((cmd, kw)))
    assert J.spawn("revise", "rosa", "s", ["spine.revise", "run", "rosa", "s"], log) is None
    assert forked[0][0] == [sys.executable, "-m", "spine.revise", "run", "rosa", "s"] and forked[0][1]["start_new_session"]
    assert log.exists()


def test_login_checks_the_session_and_saves_it(env, monkeypatch):
    monkeypatch.delenv("TACHYON_API")
    monkeypatch.delenv("TACHYON_HOST")
    f = fake(monkeypatch, (200, {"profile": {"email": "alice@example.com"}, "clients": ["rosa"], "admin": False}))
    p = W.login("http://w/", "tok")
    assert f.calls[0][:2] == ("GET", "http://w/me") and f.calls[0][3]["Authorization"] == "Bearer tok"
    cfg = json.loads(p.read_text())
    assert cfg["api"] == "http://w" and cfg["token"] == "tok" and cfg["host"] == W.host_id()
    assert R.config() == cfg
    assert oct(p.stat().st_mode)[-3:] == "600"


def test_run_stops_when_the_session_is_dead(env, monkeypatch):
    # an idle poll, then the video sync's read (nothing), the music sync's tracks.json, then the dead session
    fake(monkeypatch, (200, {"clients": ["rosa"], "dropped": []}), (204, None), (200, {"result": []}), (200, {"ok": True}), (401, {"error": "auth"}))
    slept = []
    assert W.run(CFG, sleep=slept.append) == 3
    assert slept == [W.POLL]


def test_a_spawn_that_cannot_reach_the_worker_leaves_no_running_status(env, monkeypatch, tmp_path):
    import urllib.error
    from spine import manual, revise
    monkeypatch.setattr(R, "opener", lambda req, timeout=0: (_ for _ in ()).throw(urllib.error.URLError("down")))
    sd = env / "clients" / "rosa" / "posts" / "s"
    sd.mkdir()
    (sd / "prompt.txt").write_text("x\n")
    with pytest.raises(OSError):
        manual.start("rosa", "s")
    assert revise.status("rosa", "s")["state"] == "failed" and "could not start" in revise.status("rosa", "s")["error"]
    with pytest.raises(OSError):
        manual.write_caption("rosa", "s")
    assert not (sd / "caption.writing").exists()
    with pytest.raises(OSError):
        revise.start("rosa", "s", "notes")
    assert revise.status("rosa", "s")["state"] == "failed"
    monkeypatch.setattr(week, "free_slot_times", lambda c, w: [])
    with pytest.raises(OSError):
        week.start("rosa", "2026-W10", "")
    assert week.status("rosa", "2026-W10")["state"] == "failed"


# ── against the Worker in Miniflare ──────────────────────────────────────────

def test_end_to_end_a_job_round_trip(worker, env, monkeypatch):
    monkeypatch.setenv("TACHYON_API", worker["url"])
    monkeypatch.setenv("TACHYON_TOKEN", worker["token"])
    monkeypatch.setenv("TACHYON_HOST", "pc-e2e")
    monkeypatch.setattr(C, "pull", REAL_PULL)   # the real pull against the real Worker: grants.yaml from the row
    for name, real in (("pull_slot", PULL_SLOT), ("push_changed", PUSH_CHANGED), ("before", BEFORE)):
        monkeypatch.setattr(W, name, real)
    from spine.db import RemoteDB
    cfg = R.config()
    sd = env / "clients" / "rosa" / "posts" / "e2e-1"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"old")
    (sd / "meta.json").write_text("{}\n")
    RemoteDB("rosa").create_post("e2e-1", "rosa")
    RemoteDB("rosa").set_files("e2e-1", {"caption.txt": "Edited online\n"})
    assert W.register(cfg)["clients"] == ["rosa"]
    job_id = J.enqueue("produce", "rosa", "e2e-1", {"argv": ["spine.manual", "produce", "rosa", "e2e-1"], "prompt": "A wave"})
    assert isinstance(job_id, int)
    jobs = R.call("GET", "/api/jobs?client=rosa&slot=e2e-1", cfg=cfg)["jobs"]
    assert [j["state"] for j in jobs] == ["queued"]
    ran = []

    def runner(cmd, **kw):
        ran.append(cmd)
        assert (sd / "caption.txt").read_text() == "Edited online\n"   # the online edit is on disk before the job
        assert not (sd / "video.mp4").exists() and not list(sd.rglob("*.mp4"))   # Generate New deleted the old cut, kept no copy
        (sd / "video.mp4").write_bytes(b"vid")
        (sd / "first_comment.txt").write_text("From the job\n")
        return subprocess.CompletedProcess(cmd, 0)

    assert W.once(cfg, runner=runner) is True
    assert ran == [[sys.executable, "-m", "spine.manual", "produce", "rosa", "e2e-1"]]
    job = R.call("GET", "/api/jobs?client=rosa&slot=e2e-1", cfg=cfg)["jobs"][0]
    assert job["state"] == "done" and job["holder"] == "pc-e2e"
    result = json.loads(job["result"])
    assert result["media"]["sha"] == hashlib.sha256(b"vid").hexdigest()
    assert {"first_comment.txt", "meta.json"} <= set(result["files"]["e2e-1"])   # what the job and the stash wrote went up
    online = RemoteDB("rosa").files("e2e-1")
    assert online["caption.txt"] == "Edited online\n" and online["first_comment.txt"] == "From the job\n"
    assert json.loads(online["meta.json"])["engine_choice"] == "html"
    assert "ig_user_id" in (env / "clients" / "rosa" / "grants.yaml").read_text()   # pulled from the row before the job
    assert W.once(cfg) is False


def test_sync_videos_sends_a_new_or_changed_cut_and_nothing_else(env, monkeypatch):
    posts = env / "clients" / "rosa" / "posts"
    for slot, data in (("s1", b"new"), ("s2", b"same"), ("s3", b"recut"), ("s5", b"live"), ("s6", b"old"), ("s7", b"big")):
        (posts / slot).mkdir()
        (posts / slot / "video.mp4").write_bytes(data)
    (posts / "s1" / "cover.jpg").write_bytes(b"c1")   # goes with s1's new cut
    (posts / "s5" / "cover.jpg").write_bytes(b"c5")   # published, no cover online: the thumbnail
    (posts / "s2" / "cover.jpg").write_bytes(b"c2")   # its cover is online already
    (posts / "s7" / "cover.jpg").write_bytes(b"c7")   # its video was refused (R2 full): the cover waits too
    same = W.sha256(posts / "s2" / "video.mp4")
    old = time.time() - W.SETTLE - 5
    for v in posts.glob("*/video.mp4"):
        os.utime(v, (old, old))   # settled: not mid-render
    row = lambda slot, state="APPROVED", **kw: {"slot_id": slot, "state": state, "r2_key": None, "r2_sha": None, "ig_media_id": None, "cover_key": None, **kw}
    rows = [
        row("s1"),                                          # never sent
        row("s2", r2_key="k2", r2_sha=same, cover_key="c"),  # the cut in R2
        row("s3", "QUEUED", r2_key="k3", r2_sha="0" * 64),   # re-rendered since
        row("s4"),                                          # no file on this PC
        row("s5", "PUBLISHED", ig_media_id="123"),           # published: its cover only
        row("s6", r2_key="k6"),                              # sent from a browser
        row("s7"),                                          # R2 full: the others still go
        row("s8", "NEEDS_APPROVAL"),                        # unpublished too, but its file is mid-render
    ]
    (posts / "s8").mkdir()
    (posts / "s8" / "video.mp4").write_bytes(b"half")
    f = fake(monkeypatch, (200, {"result": rows}), (200, {"key": "v1"}), (200, {"key": "c1"}), (409, {"error": "changed"}),
             (200, {"key": "c5"}), (507, {"error": "storage"}))
    assert W.sync_videos(["rosa"], CFG) == ["rosa/s1", "rosa/s5 cover"]   # s3 refused (publishing): next round
    puts = [c[1].removeprefix("http://w/api/media/rosa/") for c in f.calls if c[0] == "PUT"]
    assert puts == ["s1/video", "s1/cover", "s3/video", "s5/cover", "s7/video"]
    first = [c for c in f.calls if c[0] == "PUT"][0]
    assert first[2] == b"new" and first[3]["X-sha256"] == W.sha256(posts / "s1" / "video.mp4")


def test_sync_videos_a_refused_cover_is_retried_and_logged_once(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "s5"
    sd.mkdir()
    (sd / "cover.jpg").write_bytes(b"c5")
    rows = [{"slot_id": "s5", "state": "PUBLISHED", "ig_media_id": "1", "r2_key": None, "r2_sha": None, "cover_key": None}]
    said = []
    monkeypatch.setattr(W, "say", said.append)
    W._warned.clear()
    fake(monkeypatch, (200, {"result": rows}), (409, {"error": "changed"}), (200, {"result": rows}), (409, {"error": "changed"}),
         (200, {"result": rows}), (200, {"key": "c"}))
    assert W.sync_videos(["rosa"], CFG) == [] and W.sync_videos(["rosa"], CFG) == []
    assert len(said) == 1 and "cover not sent" in said[0]
    assert W.sync_videos(["rosa"], CFG) == ["rosa/s5 cover"] and not W._warned


def test_a_track_job_mixes_the_song_picked_online_and_sends_the_meta(env, monkeypatch):
    from spine import tracks as T
    sd = env / "clients" / "rosa" / "posts" / "w01-s1"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"vid")
    picked = []

    def set_track(client, slot, tid, given):
        picked.append((client, slot, tid, given["preview"]))
        (sd / "meta.json").write_text('{"track": "%s"}\n' % tid)
    monkeypatch.setattr(T, "set_track", set_track)
    song = {"audio_id": "123", "title": "A Big Mess", "artist": "TrackTribe", "preview": "https://video-lga3-1.xx.fbcdn.net/a.m4a"}
    other = env / "clients" / "rosa" / "posts" / "w01-s2"
    other.mkdir()
    (other / "video.mp4").write_bytes(b"other")   # not this job's: left to the loop's sync
    row = lambda slot: {"slot_id": slot, "state": "NEEDS_APPROVAL", "r2_key": None, "r2_sha": None, "ig_media_id": None, "cover_key": "c"}
    f = fake(monkeypatch, (200, {"result": True}), (200, {"result": [row("w01-s1"), row("w01-s2")]}), (200, {"key": "v"}))
    job = {"id": 3, "kind": "track", "client": "rosa", "slot_id": "w01-s1", "payload": json.dumps({"track": song})}
    out = W.run_job(job, CFG)
    assert picked == [("rosa", "w01-s1", "ig:123", song["preview"])]
    assert out["track"] == "ig:123" and out["files"] == ["meta.json"] and out["media"]["size"] == 3
    assert f.calls[0][2] == {"slot_id": "w01-s1", "files": {"meta.json": '{"track": "ig:123"}\n'}}
    # the new cut goes up inside the job (no settle wait): the page waiting on the job then plays it
    puts = [(c[1], c[2]) for c in f.calls if c[0] == "PUT"]
    assert puts == [("http://w/api/media/rosa/w01-s1/video", b"vid")]
    # a cut first sent from a browser (no sha) is replaced by the mix too; a failed send does not fail the mix
    f = fake(monkeypatch, (200, {"result": True}), (200, {"result": [{**row("w01-s1"), "r2_key": "k"}]}), (200, {"key": "v"}))
    W.run_job(job, CFG)
    assert [c[1] for c in f.calls if c[0] == "PUT"] == ["http://w/api/media/rosa/w01-s1/video"]
    f = fake(monkeypatch, (200, {"result": True}), (500, {"error": "internal"}))
    assert W.run_job(job, CFG)["track"] == "ig:123"
    for bad in ({**song, "preview": "https://evil.example/a.m4a"}, {**song, "preview": "http://video.xx.fbcdn.net/a"}, {**song, "audio_id": "1;rm"}):
        with pytest.raises(ValueError):
            W.run_job({**job, "payload": json.dumps({"track": bad})}, CFG)
    (sd / "video.mp4").unlink()
    with pytest.raises(FileNotFoundError):
        W.run_job(job, CFG)


def test_an_instagram_song_is_taken_only_from_instagram(env):
    from spine import tracks as T
    ok = {"audio_id": "5", "preview": "https://video.xx.fbcdn.net/a.m4a", "cover": "https://evil.example/c.jpg",
          "link": "https://www.instagram.com/reels/audio/5"}
    t = T.ig_track(ok)
    assert t["cover"] is None and t["link"] == ok["link"] and t["preview"] == ok["preview"]
    assert T.ig_track({**ok, "link": "https://evil.example/x"})["link"] is None
    for bad in ({**ok, "preview": ""}, {**ok, "preview": "https://fbcdn.net.evil.example/a"}):
        with pytest.raises(ValueError):
            T.ig_track(bad)
    (env / "clients" / "rosa" / "posts" / "s").mkdir()

    class Resp(io.BytesIO):
        def __init__(self, data, final): super().__init__(data); self.final = final
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def geturl(self): return self.final
    away = lambda u, timeout: Resp(b"x", "https://evil.example/a.m4a")  # noqa: E731
    assert T.fetch_ig_preview("rosa", "s", ok["preview"], opener=away) is None
    stay = lambda u, timeout: Resp(b"song", "https://video-2.xx.fbcdn.net/a.m4a")  # noqa: E731
    assert T.fetch_ig_preview("rosa", "s", ok["preview"], opener=stay).read_bytes() == b"song"


def test_sync_music_sends_the_library_its_mp3s_and_the_icon_once(env, monkeypatch):
    from spine import tracks as T
    d = env / "clients" / "rosa" / "assets" / "music"
    d.mkdir(parents=True)
    (d / "a.mp3").write_bytes(b"mp3")
    (d / "b.wav").write_bytes(b"wav")
    (d / "tracks.yaml").write_text("ig_queries: [surf rock]\ntracks:\n- {id: a, title: A, artist: X, mood: m, file: a.mp3, duration: 61}\n- {id: b, title: B, file: b.wav}\n")
    (env / "clients" / "rosa" / "assets" / "icon.png").write_bytes(b"png")
    monkeypatch.setattr(T, "ROOT", env)
    f = fake(monkeypatch, (200, {"ok": True}), (200, {"ok": True}), (200, {"ok": True}))
    assert W.sync_music(["rosa"], CFG) == ["rosa/tracks.json", "rosa/a.mp3", "rosa/icon.png"]
    urls = [c[1] for c in f.calls]
    assert urls == ["http://w/api/music/rosa/tracks.json", "http://w/api/music/rosa/a.mp3", "http://w/api/avatar/rosa"]
    lib = f.calls[0][2]   # the fake decodes a JSON body
    assert lib["ig_queries"] == ["surf rock"]
    assert lib["tracks"] == [{"id": "a", "title": "A", "artist": "X", "mood": "m", "duration": 61, "file": "a.mp3"},
                             {"id": "b", "title": "B", "artist": None, "mood": None, "duration": None, "file": None}]   # a wav: no preview
    assert W.sync_music(["rosa"], CFG) == [] and len(f.calls) == 3   # nothing changed: nothing sent
    (d / "a.mp3").write_bytes(b"mp3 v2")
    fake(monkeypatch, (200, {"ok": True}))
    assert W.sync_music(["rosa"], CFG) == ["rosa/a.mp3"]


def test_sync_music_skips_what_the_worker_refuses_and_keys_by_worker(env, monkeypatch):
    from spine import tracks as T
    d = env / "clients" / "rosa" / "assets" / "music"
    d.mkdir(parents=True)
    (d / "my song.mp3").write_bytes(b"x")   # a space: not a name the Worker takes, so no preview
    (d / "ok.mp3").write_bytes(b"ok")
    (d / "tracks.yaml").write_text("tracks:\n- {id: s, title: S, file: my song.mp3}\n- {id: o, title: O, file: ok.mp3}\n")
    monkeypatch.setattr(T, "ROOT", env)
    f = fake(monkeypatch, (200, {"ok": True}), (400, {"error": "name"}))
    assert W.sync_music(["rosa"], CFG) == ["rosa/tracks.json", "rosa/ok.mp3 refused"]
    assert [r["file"] for r in f.calls[0][2]["tracks"]] == [None, "ok.mp3"]
    assert W.sync_music(["rosa"], CFG) == [] and len(f.calls) == 2   # refused: not again until the file changes
    (d / "ok.mp3").write_bytes(b"ok v2")
    f = fake(monkeypatch, (429, {"error": "slow down"}))   # a passing refusal: tried again next round
    assert W.sync_music(["rosa"], CFG) == []
    f = fake(monkeypatch, (200, {"ok": True}))
    assert W.sync_music(["rosa"], CFG) == ["rosa/ok.mp3"]
    other = {**CFG, "api": "http://other"}
    f = fake(monkeypatch, (200, {"ok": True}), (200, {"ok": True}))
    assert W.sync_music(["rosa"], other) == ["rosa/tracks.json", "rosa/ok.mp3"]   # another Worker gets it all


def test_sync_formats_sends_each_format_of_the_current_cut_once_and_takes_a_stale_one_down(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "s"
    sd.mkdir()
    old = time.time() - 600
    (sd / "video.mp4").write_bytes(b"reel")
    os.utime(sd / "video.mp4", (old - 60, old - 60))
    (sd / "video-16x9.mp4").write_bytes(b"wide")
    os.utime(sd / "video-16x9.mp4", (old, old))
    (sd / "video-1x1.mp4").write_bytes(b"square, from an older cut")
    os.utime(sd / "video-1x1.mp4", (old - 120, old - 120))
    f = fake(monkeypatch, (200, {"key": "k"}))
    assert W.sync_formats(["rosa", "acme"], CFG) == ["rosa/s 16:9"]
    method, url, body, headers = f.calls[0]
    assert (method, url, body) == ("PUT", "http://w/api/media/rosa/s/video-16x9", b"wide")
    assert headers["X-sha256"] == hashlib.sha256(b"wide").hexdigest() and headers["Content-type"] == "video/mp4"
    assert W.sync_formats(["rosa"], CFG) == [] and len(f.calls) == 1   # sent: not again
    # the reel is cut again: the format is of an older cut now, so it comes down
    (sd / "video.mp4").write_bytes(b"reel v2")
    f = fake(monkeypatch, (200, {"ok": True}))
    assert W.sync_formats(["rosa"], CFG) == []
    assert f.calls[0][:2] == ("DELETE", "http://w/api/media/rosa/s/video-16x9")
    assert W.sync_formats(["rosa"], CFG) == [] and len(f.calls) == 1
    # made again from the new cut, but still being written: next round. `only` (its job just ended) sends it now
    (sd / "video-16x9.mp4").write_bytes(b"wide v2")
    assert W.sync_formats(["rosa"], CFG) == []
    assert W.sync_formats(["rosa"], CFG, "other") == []
    f = fake(monkeypatch, (200, {"key": "k2"}))
    assert W.sync_formats(["rosa"], CFG, "s") == ["rosa/s 16:9"]
    assert f.calls[0][2] == b"wide v2"
    f = fake(monkeypatch, (200, {"key": "k3"}))
    assert W.sync_formats(["rosa"], {**CFG, "api": "http://other"}, "s") == ["rosa/s 16:9"]   # another Worker gets its own


def test_sync_formats_keeps_an_old_file_here_and_a_refused_one_until_it_changes(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "s"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"reel")
    long_ago = time.time() - W.FORMAT_KEEP - 3600
    os.utime(sd / "video.mp4", (long_ago - 60, long_ago - 60))
    (sd / "video-16x9.mp4").write_bytes(b"wide")
    os.utime(sd / "video-16x9.mp4", (long_ago, long_ago))
    f = fake(monkeypatch)
    assert W.sync_formats(["rosa"], CFG) == [] and f.calls == []   # the Worker has dropped one this old: not sent again
    recent = time.time() - 600
    os.utime(sd / "video-16x9.mp4", (recent, recent))
    f = fake(monkeypatch, (507, {"error": "storage"}))   # R2 near its cap: the reels first
    assert W.sync_formats(["rosa"], CFG) == []
    f = fake(monkeypatch, (404, {"error": "slot"}))      # tried again; no such post online: not until the file changes
    assert W.sync_formats(["rosa"], CFG) == [] and len(f.calls) == 1
    f = fake(monkeypatch)
    assert W.sync_formats(["rosa"], CFG) == [] and f.calls == []
    (sd / "video-16x9.mp4").unlink()   # a refused one that is gone was never up: nothing to take down
    assert W.sync_formats(["rosa"], CFG) == [] and f.calls == []
    # a refused sign-in is the loop's to hear, and what went up before it is remembered
    (sd / "video-16x9.mp4").write_bytes(b"wide v2")
    os.utime(sd / "video-16x9.mp4", (recent, recent))
    s2 = env / "clients" / "rosa" / "posts" / "t"
    s2.mkdir()
    for name, at in (("video.mp4", recent - 60), ("video-1x1.mp4", recent)):
        (s2 / name).write_bytes(b"x")
        os.utime(s2 / name, (at, at))
    f = fake(monkeypatch, (200, {"key": "k"}), (401, {"error": "session"}))
    with pytest.raises(R.RemoteError):
        W.sync_formats(["rosa"], CFG)
    f = fake(monkeypatch, (200, {"key": "k"}))
    assert W.sync_formats(["rosa"], CFG) == ["rosa/t 1:1"] and len(f.calls) == 1   # s went up before the 401: not again
    # the posts folder not there (a disk not mounted): nothing is taken down
    (env / "clients" / "rosa" / "posts").rename(env / "clients" / "rosa" / "posts.away")
    f = fake(monkeypatch)
    assert W.sync_formats(["rosa"], CFG) == [] and f.calls == []


def test_a_formats_job_sends_its_formats_before_it_reports_done(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "s"
    sd.mkdir()
    (sd / "video.mp4").write_bytes(b"reel")
    past = time.time() - 60
    os.utime(sd / "video.mp4", (past, past))
    monkeypatch.setattr(W, "sync_videos", lambda clients, cfg, only=None: [])

    cuts = []

    def render(cmd, **kw):
        cuts.append(1)
        (sd / "video-16x9.mp4").write_bytes(b"wide %d" % len(cuts))
        return subprocess.CompletedProcess(cmd, 0)

    job = {"id": 5, "kind": "formats", "client": "rosa", "slot_id": "s", "payload": {"argv": ["spine.formats", "make", "rosa", "s", "16x9"]}}
    f = fake(monkeypatch, (200, job), (200, {"key": "k"}), (200, {"ok": True}))
    assert W.once(CFG, runner=render) is True
    assert [(c[0], c[1]) for c in f.calls] == [("GET", "http://w/api/jobs/next?host=pc-a"), ("PUT", "http://w/api/media/rosa/s/video-16x9"),
                                              ("POST", "http://w/api/jobs/5/done")]
    assert f.calls[1][2] == b"wide 1"
    # an upload that fails does not fail the job: the loop's sync sends it later
    f = fake(monkeypatch, (200, job), (507, {"error": "storage"}), (200, {"ok": True}))
    assert W.once(CFG, runner=render) is True
    assert [(c[0], c[1]) for c in f.calls][1:] == [("PUT", "http://w/api/media/rosa/s/video-16x9"), ("POST", "http://w/api/jobs/5/done")]
    assert f.calls[2][2]["result"]["returncode"] == 0


def test_sync_videos_sends_the_story_cut_once(env, monkeypatch):
    sd = env / "clients" / "rosa" / "posts" / "s1"
    sd.mkdir(parents=True)
    (sd / "video-story.mp4").write_bytes(b"story")
    old = time.time() - W.SETTLE - 5
    os.utime(sd / "video-story.mp4", (old, old))
    sha = W.sha256(sd / "video-story.mp4")
    row = {"slot_id": "s1", "state": "APPROVED", "r2_key": None, "r2_sha": None, "ig_media_id": None, "cover_key": "c", "story_sha": None}
    f = fake(monkeypatch, (200, {"result": [row]}), (200, {"key": "st"}))
    assert W.sync_videos(["rosa"], CFG) == ["rosa/s1 story"]
    put = [c for c in f.calls if c[0] == "PUT"][0]
    assert put[1].endswith("/s1/story") and put[2] == b"story" and put[3]["X-sha256"] == sha
    f = fake(monkeypatch, (200, {"result": [row | {"story_sha": sha}]}))   # the same cut is in R2: nothing goes
    assert W.sync_videos(["rosa"], CFG) == []
    assert not [c for c in f.calls if c[0] == "PUT"]


def test_before_from_brief_makes_a_week_video_without_moving_anything(env, monkeypatch):
    from spine import revise
    sd = env / "clients" / "rosa" / "posts" / "w"
    sd.mkdir()
    produce = ["spine.manual", "produce", "rosa", "w"]
    with pytest.raises(ValueError, match="no brief"):
        BEFORE("produce", "rosa", "w", produce, {"from_brief": True})
    # planned on another PC: brief.md stayed there; the pulled meta.json carries the brief
    (sd / "meta.json").write_text(json.dumps({"title": "Waimea", "hook_formula": "A bay", "angle": "The brief.\n"}))
    BEFORE("produce", "rosa", "w", produce, {"from_brief": True})
    assert (sd / "brief.md").read_text() == "# Waimea\n\nHook: A bay\n\nThe brief.\n"
    (sd / "brief.md").write_text("the week's brief\n")
    BEFORE("produce", "rosa", "w", produce, {"from_brief": True})
    st = revise.status("rosa", "w")
    assert st["state"] == "running" and st["kind"] == "new" and st["notes"] == ""
    assert (sd / "brief.md").exists() and not (sd / "versions").exists() and not (sd / "prompt.txt").exists()


def test_a_plan_job_result_names_the_videos_it_could_not_make(env, monkeypatch):
    from spine import week as WK
    fake(monkeypatch, (200, {"result": True}))
    WK._status("rosa", "2026-W10", state="done", failed=[{"slot": "2026-w10-03", "error": "claude failed: limit"}])
    ok = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0)  # noqa: E731
    job = {"id": 12, "kind": "plan", "client": "rosa", "slot_id": None, "payload": {"argv": ["spine.week", "prepare", "rosa", "2026-W10"]}}
    assert W.run_job(job, CFG, runner=ok)["failed"] == [{"slot": "2026-w10-03", "error": "claude failed: limit"}]


# ── the PC's own token, and a refused sign-in (the 2026-12-10 stop: a dashboard Sign out ended the PC) ──

def token(exp_in: float, k: str | None = None) -> str:
    """A token as the Worker mints it (deploy/worker/src/session.ts), unsigned: the PC only reads it."""
    said = {"sub": "1", "exp": int((time.time() + exp_in) * 1000), "ep": 0, **({"k": k} if k else {})}
    return "v1." + base64.urlsafe_b64encode(json.dumps(said).encode()).decode().rstrip("=") + ".sig"


DAY = 24 * 3600


def test_the_pc_swaps_a_session_token_for_its_own_and_asks_again_before_it_runs_out(env, monkeypatch):
    own = token(180 * DAY, "h")
    f = fake(monkeypatch, (200, {"token": own}))
    cfg = {**CFG, "token": token(100 * DAY)}   # what `login` saved: a session token, dead at the next Sign out
    assert W.renew(cfg) is True and cfg["token"] == own
    assert f.calls[0][:3] == ("POST", "http://w/api/hosts/token", {"host": "pc-a"})
    assert W.renew(cfg) is False and len(f.calls) == 1   # its own, 180 days left: nothing to ask
    late = {**CFG, "token": token(80 * DAY, "h")}
    f = fake(monkeypatch, (200, {"token": own}))
    assert W.renew(late) is True and late["token"] == own   # under 90 days left
    f = fake(monkeypatch)
    assert W.renew({**CFG}) is False and W.renew({**CFG, "token": "v1.!!.x"}) is False and f.calls == []   # not a token it can read


def test_the_pcs_own_token_goes_into_worker_json_for_the_jobs_and_the_cron(env, monkeypatch):
    monkeypatch.delenv("TACHYON_API")
    cfg = {"api": "http://w", "token": token(100 * DAY), "host": "pc-a"}
    p = R.save_config(cfg)
    own = token(180 * DAY, "h")
    fake(monkeypatch, (200, {"token": own}))
    assert W.renew(cfg) is True
    assert json.loads(p.read_text()) == {"api": "http://w", "token": own, "host": "pc-a"} and R.config()["token"] == own
    assert oct(p.stat().st_mode)[-3:] == "600"


def test_a_worker_that_cannot_give_the_token_does_not_keep_the_pc_from_its_jobs(env, monkeypatch):
    cfg = {**CFG, "token": token(100 * DAY)}
    fake(monkeypatch, (404, {"error": "not found"}))   # a Worker older than the route
    W.own_token(cfg)
    assert "own token not given: 404" in (W.log_dir() / "worker.log").read_text()
    fake(monkeypatch, (401, {"error": "auth"}))
    with pytest.raises(R.RemoteError):   # a refused sign-in is the loop's to hear
        W.own_token(cfg)


def test_a_refused_sign_in_is_asked_again_and_a_new_login_is_read_without_a_restart(env, monkeypatch):
    class Stop(Exception):
        pass

    slept = []

    def sleep(s):
        slept.append(s)
        if len(slept) == 1:
            monkeypatch.setenv("TACHYON_TOKEN", "new")   # `login` ran meanwhile
        if len(slept) == 3:
            raise Stop

    # refused at the first register; then registered, an idle poll with its two syncs, and refused again
    f = fake(monkeypatch, (401, {"error": "auth"}),
             (200, {"clients": ["rosa"], "dropped": []}), (204, None), (200, {"result": []}), (200, {"ok": True}), (401, {"error": "auth"}))
    with pytest.raises(Stop):
        W.serve(dict(CFG), sleep=sleep)
    assert slept == [W.POLL] * 3 and f.answers == []
    assert [c[3]["Authorization"] for c in f.calls[:2]] == ["Bearer t", "Bearer new"]
    log = (W.log_dir() / "worker.log").read_text()
    assert log.count("refuses this PC's sign-in") == 1   # once an hour, not once a minute
    assert "host pc-a registered" in log

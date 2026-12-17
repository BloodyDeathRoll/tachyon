"""spine/db.py RemoteDB: the Worker's answers come back as the local DB's exceptions (a
fake transport), and the same scenarios as test_state_db.py pass against the real Worker
in Miniflare (the `worker` fixture in conftest.py; skipped without node_modules)."""

from __future__ import annotations

import json
import sqlite3

import pytest

from spine import remote as R
from spine import state as S
from spine.db import DB, RemoteDB, Row
from tests.fakes import FakeWorker as Fake

CFG = {"api": "http://w", "token": "t", "host": "pc"}


def test_errors_map_to_the_local_exceptions(monkeypatch):
    fake = Fake((404, {"error": "slot", "detail": "no post s"}),
                (409, {"error": "transition", "detail": "IDEA -> PUBLISHED is not allowed"}),
                (400, {"error": "fields", "detail": 'unknown post fields ["colour"]'}),
                (409, {"error": "exists", "detail": "ig_media_id 1 is another post's"}),
                (401, {"error": "auth"}))
    monkeypatch.setattr(R, "opener", fake)
    db = RemoteDB("rosa", CFG)
    with pytest.raises(KeyError):
        db.post("s")
    with pytest.raises(S.IllegalTransition, match="not allowed"):
        db.set_state("s", "PUBLISHED")
    with pytest.raises(ValueError, match="colour"):
        db.create_post("s", "rosa", colour="blue")
    with pytest.raises(sqlite3.IntegrityError, match="another post"):
        db.set_state("s", "PUBLISHED", ig_media_id="1")
    with pytest.raises(R.RemoteError) as e:
        db.posts()
    assert e.value.status == 401
    assert fake.calls[0][:3] == ("POST", "http://w/api/db/rosa/post", {"slot_id": "s"})
    assert fake.calls[1][2] == {"slot_id": "s", "to": "PUBLISHED", "note": None, "updates": {}}
    with pytest.raises(ValueError, match="not acme"):
        db.create_post("s", "acme")


def test_a_changed_post_is_read_again(monkeypatch):
    fake = Fake((409, {"error": "changed"}), (200, {"result": {"slot_id": "s", "state": "BRIEFED"}}),
                (409, {"error": "changed"}), (200, {"result": True}),
                (409, {"error": "changed"}), (409, {"error": "changed"}), (409, {"error": "changed"}))
    monkeypatch.setattr(R, "opener", fake)
    db = RemoteDB("rosa", CFG)
    assert db.set_state("s", "BRIEFED")["state"] == "BRIEFED" and len(fake.calls) == 2
    db.move("s", "2030-01-01T06:30:00+00:00")   # every op retries the same way
    assert len(fake.calls) == 4
    with pytest.raises(R.RemoteError, match="changed"):   # three losses in a row: give up
        db.set_scheduled("s", "2030-01-01T06:30:00+00:00")
    assert len(fake.calls) == 7


def test_row_reads_like_sqlite():
    r = Row({"slot_id": "s", "state": "IDEA"})
    assert r["slot_id"] == "s" and r[1] == "IDEA" and tuple(r) == ("s", "IDEA") and dict(r) == {"slot_id": "s", "state": "IDEA"}
    assert list(r.keys()) == ["slot_id", "state"] and json.loads(json.dumps(r)) == dict(r)


def test_for_client_picks_the_worker_from_the_environment(monkeypatch, tmp_path):
    monkeypatch.setenv("TACHYON_API", "http://w/")
    monkeypatch.setenv("TACHYON_TOKEN", "t")
    db = DB.for_client(tmp_path / "rosa")
    assert isinstance(db, RemoteDB) and db.client == "rosa" and db.cfg["api"] == "http://w"
    monkeypatch.setenv("TACHYON_API", "")
    assert isinstance(DB.for_client(tmp_path), DB)
    monkeypatch.delenv("TACHYON_API")
    monkeypatch.setenv("TACHYON_HOME", str(tmp_path / "home"))
    assert R.config() is None
    R.save_config({"api": "http://x", "token": "k", "host": "pc"})
    assert R.config() == {"api": "http://x", "token": "k", "host": "pc"}
    assert isinstance(DB.for_client(tmp_path / "rosa"), RemoteDB)


# ── against the Worker in Miniflare ──────────────────────────────────────────

@pytest.fixture
def db(worker, monkeypatch, tmp_path):
    monkeypatch.setenv("TACHYON_API", worker["url"])
    monkeypatch.setenv("TACHYON_TOKEN", worker["token"])
    d = DB.for_client(tmp_path / "rosa")
    assert isinstance(d, RemoteDB)
    return d


def walk(db, slot, *states):
    for s in states:
        db.set_state(slot, s)


QUEUED = ("BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL", "APPROVED", "QUEUED")


def test_every_main_state_reachable_in_order(db):
    db.create_post("w01-s1", "rosa", pillar="proof")
    walk(db, "w01-s1", *QUEUED, "PUBLISHING")
    db.set_state("w01-s1", "PUBLISHED", ig_media_id="1789", permalink="https://instagram.com/reel/x")
    walk(db, "w01-s1", "MEASURING", "ANALYZED")
    row = db.post("w01-s1")
    assert row["state"] == "ANALYZED" and row["pillar"] == "proof" and row["version"] == 11
    assert [r["slot_id"] for r in db.posts("ANALYZED")] == ["w01-s1"]


def test_illegal_transition_is_refused(db):
    db.create_post("s", "rosa")
    with pytest.raises(S.IllegalTransition):
        db.set_state("s", "PUBLISHED")
    assert db.post("s")["state"] == "IDEA"
    with pytest.raises(KeyError):
        db.post("nope")
    with pytest.raises(ValueError):
        db.create_post("s2", "rosa", colour="blue")


def test_publish_is_idempotent_and_failures_count(db):
    db.create_post("p", "rosa")
    walk(db, "p", *QUEUED, "PUBLISHING", "FAILED")
    assert db.fail_count("p") == 1
    walk(db, "p", "QUEUED", "PUBLISHING")
    db.set_state("p", "PUBLISHED", ig_media_id="1790")
    with pytest.raises(ValueError, match="colour"):
        db.set_state("p", "MEASURING", **{"colour": "blue"})   # bad field: refused before anything
    assert db.post("p")["state"] == "PUBLISHED"


def test_qa_rounds_note_and_journal(db):
    db.create_post("q", "rosa")
    walk(db, "q", "BRIEFED", "SCRIPTED", "RENDERED", "QA", "SCRIPTED")
    assert db.post("q")["qa_rounds"] == 1
    walk(db, "q", "RENDERED", "QA", "NEEDS_APPROVAL")
    db.set_state("q", "REJECTED", note="hook is a question, not a claim")
    assert db.post("q")["note"].startswith("hook")
    j = db.journal("meta.container.create", "q", {"a": 1})
    db.journal_outcome(j, {"id": "c1"})
    db.journal_outcome(j, {"id": "c2"})   # write-once: the first outcome stays
    assert isinstance(j, int)


def test_move_swap_and_times(db):
    db.create_post("m1", "rosa", scheduled_at="2030-01-01T06:30:00+00:00")
    db.create_post("m2", "rosa", scheduled_at="2030-01-01T18:30:00+00:00")
    db.move("m1", "", swap_with="m2")
    assert db.post("m1")["scheduled_at"] == "2030-01-01T18:30:00+00:00"
    db.move("m2", "2030-02-02T06:30:00+00:00")
    assert {r["slot_id"]: r["scheduled_at"] for r in db.scheduled_times(["IDEA"]) if r["slot_id"].startswith("m")} == {
        "m1": "2030-01-01T18:30:00+00:00", "m2": "2030-02-02T06:30:00+00:00"}
    db.set_scheduled("m2", "2031-01-01T00:00:00+00:00")
    assert db.post("m2")["scheduled_at"] == "2031-01-01T00:00:00+00:00"
    with pytest.raises(ValueError, match="cannot move"):
        db.move("w01-s1", "2030-01-01T06:30:00+00:00")
    db.delete_post("m2")
    with pytest.raises(KeyError):
        db.post("m2")


def test_snapshots_and_followers(db):
    db.add_snapshot("s", "ig_media", "24h", {"views": 10})
    db.add_snapshot("s", "ig_media", "24h", {"views": 12})
    snaps = db.snapshots("s")
    assert [x["window"] for x in snaps] == ["24h"] and snaps[0]["metrics"]["views"] == 12
    db.add_snapshot(None, "ig_account", "7d", {"reach": 1})
    db.delete_snapshots(None, "ig_account", "7d")
    assert not [x for x in db.snapshots() if x["window"] == "7d"]
    assert db.import_followers({"written": "2026-01-01T00:00:00+00:00", "sha": "a", "followers": {"ann", "bo"}, "following": None}, "a.zip")
    assert db.import_followers({"written": "2026-01-01T00:00:00+00:00", "sha": "a", "followers": {"ann"}, "following": None}, "a.zip") is None
    db.import_followers({"written": "2026-02-01T00:00:00+00:00", "sha": "b", "followers": {"ann"}, "following": {"z"}}, "b.zip")
    assert db.follower_dropped() == {"snapshots": 2, "since": "2026-01-01T00:00:00+00:00", "at": "2026-02-01T00:00:00+00:00",
                                     "followers": 1, "dropped": ["bo"]}


def test_local_journal_outcome_is_write_once(monkeypatch, tmp_path):
    monkeypatch.delenv("TACHYON_API", raising=False)
    monkeypatch.delenv("TACHYON_TOKEN", raising=False)
    monkeypatch.setenv("TACHYON_HOME", str(tmp_path / "home"))   # not this PC's ~/.tachyon/worker.json
    (tmp_path / "rosa").mkdir()
    d = DB.for_client(tmp_path / "rosa")
    assert not isinstance(d, RemoteDB)
    j = d.journal("meta.container.create", "q", {"a": 1})
    d.journal_outcome(j, {"id": "c1"})
    d.journal_outcome(j, {"id": "c2"})
    assert d.conn.execute("SELECT outcome FROM journal WHERE id=?", (j,)).fetchone()[0] == '{"id": "c1"}'
    d.close()


def test_snapshots_one_request_per_post_kept_for_the_page(monkeypatch):
    from tests.fakes import FakeWorker
    a = [{"post_id": "a", "source": "ig_media", "window": "24h", "metrics": {}}]
    f = FakeWorker((200, {"result": a}), (200, {"result": []}), (200, {"result": True}), (200, {"result": a}),
                   (200, {"result": a[0]}))
    monkeypatch.setattr(R, "opener", f)
    db = RemoteDB("rosa", {"api": "http://w", "token": "t"})
    assert db.snapshots("a") == a and db.snapshots("a") == a and db.snapshots() == []
    assert [c[2] for c in f.calls] == [{"post_id": "a"}, {"post_id": None}]   # each asked once
    db.snapshots("a")[0]["metrics"]["views"] = 9
    assert db.snapshots("a")[0]["metrics"] == {}   # a caller's edit is not in the cache
    db.add_snapshot("a", "ig_media", "live", {})   # a write: the next read asks again
    assert db.snapshots("a") == a and len(f.calls) == 4
    assert db.latest_snapshot("a") == a[0] and f.calls[4][1].endswith("/latest_snapshot")
    f.answers.append((200, {"result": [["2026-11-01T10", 4]]}))
    assert db.view_gains("2026-11-01T00") == [("2026-11-01T10", 4)] and f.calls[5][2] == {"since": "2026-11-01T00"}


def test_local_snapshots_leave_the_hourly_rows_to_the_charts(tmp_path):
    db = DB(tmp_path / "t.db")
    db.add_snapshot("p", "ig_media", "h:2026-11-01T10", {"views": 5})
    db.add_snapshot("p", "ig_media", "24h", {"views": 9})
    db.add_snapshot(None, "ig_account", "daily", {})
    assert sorted(s["window"] for s in db.snapshots()) == ["24h", "daily"]
    assert len(db.snapshots("p")) == 2 and db.latest_snapshot("p")["window"] in ("24h", "h:2026-11-01T10")
    db.add_snapshot("p", "ig_media", "live", {"views": 12})
    gains = db.view_gains("2000")
    assert sum(g for _, g in gains) == 12   # 5 + 4 + 3: every rise over the previous snapshot, from 0
    assert db.latest_snapshot("nope") is None

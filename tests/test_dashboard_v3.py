"""Dashboard v3: posts per day (add/remove), calendar drag and drop (move, swap), reel/story
overlay, new brand assets."""

import json

from spine import clients as C
from spine import week as W
from spine.db import DB
from spine.review import app

from .test_dashboard import client_dir, req, server, slot_on  # noqa: F401  (fixtures)


def test_posts_per_day_add_and_remove(server, client_dir):  # noqa: F811
    def utc(*ts):   # shown local, stored UTC
        return sorted(app._shift(t, False) for t in ts)
    status, _, _ = req(server, "POST", "/demo/schedule", {"t": "06:30", "add": "1"})
    assert status == 303
    slots = C.load_grants("demo")["slots"]
    assert slots == utc("06:30", "18:30")    # longest gap → opposite side of the day
    req(server, "POST", "/demo/schedule", {"t1": "06:30", "t2": "12:00", "t3": "18:30"})
    assert C.load_grants("demo")["slots"] == utc("06:30", "12:00", "18:30")
    assert len(W.slot_times("demo", "2026-W45")) == 21                   # plans follow the schedule
    _, body, _ = req(server, "GET", "/demo/calendar?w=2026-W45")
    assert body.count("<div class=th>") == 3                              # calendar rows follow too
    _, body, _ = req(server, "GET", "/demo")
    assert "Three times a day" in body
    req(server, "POST", "/demo/schedule", {"t1": "06:30", "t2": "12:00", "t3": "18:30", "remove": "1"})
    assert C.load_grants("demo")["slots"] == utc("06:30", "18:30")
    status, _, _ = req(server, "POST", "/demo/schedule", {"t1": "06:30", "remove": "0"})
    assert C.load_grants("demo")["slots"] == utc("06:30")                    # never below one


def _second_post(d, at):
    s = d / "posts" / "w01-s2"
    s.mkdir(parents=True)
    (s / "meta.json").write_text(json.dumps({"title": "Favorites"}))
    db = DB.for_client(d)
    db.create_post("w01-s2", "demo", scheduled_at=at)
    for st in ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"]:
        db.set_state("w01-s2", st)
    db.close()


def test_calendar_drag_swaps_and_moves(server, client_dir):  # noqa: F811
    a, b, free = slot_on("2099-01-05"), slot_on("2099-01-06", 1), slot_on("2099-01-07")
    db = DB.for_client(client_dir)
    db.conn.execute("UPDATE posts SET scheduled_at=? WHERE slot_id='w01-s1'", (a,))
    db.close()
    _second_post(client_dir, b)
    _, body, _ = req(server, "GET", "/demo/calendar?w=2099-W02")
    assert "draggable=true data-slot='w01-s1'" in body and f"data-at='{free}'" in body
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s1", "swap": "w01-s2"})
    assert status == 200
    db = DB.for_client(client_dir)
    assert db.post("w01-s1")["scheduled_at"] == b and db.post("w01-s2")["scheduled_at"] == a
    db.close()
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s1", "at": free})
    assert status == 200
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s2", "at": free})
    assert status == 400                                                   # taken
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s2", "at": "2001-01-01T06:30:00+00:00"})
    assert status == 400                                                   # past


def test_live_posts_do_not_move(server, client_dir):  # noqa: F811
    db = DB.for_client(client_dir)
    for st in ["APPROVED", "QUEUED", "PUBLISHING"]:
        db.set_state("w01-s1", st)
    db.set_state("w01-s1", "PUBLISHED", ig_media_id="m1", published_at="2099-01-05T06:30:00+00:00")
    db.close()
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s1", "at": "2099-01-09T06:30:00+00:00"})
    assert status == 400


def test_video_page_overlay_and_brand(server, client_dir):  # noqa: F811
    (client_dir / "posts" / "w01-s1" / "video.mp4").write_bytes(b"x")
    _, body, _ = req(server, "GET", "/demo/v/w01-s1")
    assert "Show what Instagram covers" in body and "Feed 4:5 crop" in body
    _, body, _ = req(server, "GET", "/demo")
    assert "/static/logo.svg" in body
    status, _, _ = req(server, "GET", "/static/logo.svg")
    assert status == 200


def test_month_view_numbers_preview_and_day_drop(server, client_dir):  # noqa: F811
    s = client_dir / "posts" / "w01-s1"
    (s / "video.mp4").write_bytes(b"x")
    db = DB.for_client(client_dir)
    db.conn.execute("UPDATE posts SET scheduled_at=? WHERE slot_id='w01-s1'", (slot_on("2099-01-05"),))
    db.close()
    status, body, _ = req(server, "GET", "/demo/calendar?view=month&m=2099-01")
    assert status == 200 and "January 2099" in body and "cell mini" in body and "data-pv=" in body
    assert "data-day='2099-01-06'" in body
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s1", "day": "2099-01-06"})
    assert status == 200
    db = DB.for_client(client_dir)
    assert db.post("w01-s1")["scheduled_at"] == slot_on("2099-01-06")   # first free slot that day
    db.close()
    _, body, _ = req(server, "GET", "/demo/calendar?w=2099-W02&hl=w01-s1")
    assert "class='cell hl'" in body and "class=grip" in body and "data-pv=" in body
    _, body, _ = req(server, "GET", "/demo")
    assert "class=no" in body and "id=pvm" in body


def test_video_page_when_card_links_to_calendar(server, client_dir):  # noqa: F811
    db = DB.for_client(client_dir)
    db.conn.execute("UPDATE posts SET scheduled_at=? WHERE slot_id='w01-s1'", (slot_on("2099-01-05"),))
    db.close()
    _, body, _ = req(server, "GET", "/demo/v/w01-s1")
    assert "Planned for" in body and "/demo/calendar?w=2099-W02&amp;hl=w01-s1" in body.replace("&hl", "&amp;hl")


def test_week_plan_skips_taken_slots(client_dir):  # noqa: F811
    db = DB.for_client(client_dir)
    db.conn.execute("UPDATE posts SET scheduled_at='2026-11-02T06:30:00+00:00' WHERE slot_id='w01-s1'")
    db.close()
    free = W.free_slot_times("demo", "2026-W45")
    assert len(free) == 13 and "2026-11-02T06:30:00+00:00" not in free


def test_download_button_and_attachment(server, client_dir):  # noqa: F811
    (client_dir / "posts" / "w01-s1" / "video.mp4").write_bytes(b"abc")
    _, body, _ = req(server, "GET", "/demo")
    assert "data-dl=" in body
    import http.client
    c = http.client.HTTPConnection("127.0.0.1", server)
    c.request("GET", "/demo/media/w01-s1/video.mp4?v=1&dl=1")
    r = c.getresponse()
    assert r.status == 200 and 'filename="demo-w01-s1.mp4"' in (r.getheader("Content-Disposition") or "")


def test_video_replies_override_settings(server, client_dir):  # noqa: F811
    assert C.reply_allowed("demo", "comments", "w01-s1") is False            # settings: off
    status, _, _ = req(server, "POST", "/demo/v/w01-s1/replies", {"comments": "1"})
    assert status == 400                                                       # custom must be on first
    req(server, "POST", "/demo/v/w01-s1/replies", {"custom": "1"})
    req(server, "POST", "/demo/v/w01-s1/replies", {"comments": "1"})
    assert C.reply_allowed("demo", "comments", "w01-s1") is True             # video wins
    assert C.reply_allowed("demo", "comments") is False                      # project unchanged
    req(server, "POST", "/demo/v/w01-s1/replies", {"custom": "0"})
    assert C.reply_allowed("demo", "comments", "w01-s1") is False            # back to settings
    C.set_flag("demo", "emergency_stop", True)
    req(server, "POST", "/demo/v/w01-s1/replies", {"custom": "1"})
    req(server, "POST", "/demo/v/w01-s1/replies", {"comments": "1"})
    assert C.reply_allowed("demo", "comments", "w01-s1") is False            # stop always wins


def test_views_series_and_chart(server, client_dir):  # noqa: F811
    from datetime import datetime, timedelta, timezone
    from spine.review import app as A
    now = datetime.now(timezone.utc).replace(minute=30, second=0, microsecond=0)
    db = DB.for_client(client_dir)
    for st in ["APPROVED", "QUEUED", "PUBLISHING"]:
        db.set_state("w01-s1", st)
    db.set_state("w01-s1", "PUBLISHED", ig_media_id="m1", published_at=(now - timedelta(hours=3)).isoformat())
    for h, v in ((2, 10), (1, 25)):            # two hourly snapshots, as insights.snapshot_hourly writes them
        db.add_snapshot("w01-s1", "ig_media", f"h{h}", {"views": v})
        db.conn.execute("UPDATE metric_snapshots SET collected_at=? WHERE window=?", ((now - timedelta(hours=h)).isoformat(), f"h{h}"))
    db.conn.commit()
    g, a, b = A.view_window("hour", None, None)
    s = A.views_series(db, "w01-s1", g, a, b)
    assert sum(v for _, v in s) == 25 and sorted(v for _, v in s if v) == [10, 15]
    g, a, b = A.view_window("custom", "2026-01-01", "2026-01-02")
    assert g == "hour"
    g, a, b = A.view_window("custom", "2026-01-01", "2026-03-01")
    assert g == "day"
    db.close()
    for path in ("/demo?g=hour", "/demo?g=month", "/demo?g=custom&from=2026-01-01&to=2026-12-31", "/demo/v/w01-s1?g=day"):
        status, body, _ = req(server, "GET", path)
        assert status == 200 and "id=views" in body


def test_hourly_snapshot_once_per_hour(client_dir, monkeypatch):  # noqa: F811
    from datetime import datetime, timezone
    from spine.measure import insights as I
    db = DB.for_client(client_dir)
    for st in ["APPROVED", "QUEUED", "PUBLISHING"]:
        db.set_state("w01-s1", st)
    db.set_state("w01-s1", "PUBLISHED", ig_media_id="m1", published_at=datetime.now(timezone.utc).isoformat())
    db.close()
    calls = []
    monkeypatch.setattr(I, "fetch_media", lambda g, mid: calls.append(mid) or {"views": 7})
    assert I.snapshot_hourly("demo", graph=object()) == ["w01-s1"]
    assert I.snapshot_hourly("demo", graph=object()) == []                  # same hour: no second pull
    assert calls == ["m1"]


def test_day_drop_uses_the_weeks_custom_times(server, client_dir):  # noqa: F811
    from datetime import date
    custom = app.utc_iso(date(2099, 1, 8), "12:59")   # a custom time elsewhere that week
    db = DB.for_client(client_dir)
    for sid, at in (("x1", slot_on("2099-01-06", 0)), ("x2", slot_on("2099-01-06", 1)), ("x3", custom)):
        db.create_post(sid, "demo", scheduled_at=at)   # both daily slots on 2099-01-06 are taken
        for st in ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"]:
            db.set_state(sid, st)
    db.close()
    _, body, _ = req(server, "GET", "/demo/calendar?w=2099-W02")
    assert "class='dh' data-day='2099-01-06'" in body   # week view: a day header takes a drop
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s1", "day": "2099-01-06"})
    assert status == 200
    db = DB.for_client(client_dir)
    assert db.post("w01-s1")["scheduled_at"] == app.utc_iso(date(2099, 1, 6), "12:59")
    db.close()


def test_a_rerun_reuses_the_plan_a_failed_run_left(client_dir, monkeypatch):  # noqa: F811
    times = W.free_slot_times("demo", "2026-W45")
    items = "".join(f"  - at: {t}\n    title: T{i}\n    brief: |\n      b: {i}\n    hook: H{i}\n    caption: |\n      c{i}\n"
                    for i, t in enumerate(times))   # an unquoted `at` parses as a datetime
    (W.plans_dir("demo") / "2026-W45.yaml").write_text(f"week: 2026-W45\nitems:\n{items}")
    monkeypatch.setattr(W, "_claude", lambda *a: (_ for _ in ()).throw(AssertionError("must not re-plan")))
    got = W.plan("demo", "2026-W45")
    assert [it["at"] for it in got] == times and all(isinstance(it["at"], str) for it in got)
    json.dumps(got)   # the failure was "Object of type datetime is not JSON serializable"
    assert W.plan("demo", "2026-W45") == got   # finished: reused as is
    db = DB.for_client(client_dir)
    db.conn.execute("UPDATE posts SET scheduled_at=? WHERE slot_id='w01-s1'", (times[0],))   # taken since
    db.close()
    try:
        W.plan("demo", "2026-W45")
        raise AssertionError("a taken slot must stop the rerun")
    except ValueError as e:
        assert times[0] in str(e)


def test_week_card_shows_progress(server, client_dir):  # noqa: F811
    from datetime import datetime, timedelta, timezone
    t = lambda m: (datetime.now(timezone.utc) - timedelta(minutes=m)).isoformat(timespec="seconds")  # noqa: E731
    W._status("demo", W.next_week(), state="running", step="producing", total=14, done=2,
              failed=[{"slot": "x", "error": "e"}], started_at=t(40), producing_at=t(20))
    _, body, _ = req(server, "GET", "/demo")
    assert "1 of 14 videos made" in body and "12 to go · 1 failed" in body
    assert "About 2 h 00 min left, done around" in body and "running 40 min" in body
    assert "http-equiv=refresh" in body


def test_a_reused_plan_keeps_its_own_slots_when_one_was_freed_since(client_dir, monkeypatch):  # noqa: F811
    times = W.free_slot_times("demo", "2026-W45")
    items = "".join(f"  - at: {t}\n    title: T{i}\n    brief: b\n    hook: H{i}\n    caption: c{i}\n"
                    for i, t in enumerate(times[1:]))   # planned while the first slot was taken
    (W.plans_dir("demo") / "2026-W45.yaml").write_text(f"week: 2026-W45\nitems:\n{items}")
    monkeypatch.setattr(W, "_claude", lambda *a: (_ for _ in ()).throw(AssertionError("must not re-plan")))
    assert [it["at"] for it in W.plan("demo", "2026-W45")] == times[1:]


def test_instagram_tab_opens_at_once_and_loads_its_list_after(server, client_dir, monkeypatch):  # noqa: F811
    from spine import tracks as T
    calls = []
    monkeypatch.setattr(T, "list_tracks", lambda *a, **k: calls.append(k) or [
        {"id": "ig:1", "title": "Song", "artist": "A", "source": "instagram"}] if k.get("source") == "instagram" else [])
    _, body, _ = req(server, "GET", "/demo/v/w01-s1?music=ig")
    assert "tracks data-wait" in body and "Loading Instagram music" in body
    assert not [c for c in calls if c.get("source") == "instagram"]   # the page never waits on Instagram
    _, body, _ = req(server, "GET", "/demo/v/w01-s1?music=ig&rows=1")
    assert "<b>Song</b>" in body and "tracks data-wait" not in body and "<html" not in body


def test_move_into_a_slot_minutes_away(server, client_dir):  # noqa: F811
    from datetime import datetime, timedelta, timezone
    soon = (datetime.now(timezone.utc) + timedelta(minutes=5)).replace(microsecond=0).isoformat()
    status, _, _ = req(server, "POST", "/demo/move", {"slot": "w01-s1", "at": soon})
    assert status == 200                                                   # no 30-min lead
    db = DB.for_client(client_dir)
    assert db.post("w01-s1")["scheduled_at"] == soon
    db.close()


def test_a_late_publish_is_not_a_slot(server, client_dir):  # noqa: F811
    from datetime import date
    late = app.utc_iso(date(2099, 1, 7), "02:01")   # published late, off-slot
    db = DB.for_client(client_dir)
    db.create_post("x1", "demo", scheduled_at=slot_on("2099-01-06", 1))
    for st in ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL", "APPROVED", "QUEUED", "PUBLISHING"]:
        db.set_state("x1", st)
    db.set_state("x1", "PUBLISHED", ig_media_id="m1", published_at=late)
    db.close()
    _, body, _ = req(server, "GET", "/demo/calendar?w=2099-W02")
    assert f"data-at='{app.utc_iso(date(2099, 1, 8), '02:01')}'" not in body   # its row takes no drop
    req(server, "POST", "/demo/move", {"slot": "w01-s1", "day": "2099-01-08"})
    db = DB.for_client(client_dir)
    assert db.post("w01-s1")["scheduled_at"] == slot_on("2099-01-08")   # the day's first real slot, not 02:01
    db.close()


LIMIT_SAID = "You've hit your 5-hour limit · resets 1pm (Asia/Jerusalem)"


def test_claude_limit_is_named_not_hidden_behind_the_sign_in_warning(monkeypatch):
    import subprocess
    warn = "Warning: this sign-in ends between 2026-12-20 and 2026-12-23 (in 3 days at the earliest)."
    monkeypatch.setattr(W.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 1, stdout=LIMIT_SAID + "\n", stderr=warn))
    try:
        W._claude("p", "Read", 60)
        raise AssertionError("the limit must raise")
    except W.LimitReached as e:
        assert e.said == LIMIT_SAID and str(e).startswith(W.LIMIT_LINE + LIMIT_SAID + "\n" + W.RESUME_LINE)
    monkeypatch.setattr(W.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout=LIMIT_SAID + "\n", stderr=warn))
    try:   # the same reply with exit 0
        W._claude("p", "Read", 60)
        raise AssertionError("the limit must raise")
    except W.LimitReached as e:
        assert e.said == LIMIT_SAID and str(e).startswith(W.LIMIT_LINE + LIMIT_SAID + "\n" + W.RESUME_LINE)
    said = "Wrote the film. The hook says: you've hit your limit? Keep paddling."
    monkeypatch.setattr(W.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout=said, stderr=""))
    assert W._claude("p", "Read", 60) == said   # a reply that only mentions it is a reply
    monkeypatch.setattr(W.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 1, stdout="Quoted: You've hit your 5-hour limit", stderr="boom"))
    try:   # and a failure whose reply only quotes it is a failure, not the limit
        W._claude("p", "Read", 60)
    except W.LimitReached:
        raise AssertionError("not a limit")
    except RuntimeError as e:
        assert "boom" in str(e)
    monkeypatch.setattr(W.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 1, stdout="", stderr="boom"))
    try:
        W._claude("p", "Read", 60)
        raise AssertionError("a failure must raise")
    except W.LimitReached:
        raise AssertionError("not a limit")
    except RuntimeError as e:
        assert "boom" in str(e)


def test_claude_limit_stops_the_week_and_continue_picks_it_up_there(client_dir, monkeypatch, capsys):  # noqa: F811
    times = W.free_slot_times("demo", "2099-W02")[:3]
    items = [{"at": t, "title": f"T{i}", "brief": "b", "hook": f"H{i}", "caption": f"c{i}"} for i, t in enumerate(times)]
    monkeypatch.setattr(W, "plan", lambda c, w: [dict(it) for it in items])
    made = []

    def produce(c, slot, stop_at=None):
        if slot == stop_at:
            raise W.LimitReached(LIMIT_SAID)
        db = DB.for_client(client_dir)
        for st in ("SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"):
            db.set_state(slot, st)
        db.close()
        made.append(slot)

    monkeypatch.setattr(W, "produce", lambda c, s: produce(c, s, "2099-w02-02"))
    assert W.prepare("demo", "2099-W02") == 3
    st = W.status("demo", "2099-W02")
    assert st["state"] == "limit" and st["error"] == LIMIT_SAID and made == ["2099-w02-01"]
    assert W.LIMIT_LINE + LIMIT_SAID in capsys.readouterr().err   # the Worker's Overview reads this line
    cap = client_dir / "posts" / "2099-w02-01" / "caption.txt"
    cap.write_text("edited\n")
    monkeypatch.setattr(W, "produce", lambda c, s: produce(c, s))
    assert W.prepare("demo", "2099-W02") == 0
    assert made == ["2099-w02-01", "2099-w02-02", "2099-w02-03"]   # the made one is not made again
    assert cap.read_text() == "edited\n"   # nor are its files written again
    assert W.status("demo", "2099-W02")["state"] == "done"


def test_week_card_names_the_limit_with_continue(server, client_dir, monkeypatch):  # noqa: F811
    wk = W.next_week()
    W._status("demo", wk, state="limit", error=LIMIT_SAID, total=14, done=3)
    _, body, _ = req(server, "GET", "/demo")
    assert "<b>Claude's session limit has reset.</b> Claude said: You&#x27;ve hit your 5-hour limit · resets 1pm (Asia/Jerusalem)." in body
    assert "name=action value=continue" in body and ">Continue now</button>" in body and "Last run failed" not in body
    started = []
    monkeypatch.setattr(W, "start", lambda *a, **k: started.append((a, k)))
    req(server, "POST", "/demo/week", {"action": "continue", "week": wk})
    assert started == [(("demo", wk), {})]   # no instructions or engine: the batch keeps its own


def test_a_limit_while_writing_an_html_film_removes_only_what_it_wrote(client_dir, monkeypatch):  # noqa: F811
    monkeypatch.setattr(W, "ROOT", client_dir.parent / "root")
    fdir = W.ROOT / "film"
    fdir.mkdir(parents=True)
    (fdir / "keep.png").write_bytes(b"x")

    def half(*a):
        (fdir / "index.html").write_text("<half")
        (fdir / "parts").mkdir()
        (fdir / "parts" / "a.js").write_text("x")
        raise W.LimitReached(LIMIT_SAID)

    monkeypatch.setattr(W, "_claude", half)
    monkeypatch.setattr(W, "html_prompt", lambda c, s: "p")
    try:
        W._produce_html("demo", "w01-s1", client_dir / "posts" / "w01-s1", None, {"film": {"dir": "film"}})
        raise AssertionError("the limit must stop it")
    except W.LimitReached:
        pass
    assert sorted(p.name for p in fdir.rglob("*")) == ["keep.png"]


def test_week_card_while_claude_is_out_offers_no_button(server, client_dir, monkeypatch):  # noqa: F811
    from datetime import datetime, timedelta, timezone
    wk = W.next_week()
    later = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(timespec="seconds")
    W._status("demo", wk, state="limit", error=LIMIT_SAID, resume_at=later)
    _, body, _ = req(server, "GET", "/demo")
    assert "<b>Paused: Claude's session limit is reached.</b>" in body and "Nothing to do until then." in body
    assert "value=continue" not in body
    started = []
    monkeypatch.setattr(W, "start", lambda *a, **k: started.append(a))
    req(server, "POST", "/demo/week", {"action": "continue", "week": wk})
    assert started == []   # it would fail the same way


def test_resume_time_comes_from_claude_s_words():
    from datetime import datetime, timezone
    at = datetime(2026, 12, 17, 10, 58, tzinfo=timezone.utc)   # 12:58 in Jerusalem
    assert W.resume_at(LIMIT_SAID, at) == datetime(2026, 12, 17, 11, 1, tzinfo=timezone.utc)   # a minute after 1pm there
    assert W.resume_at("resets 12:30am (Asia/Jerusalem)", at) == datetime(2026, 12, 17, 22, 31, tzinfo=timezone.utc)
    assert W.resume_at("You've hit your limit", at) == at + W.PROBE   # no time given: try again later
    assert W.resume_at("resets 1pm (Mars/Base)", at) == at + W.PROBE


def test_the_week_s_claude_calls_use_opus_and_a_timeout_reads_plainly(monkeypatch):
    import subprocess
    seen = []
    monkeypatch.setattr(W.subprocess, "run", lambda cmd, **k: seen.append(cmd) or subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr=""))
    W._claude("p", "Read", 60)
    assert seen[0][-2:] == ["--model", "opus"]

    def slow(cmd, **k):
        raise subprocess.TimeoutExpired(cmd, 1200)

    monkeypatch.setattr(W.subprocess, "run", slow)
    try:
        W._claude("p", "Read", 1200)
        raise AssertionError("a timeout must raise")
    except RuntimeError as e:
        assert str(e) == "Claude did not finish within 20 min"


def test_a_failed_video_gets_a_second_try_and_a_stopped_week_says_why(client_dir, monkeypatch, capsys):  # noqa: F811
    times = W.free_slot_times("demo", "2099-W02")[:2]
    items = [{"at": t, "title": f"T{i}", "brief": "b", "hook": f"H{i}", "caption": f"c{i}"} for i, t in enumerate(times)]
    monkeypatch.setattr(W, "plan", lambda c, w: [dict(it) for it in items])
    tries = []

    def produce(c, slot):
        tries.append(slot)
        if slot == "2099-w02-01" and tries.count(slot) == 1:
            raise RuntimeError("Claude did not finish within 25 min")

    monkeypatch.setattr(W, "produce", produce)
    assert W.prepare("demo", "2099-W02") == 0
    assert tries == ["2099-w02-01", "2099-w02-02", "2099-w02-01"] and W.status("demo", "2099-W02")["failed"] == []
    monkeypatch.setattr(W, "plan", lambda c, w: (_ for _ in ()).throw(RuntimeError("claude failed: context\nClaude did not finish within 20 min")))
    assert W.prepare("demo", "2099-W03") == 1
    assert W.STOP_LINE + "Claude did not finish within 20 min" in capsys.readouterr().err   # the Worker's card reads this line
    assert W.status("demo", "2099-W03")["error"] == "Claude did not finish within 20 min"


def test_each_video_goes_online_as_soon_as_it_is_made(client_dir, monkeypatch):  # noqa: F811
    from spine import remote as RM
    from spine import worker as WK
    times = W.free_slot_times("demo", "2099-W02")[:2]
    items = [{"at": t, "title": f"T{i}", "brief": "b", "hook": f"H{i}", "caption": f"c{i}"} for i, t in enumerate(times)]
    monkeypatch.setattr(W, "plan", lambda c, w: [dict(it) for it in items])
    log = []

    def produce(c, slot):   # signed in from here on: the plan and the slots stay on the local DB
        monkeypatch.setattr(RM, "config", lambda: {"api": "https://x", "token": "t", "host": "h"})
        log.append(("made", slot))

    monkeypatch.setattr(W, "produce", produce)
    monkeypatch.setattr(WK, "sync_videos", lambda clients, cfg, only=None: log.append(("sent", only)) or [])
    assert W.prepare("demo", "2099-W02") == 0
    assert log == [("made", "2099-w02-01"), ("sent", "2099-w02-01"), ("made", "2099-w02-02"), ("sent", "2099-w02-02")]
    tried = []
    monkeypatch.setattr(RM, "config", lambda: None)
    monkeypatch.setattr(WK, "sync_videos", lambda clients, cfg, only=None: tried.append(only) or (_ for _ in ()).throw(OSError("offline")))
    assert W.prepare("demo", "2099-W03") == 0   # offline: the loop sends it later, the week goes on
    assert tried == ["2099-w03-01", "2099-w03-02"]


def test_an_edit_that_hits_claude_s_limit_says_so_with_its_reset(client_dir, monkeypatch):  # noqa: F811
    import subprocess
    from spine import revise as RV
    monkeypatch.setattr(RV, "_prompt", lambda *a: "p")
    monkeypatch.setattr(RV.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 1, stdout=LIMIT_SAID, stderr="Warning: this sign-in ends soon"))
    sd = client_dir / "posts" / "w01-s1"
    try:
        RV._edit("demo", "w01-s1", {"engine": "html", "dir": "x"}, "faster", sd)
        raise AssertionError("the limit must raise")
    except W.LimitReached as e:   # its text is what the video page reads to hold Re-run back
        assert e.said == LIMIT_SAID and f"\n{W.RESUME_LINE}" in str(e)

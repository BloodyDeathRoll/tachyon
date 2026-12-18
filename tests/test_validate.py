"""Plan validation (spine/validate.py): what a planned video lacks is found before anything is
made, becomes one blocker per cause on its account, and the video waits. The Member Action
Center's acceptance 7: a video planned with "speaks the lines below" and no lines raises a
blocker at validation time and never enters rendering."""

import json

import pytest
import yaml

from spine import brand as B
from spine import clients as C
from spine import validate as V
from spine import week as W
from spine.db import DB, RemoteDB

CARD = {"brand": "Coach & Co", "cta": "Book a call, link in bio", "destination": {"kind": "link_in_bio"}}
AT = "2026-01-05T06:30:00+00:00"
BRIEF = ('0-2 s: on black, the line "Another provider?" types out. 2-12 s: slow push-in on the coach to camera '
         '(HeyGen twin, Instagram AI label on), speaking the lines below, captions with "price" and "who you are" in gold. '
         '12-20 s: three type scenes. 20-25 s: the end card.')
SPEAKS = {"title": "Not another provider", "brief": BRIEF, "hook": "Another provider?", "caption": "c", "at": AT}
PLAIN = {"title": "Plain", "brief": "0-5 s: the app. 5-15 s: a wave.", "hook": "h", "caption": "c", "at": AT}


@pytest.fixture
def coach(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    monkeypatch.setattr(W, "_claude", lambda *a, **k: pytest.fail("a film was asked for"))
    (tmp_path / "coach" / "posts").mkdir(parents=True)
    (tmp_path / "coach" / "grants.yaml").write_text(yaml.safe_dump({"ig_user_id": "1", "closing_card": CARD}))
    return tmp_path / "coach"


def grants(d, card):
    (d / "grants.yaml").write_text(yaml.safe_dump({"ig_user_id": "1", **({"closing_card": card} if card else {})}))


def write(client, slot, item, plan="2026-W01"):
    db = DB.for_client(C.client_dir(client))
    try:
        W.write_item(client, db, slot, dict(item), 1, plan, engine="html")
    finally:
        db.close()
    return json.loads((C.client_dir(client) / "posts" / slot / "meta.json").read_text())


@pytest.fixture
def raised(monkeypatch):
    """The blockers a check raises, as the Worker would get them (the local DB has no blockers)."""
    got = []
    monkeypatch.setattr(DB, "raise_blocker", lambda self, b: got.append(b), raising=False)
    return got


def test_who_speaks_is_read_from_the_plan_item():
    assert V.spoken_of(PLAIN) is None
    assert V.spoken_of(SPEAKS) == {"by": "member", "start_sec": 2.0, "end_sec": 12.0, "must_say": ["price", "who you are"], "ai_person": True}
    assert V.spoken_of({"brief": "The founder says the lines to camera."}) == {"by": "member", "start_sec": None, "end_sec": None, "must_say": [], "ai_person": False}
    given = V.spoken_of({"brief": "b", "spoken": {"start_sec": 5, "end_sec": 16, "must_say": ["hour", " brand "], "ai_person": False}})
    assert given == {"by": "member", "start_sec": 5.0, "end_sec": 16.0, "must_say": ["hour", "brand"], "ai_person": False}
    assert V.spoken_of({"brief": "b", "spoken": {"start_sec": 9, "end_sec": 3, "must_say": "x"}}) == {"by": "member", "start_sec": None, "end_sec": None, "must_say": [], "ai_person": False}
    assert V.words(given) == [22, 31] and V.words(V.spoken_of(SPEAKS)) == [20, 28] and V.words({"start_sec": None, "end_sec": None}) is None


def test_a_video_whose_speaker_has_no_lines_is_blocked_and_never_made(coach, raised, monkeypatch):
    """Acceptance 7."""
    made = []
    monkeypatch.setattr(W, "plan", lambda c, w: [dict(SPEAKS), dict(PLAIN, at="2026-01-05T18:30:00+00:00"), dict(SPEAKS, title="Second", at="2026-01-06T06:30:00+00:00")])
    monkeypatch.setattr(W, "_produce_html", lambda client, slot, *a: made.append(slot))
    monkeypatch.setattr(W, "send_up", lambda *a: None)
    W._status("coach", "2026-W01", engine="html")
    assert W.prepare("coach", "2026-W01") == 0
    assert made == ["2026-w01-02"]   # the two that wait were never written, voiced or rendered
    lines, label = raised
    assert (lines["type"], lines["scope"], lines["scope_key"]) == ("missing_spoken_lines", "batch", "2026-W01")   # one task for the week
    assert lines["videos"] == [
        {"slot_id": "2026-w01-01", "segment": {"start_sec": 2.0, "end_sec": 12.0},
         "need": {"title": "Not another provider", "hook": "Another provider?", "must_say": ["price", "who you are"], "words": [20, 28]}},
        {"slot_id": "2026-w01-03", "segment": {"start_sec": 2.0, "end_sec": 12.0},
         "need": {"title": "Second", "hook": "Another provider?", "must_say": ["price", "who you are"], "words": [20, 28]}}]
    assert "video" not in lines and lines["title"] and lines["explanation"]
    # the AI label is ours to fix: a task for the operator that asks the member for nothing and holds no video
    assert (label["type"], label["assignee"], label["scope_key"], [v["slot_id"] for v in label["videos"]]) == ("system_fix", "operator", "2026-W01:ai-label", ["2026-w01-01", "2026-w01-03"])
    st = W.status("coach", "2026-W01")
    assert st["state"] == "done" and st["failed"] == [] and st["blocked"] == [{"slot": s, "needs": ["missing_spoken_lines"]} for s in ("2026-w01-01", "2026-w01-03")]
    db = DB.for_client(coach)
    assert [db.post(s)["state"] for s in ("2026-w01-01", "2026-w01-02", "2026-w01-03")] == ["BRIEFED", "SCRIPTED", "BRIEFED"]
    db.close()
    with pytest.raises(V.Blocked, match="2026-w01-01 is not made yet: it waits for Write the lines you say"):   # asked for directly: refused the same
        W.produce("coach", "2026-w01-01")
    assert made == ["2026-w01-02"]


def test_once_the_lines_are_there_the_video_is_made(coach, raised, monkeypatch):
    made = []
    monkeypatch.setattr(W, "_produce_html", lambda client, slot, *a: made.append(slot))
    meta = write("coach", "w01-01", SPEAKS)
    assert meta["spoken"]["must_say"] == ["price", "who you are"] and "voiceover_script" not in meta
    assert V.check("coach", "2026-W01", ["w01-01"]) == {"w01-01": ["missing_spoken_lines"]}
    p = coach / "posts" / "w01-01" / "meta.json"
    p.write_text(json.dumps(meta | {"voiceover_script": "When they cannot tell you apart they look at the price.", "is_ai_generated": True}))
    del raised[:]
    assert V.check("coach", "2026-W01", ["w01-01"]) == {} and raised == []
    W.produce("coach", "w01-01")
    assert made == ["w01-01"]
    assert write("coach", "w01-02", SPEAKS | {"voiceover": "Lines the plan came with."})["voiceover_script"] == "Lines the plan came with."
    assert V.held(V.needs("coach", "w01-02", json.loads((coach / "posts" / "w01-02" / "meta.json").read_text()))) == []


def test_an_account_asset_that_is_missing_is_one_task_for_all_its_videos(coach, raised):
    for slot in ("w01-01", "w01-02", "w01-03"):
        write("coach", slot, PLAIN)
    slots = ["w01-01", "w01-02", "w01-03"]
    assert V.check("coach", "2026-W01", slots) == {} and raised == []   # a whole card: nothing to ask
    grants(coach, None)
    assert V.check("coach", "2026-W01", slots) == {s: ["missing_closing_card"] for s in slots}
    assert [(b["type"], b["scope"], b["rules"], [v["slot_id"] for v in b["videos"]]) for b in raised] == [("missing_closing_card", "account", {"missing": ["closing_card"]}, slots)]
    del raised[:]
    grants(coach, {"brand": "Coach & Co", "cta": "Book a call", "destination": {"kind": "website_url", "value": "not a link"}})
    assert V.check("coach", "2026-W01", slots[:1]) == {"w01-01": ["missing_link_or_destination"]}
    assert raised[0]["rules"] == {"kinds": list(B.KINDS)}
    del raised[:]
    grants(coach, CARD | {"logo": str(coach / "assets" / "logo.png")})   # named, and no such file in the account
    assert V.check("coach", "2026-W01", slots[:1]) == {"w01-01": ["missing_brand_asset"]} and raised[0]["rules"] == {"asset": "logo"}
    with pytest.raises(V.Blocked, match="Upload your logo"):
        W.produce("coach", "w01-01")
    (coach / "assets").mkdir(exist_ok=True)
    (coach / "assets" / "logo.png").write_bytes(b"png")
    assert B.logo("coach", B.require("coach")) == coach / "assets" / "logo.png" and V.check("coach", "2026-W01", slots[:1]) == {}


def test_a_video_made_on_its_own_is_its_own_task(coach, raised):
    write("coach", "one-off", SPEAKS, plan="manual")
    assert V.check("coach", "", ["one-off"]) == {"one-off": ["missing_spoken_lines"]}
    assert [(b["type"], b["scope"], b["scope_key"]) for b in raised] == [("missing_spoken_lines", "video", "one-off"), ("system_fix", "video", "one-off:ai-label")]


def test_the_blockers_reach_the_worker_one_task_per_cause(worker, monkeypatch, tmp_path):
    """Against the real Worker: three videos of one account with no closing card, two of them with a
    speaker and no lines, are two tasks for the member (and the label fix for the operator)."""
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    monkeypatch.setattr(C, "_GRANTS", {})
    (tmp_path / "rosa" / "posts").mkdir(parents=True)
    (tmp_path / "rosa" / "grants.yaml").write_text("{}")
    monkeypatch.setenv("TACHYON_API", worker["url"])
    monkeypatch.setenv("TACHYON_TOKEN", worker["token"])
    db = DB.for_client(tmp_path / "rosa")
    assert isinstance(db, RemoteDB) and B.closing_card("rosa") is None   # the test account has defined no card
    slots = ["2031-w02-01", "2031-w02-02", "2031-w02-03"]
    for slot, item in zip(slots, (SPEAKS, SPEAKS, PLAIN)):
        write("rosa", slot, item, plan="2031-W02")
    assert V.check("rosa", "2031-W02", slots) == {slots[0]: ["missing_closing_card", "missing_spoken_lines"], slots[1]: ["missing_closing_card", "missing_spoken_lines"],
                                                  slots[2]: ["missing_closing_card"]}
    V.check("rosa", "2031-W02", slots)   # a second run of the week adds nothing
    mine = {b["fingerprint"]: b for b in db.blockers() if b["fingerprint"] in ("rosa:missing_closing_card:account", "rosa:missing_spoken_lines:2031-W02", "rosa:system_fix:2031-W02:ai-label")}
    assert [(b["type"], b["status"], b["assignee"], sorted(v["slot_id"] for v in b["videos"] if v["slot_id"] in slots)) for _, b in sorted(mine.items())] == [
        ("missing_closing_card", "open", "member", slots), ("missing_spoken_lines", "open", "member", slots[:2]), ("system_fix", "open", "operator", slots[:2])]
    video = mine["rosa:missing_spoken_lines:2031-W02"]["videos"][0]
    assert video["segment"] == {"start_sec": 2, "end_sec": 12} and video["need"]["must_say"] == ["price", "who you are"] and video["need"]["words"] == [20, 28]
    assert sorted(b["type"] for b in db.blockers(slot_id=slots[2])) == ["missing_closing_card"]

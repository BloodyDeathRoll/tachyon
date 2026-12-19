"""A video's closing card, CTA, logo and links are its own account's (spine/brand.py): an account
without a card gets no video and nothing of another account's, and one account's card is
unreachable from another. The regression test for a video that ended on another account's card."""

import json
from pathlib import Path

import pytest
import yaml

from spine import brand as B
from spine import caption as K
from spine import clients as C
from spine import manual as M
from spine import week as W
from spine.db import DB

ROOT = Path(__file__).resolve().parent.parent
SURF = {"brand": "Surf Co", "cta": "surf.example →", "destination": {"kind": "website_url", "value": "https://surf.example/"},
        "caption_ctas": ["surf.example, link in bio.", "Free at surf.example, link in bio."]}
COACH = {"brand": "DANA FROM COACH & CO", "cta": "Book a strategy call, link in bio", "destination": {"kind": "link_in_bio"}, "handle": "@coach.co"}
ITEM = {"title": "t", "brief": "b", "hook": "h", "caption": "c", "at": "2026-01-05T06:30:00+00:00"}


@pytest.fixture
def clients(tmp_path, monkeypatch):
    """Three accounts side by side: surf and coach each with their own card, bare with none."""
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    monkeypatch.setattr(B, "PUBLIC", tmp_path / "public")   # a logo copied for Remotion lands here, not in the repo
    for name, card in (("surf", SURF), ("coach", COACH), ("bare", None)):
        (tmp_path / name / "posts").mkdir(parents=True)
        (tmp_path / name / "grants.yaml").write_text(yaml.safe_dump({"ig_user_id": "1", **({"closing_card": card} if card else {})}))
    (tmp_path / "surf" / "assets").mkdir()
    (tmp_path / "surf" / "assets" / "logo.svg").write_text("<svg/>")
    g = yaml.safe_load((tmp_path / "surf" / "grants.yaml").read_text())
    g["closing_card"]["logo"] = str((tmp_path / "surf" / "assets" / "logo.svg"))
    (tmp_path / "surf" / "grants.yaml").write_text(yaml.safe_dump(g))
    return tmp_path


def written(client: str, slot: str = "w01-01") -> dict:
    db = DB.for_client(C.client_dir(client))
    try:
        W.write_item(client, db, slot, dict(ITEM), 1, "2026-W01", engine="html")
    finally:
        db.close()
    return json.loads((C.client_dir(client) / "posts" / slot / "meta.json").read_text())


def everything(client: str, slot: str = "w01-01") -> str:
    """Every text made for one video of the client that could carry a brand: its meta and every prompt."""
    meta = written(client, slot)
    sd = C.client_dir(client) / "posts" / slot
    (sd / "meta.json").write_text(json.dumps({**meta, "film": {"engine": "remotion", "reel": "f", "story": "f-story", "source": "x.tsx", "music": None}}))
    remotion = W.film_prompt(client, slot)
    (sd / "meta.json").write_text(json.dumps(meta))
    return "\n".join([json.dumps(meta, ensure_ascii=False), remotion, W.html_prompt(client, slot),
                      W.plan_prompt(client, "2026-W01", [ITEM["at"]], sd / "plan.yaml"), K.rules(client)])


def test_an_account_without_a_card_gets_nothing_of_anyone_and_no_video(clients, monkeypatch):
    meta = written("bare")
    assert (meta["cta"], meta["landing"], meta["bio_link_while_live"]) == (None, None, None)
    called = []
    monkeypatch.setattr(W, "_claude", lambda *a, **k: called.append(a))
    with pytest.raises(B.MissingCard, match="no closing card is defined for bare"):
        W.produce("bare", "w01-01")
    assert called == []   # nothing was written, nothing rendered
    for text in (W.html_prompt("bare", "w01-01"), everything("bare", "w01-02")):   # a prompt built anyway names no end card and nobody's brand
        assert B.NO_CARD in text and "surf.example" not in text and "Book a strategy call" not in text and "rosa.surf" not in text and "rosa-icon" not in text
    db = DB.for_client(C.client_dir("bare"))
    assert db.post("w01-01")["state"] == "BRIEFED"   # it never entered production
    db.close()
    written("bare")
    for text in (W.plan_prompt("bare", "2026-W01", [ITEM["at"]], clients / "p.yaml"), K.rules("bare")):
        assert "surf.example" not in text and "Book a strategy call" not in text and "rosa" not in text.replace("clients/rosa", "").lower().replace("rosa screens", "")


def test_one_accounts_card_is_unreachable_from_another(clients):
    surf, coach = everything("surf"), everything("coach")
    for mine in ("surf.example", "Surf Co", "logo.svg"):
        assert mine in surf and mine not in coach, mine
    for theirs in ("Book a strategy call, link in bio", "DANA FROM COACH & CO", "@coach.co"):
        assert theirs in coach and theirs not in surf, theirs
    for text in (surf, coach):   # and nothing of the account the shared code was first written for
        assert "rosa.surf" not in text and "rosa-icon" not in text


def test_the_card_decides_the_cta_the_links_and_the_end_card(clients):
    meta = written("surf")
    assert meta["cta"] == "link in bio (surf.example on the end card)"
    assert meta["landing"] == "https://surf.example/"
    assert meta["bio_link_while_live"] == "https://surf.example/?utm_source=instagram&utm_medium=social&utm_campaign=w01-01"
    assert B.end_card("surf", B.require("surf")) == 'an end card with the logo, the name "Surf Co" and "surf.example →"'
    meta = written("coach")
    assert (meta["landing"], meta["bio_link_while_live"]) == (None, None)   # link in bio: no address of its own
    assert meta["cta"] == 'link in bio ("Book a strategy call, link in bio" on the end card)'
    assert B.end_card("coach", B.require("coach")) == 'an end card with the name "DANA FROM COACH & CO", "Book a strategy call, link in bio" and the handle "@coach.co"'
    assert 'vary the ending: "surf.example, link in bio.", "Free at surf.example, link in bio."' in K.rules("surf") and "URLs other than surf.example" in K.rules("surf")
    assert '"Book a strategy call, link in bio", "Link in bio."' in K.rules("coach") and "any URL" in K.rules("coach")


def test_a_caption_s_call_to_action_is_the_accounts_own(clients):
    tail = "\n\nb\n.\n.\n.\n#a #b #c\n"
    assert K.lint("Hook. surf.example" + tail, "surf") == []
    assert any("no CTA" in i for i in K.lint("Hook. surf.example" + tail, "coach"))   # another account's site is no CTA here
    assert any("no CTA (surf.example or link in bio)" in i for i in K.lint("Hook. No call to action." + tail, "surf"))
    assert K.lint("Hook. Book a strategy call, link in bio." + tail, "coach") == []
    assert any("no CTA (link in bio)" in i for i in K.lint("Hook. surf.example" + tail, "bare"))
    assert K.lint("Hook. Link in bio." + tail, "bare") == []


def test_what_a_card_must_have(clients):
    assert B.missing(None) == ["closing_card"]
    assert B.missing({}) == ["brand", "cta", "destination"]
    for d, ok in (({"kind": "link_in_bio"}, True), ({"kind": "website_url", "value": "surf.example"}, False), ({"kind": "website_url", "value": "https://surf.example"}, True),
                  ({"kind": "whatsapp", "value": "+972 50-123-4567"}, True), ({"kind": "whatsapp", "value": "call me"}, False),
                  ({"kind": "other", "value": ""}, False), ({"kind": "other", "value": "the shop on Main St"}, True), ({"kind": "pigeon"}, False)):
        assert (B.missing({"brand": "x", "cta": "y", "destination": d}) == []) is ok, d
    assert B.url({"destination": {"kind": "whatsapp", "value": "+972 50-123-4567"}}) == "https://wa.me/972501234567"
    with pytest.raises(B.MissingCard, match="the closing card has no destination for bare"):
        (clients / "bare" / "grants.yaml").write_text(yaml.safe_dump({"closing_card": {"brand": "x", "cta": "y"}}))
        B.require("bare")


def test_a_logo_is_the_accounts_own_file(clients):
    card = B.require("surf")
    assert B.logo("surf", card) == clients / "surf" / "assets" / "logo.svg"
    assert B.logo("coach", {**COACH, "logo": card["logo"]}) is None   # a path into another account's folder is no logo of this one
    assert B.logo("coach", {**COACH, "logo": "clients/coach/assets/none.png"}) is None


def test_a_video_planned_before_the_card_takes_it_when_it_is_made(clients, monkeypatch):
    written("bare")
    (clients / "bare" / "grants.yaml").write_text(yaml.safe_dump({"closing_card": SURF | {"brand": "Bare"}}))
    monkeypatch.setattr(W, "_produce_html", lambda *a: None)
    W.produce("bare", "w01-01")
    meta = json.loads((clients / "bare" / "posts" / "w01-01" / "meta.json").read_text())
    assert meta["landing"] == "https://surf.example/" and meta["cta"] == "link in bio (surf.example on the end card)"


def test_an_uploaded_video_carries_only_its_accounts_links(clients):
    assert {k: v for k, v in B.meta("coach", "s").items() if k != "cta"} == {"landing": None, "bio_link_while_live": None}
    assert "rosa" not in Path(M.__file__).read_text().lower().replace("clients/rosa", "")


def test_the_first_accounts_card_is_its_own_data_and_reads_as_before():
    """Rosa's card moved out of the shared code into Rosa's grants, word for word."""
    card = yaml.safe_load((ROOT / "clients" / "rosa" / "grants.yaml").read_text())["closing_card"]
    assert B.missing(card) == []
    assert (B.url(card), B.domain(card), B.shown(card)) == ("https://rosa.surf/", "rosa.surf", "rosa.surf")
    assert B.bio_link(card, "2026-w01-01") == "https://rosa.surf/?utm_source=instagram&utm_medium=social&utm_campaign=2026-w01-01"
    assert card["logo"] == "engines/remotion/public/fonts/rosa-icon.svg" and (ROOT / card["logo"]).is_file()
    for shared in ("week.py", "manual.py", "caption.py", "brand.py"):   # no default card left in the code every account runs
        src = (ROOT / "spine" / shared).read_text()
        assert "rosa.surf" not in src.replace("(rosa.surf)", "") and "rosa-icon" not in src, shared


def test_a_map_film_is_made_only_for_the_account_whose_card_it_ends_on(clients, monkeypatch):
    import importlib.util
    here = ROOT / "tools" / "spotfilm"
    monkeypatch.syspath_prepend(str(here))
    spec = importlib.util.spec_from_file_location("spotfilm_produce_own", here / "produce.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    for other in ("surf", "coach", "bare"):   # its end card is built in: another account never gets it
        with pytest.raises((SystemExit, B.MissingCard)):
            mod.own(other)
    monkeypatch.setattr(C, "CLIENTS", ROOT / "clients")
    monkeypatch.setattr(B, "PUBLIC", ROOT / "engines" / "remotion" / "public")
    mod.own("rosa")


APP_WORDS = ("captures", "Showreel", "Favorites", "surfer", "Rosa", "dude", "Phone", "spots.py", "3,056")


def test_an_account_without_an_app_is_offered_nobody_s_screens_films_or_voice(clients):
    text = everything("coach")
    for word in APP_WORDS:
        assert word not in text, word
    assert "In the voice clients/coach/brand.md gives its" in text   # its own voice, from its own brand file
    assert "the best\nbrand motion design out there" in text and "plain words>" in text
    assert W.motion_block(None, False) == W.motion_block(None)   # no style: the same line either way
    assert B.app("coach") is None


def test_the_app_account_keeps_its_screens_films_spots_and_voice(clients):
    """The first account's prompts read as they did before this moved into its grants (compared
    word for word when it moved: every prompt the same)."""
    rosa = yaml.safe_load((ROOT / "clients" / "rosa" / "grants.yaml").read_text())["app"]
    g = yaml.safe_load((clients / "surf" / "grants.yaml").read_text())
    (clients / "surf" / "grants.yaml").write_text(yaml.safe_dump({**g, "app": rosa}))
    text = everything("surf")
    for line in ("Study engines/remotion/src/Showreel.tsx, Favorites.tsx and lib.tsx first and use their parts:",
                 'Use staticFile("captures/<name>.png") for every app screen.', "Real Rosa app\nscreens only, from engines/remotion/public/captures",
                 "A surfer friend\n      telling you about one feature", "plain surfer words", "tools/spots.py surf pumping",
                 "app captures\nengines/remotion/public/captures/*.png (dark theme)"):
        assert line in text, line
    for line in ("Study engines/remotion/src/Showreel.tsx", "captures"):
        assert line not in everything("coach")   # still nothing of it for another account


def test_a_video_s_own_words_override_the_card_and_the_logo_stays_the_account_s(clients):
    over = {"closing_card": {"cta": "Join the workshop", "destination": {"kind": "website_url", "value": "https://surf.example/workshop"}, "logo": "../coach/x.svg"}}
    card = B.closing_card("surf", over)
    assert (card["brand"], card["cta"], B.url(card)) == ("Surf Co", "Join the workshop", "https://surf.example/workshop")
    assert card["logo"] == B.closing_card("surf")["logo"]   # a video never brings its own logo
    assert B.meta("surf", "w01-01", over)["landing"] == "https://surf.example/workshop"
    assert B.closing_card("bare", over) is None   # no account card: an override is no card


def test_an_uploaded_logo_is_read_from_the_account_s_own_folder(clients):
    (clients / "coach" / "assets").mkdir()
    (clients / "coach" / "assets" / "logo.png").write_bytes(b"\x89PNG")
    card = {**COACH, "logo": "clients/coach/assets/logo.png", "logo_key": "coach/brand/logo.png"}
    assert B.logo("coach", card) == (clients / "coach" / "assets" / "logo.png").resolve()
    assert B.logo("surf", card) is None   # the same path named by another account is not its logo


def test_a_pc_copies_the_uploaded_logo_only_when_it_changed(clients, monkeypatch):
    import hashlib
    png = b"\x89PNG\r\n\x1a\nlogo"
    card = {**COACH, "logo": "clients/coach/assets/logo.png", "logo_key": "coach/brand/logo.png", "logo_sha": hashlib.sha256(png).hexdigest()}
    calls = []
    monkeypatch.setattr(C.R, "call", lambda m, path, **k: calls.append(path) or png)
    assert C._pull_logo("coach", card) == "assets/logo.png"
    assert (clients / "coach" / "assets" / "logo.png").read_bytes() == png and calls == ["/api/brand/coach/logo"]
    assert C._pull_logo("coach", card) is None and len(calls) == 1   # the same file: not fetched again
    for bad in ("clients/surf/assets/logo.png", "clients/coach/assets/../x.png", "clients/coach/assets/evil.sh", "/etc/passwd"):
        assert C._pull_logo("coach", {**card, "logo": bad}) is None, bad
    assert len(calls) == 1


def test_a_pc_takes_only_the_logo_the_card_names_and_goes_on_without_one(clients, monkeypatch):
    import hashlib
    card = {**COACH, "logo": "clients/coach/assets/logo.png", "logo_key": "coach/brand/logo-1.png", "logo_sha": hashlib.sha256(b"right").hexdigest()}
    monkeypatch.setattr(C.R, "call", lambda *a, **k: b"wrong")
    assert C._pull_logo("coach", card) is None and not (clients / "coach" / "assets" / "logo.png").exists()

    def gone(*a, **k):
        raise C.R.RemoteError(404, "logo", "no logo")
    monkeypatch.setattr(C.R, "call", gone)
    assert C._pull_logo("coach", card) is None   # not uploaded yet: the pull goes on


def test_a_video_s_own_card_is_what_its_caption_ends_on(clients):
    """Operator, 2026-12-19: a member who changes a video's card to "Join the workshop" gets that in the caption too."""
    own = {"closing_card": {"cta": "Join the workshop", "destination": {"kind": "website_url", "value": "https://workshop.example/"}}}
    cta, urls = B.caption_cta("surf", own)
    assert "workshop.example" in cta and "surf.example" not in cta and urls == "URLs other than workshop.example"
    assert "surf.example" not in B.cta_words("surf", own)   # the account's caption endings name its own site, not the video's
    tail = "\n\nb\n.\n.\n.\n#a #b #c\n"
    assert any("no CTA" in i for i in K.lint("Hook. surf.example" + tail, "surf", own))
    assert K.lint("Hook. workshop.example" + tail, "surf", own) == []
    assert B.caption_cta("surf", {"closing_card": {"brand": "Surf Co Kids"}}) == B.caption_cta("surf")   # only the name changed: the same CTA


def test_the_caption_s_call_to_action_follows_the_video_s_card(clients):
    sd = clients / "surf" / "posts" / "w01-02"
    sd.mkdir(parents=True)
    (sd / "meta.json").write_text(json.dumps({"closing_card": {"cta": "Join the workshop", "destination": {"kind": "website_url", "value": "https://workshop.example/"}}}))
    (sd / "caption.txt").write_text("Hook line.\n\nWhat it shows.\nFree at surf.example, link in bio.\n.\n.\n.\n#a #b #c\n")
    asked = []

    def ask(prompt):
        asked.append(prompt)
        return "<caption>Hook line.\n\nWhat it shows.\nJoin the workshop at workshop.example.\n.\n.\n.\n#a #b #c</caption>"

    out = K.follow_card("surf", "w01-02", ask=ask)
    assert "workshop.example" in out and "surf.example" not in out
    assert (sd / "caption.txt").read_text() == out
    assert "workshop.example" in asked[0] and "Keep every\nother line exactly as it is" in asked[0]
    (sd / "caption.txt").write_text("")
    assert K.follow_card("surf", "w01-02", ask=ask) == "" and len(asked) == 1   # no caption yet: nothing to change


def test_a_video_card_that_says_the_same_keeps_the_account_s_caption_endings(clients):
    same = {"closing_card": {"brand": "Surf Co Kids", "cta": SURF["cta"], "destination": SURF["destination"]}}   # what the page saves on a new name
    assert B.cta_words("surf", same) == B.cta_words("surf")
    tail = "\n\nb\n.\n.\n.\n#a #b #c\n"
    assert K.lint("Hook. Free at surf.example, link in bio." + tail, "surf", same) == []


def test_a_caption_that_still_does_not_end_on_the_video_s_card_is_not_written(clients):
    sd = clients / "surf" / "posts" / "w01-03"
    sd.mkdir(parents=True)
    (sd / "meta.json").write_text(json.dumps({"closing_card": {"cta": "Join the workshop", "destination": {"kind": "website_url", "value": "https://workshop.example/"}}}))
    was = "Hook line.\n\nFree at surf.example, link in bio.\n.\n.\n.\n#a #b #c\n"
    (sd / "caption.txt").write_text(was)
    with pytest.raises(RuntimeError, match="does not fit the video's card"):
        K.follow_card("surf", "w01-03", ask=lambda p: "<caption>Hook line.\n\nNothing to do here.\n.\n.\n.\n#a #b #c</caption>")
    assert (sd / "caption.txt").read_text() == was


def test_an_account_with_no_card_gets_one_made_from_its_own_files(clients, monkeypatch):
    """Operator, 2026-12-19: Tachyon prepares the card itself; the member can change it any time."""
    (clients / "bare" / "brand.md").write_text("# Bare Studio\nA pottery studio in Haifa.\n")
    asked = []

    def ask(prompt):
        asked.append(prompt)
        return '{"brand": "Bare Studio", "cta": "Book a class", "destination": {"kind": "link_in_bio"}}'

    assert B.draft_card("bare", ask) == {"brand": "Bare Studio", "cta": "Book a class", "destination": {"kind": "link_in_bio"}}
    assert "clients/bare/brand.md" in asked[0] and "nothing of any\nother business" in asked[0]
    assert B.ensure_card("bare", ask) is True
    card = B.closing_card("bare")
    assert (card["brand"], card["made_by"]) == ("Bare Studio", "tachyon")
    assert B.draft_card("bare", ask) is None   # it has one now: never made over it
    assert B.draft_card("surf", ask) is None   # nor over an account's own


def test_a_made_card_is_never_another_account_s_and_not_made_without_files(clients):
    assert B.draft_card("bare", lambda p: "{}") is None   # no brand files: nothing to make it from
    (clients / "bare" / "brand.md").write_text("x")
    other = '{"brand": "Surf Co", "cta": "Hi", "destination": {"kind": "link_in_bio"}}'
    assert B.draft_card("bare", lambda p: other) is None   # another account's name
    site = '{"brand": "Bare", "cta": "Hi", "destination": {"kind": "website_url", "value": "https://surf.example/x"}}'
    assert B.draft_card("bare", lambda p: site) is None   # another account's site
    assert B.draft_card("bare", lambda p: '{"brand": "Bare"}') is None   # not whole
    assert B.draft_card("bare", lambda p: "no json") is None
    assert B.ensure_card("bare") is False   # the real Claude is not reached in tests: no card, nothing breaks


def test_a_made_card_leads_only_to_its_link_in_bio_or_its_own_https_site(clients):
    (clients / "bare" / "brand.md").write_text("# Bare Studio\n")
    for dest in ('{"kind": "whatsapp", "value": "+972501234567"}', '{"kind": "website_url", "value": "http://bare.example"}', '{"kind": "other", "value": "x"}'):
        assert B.draft_card("bare", lambda p, d=dest: f'{{"brand": "Bare", "cta": "Hi", "destination": {d}}}') is None, dest
    got = B.draft_card("bare", lambda p: '{"brand": "Bare", "cta": "Hi", "destination": {"kind": "website_url", "value": "https://bare.example", "evil": 1}}')
    assert got["destination"] == {"kind": "website_url", "value": "https://bare.example"}   # nothing but its kind and address
    (clients / "coach" / "brand.md").write_text("# Dana Coaching\n")
    assert B.draft_card("bare", lambda p: '{"brand": "Bare", "cta": "Book with Dana Coaching", "destination": {"kind": "link_in_bio"}}') is None   # another account's title


def test_a_draft_that_made_no_card_waits_a_day_before_it_is_tried_again(clients, monkeypatch, tmp_path):
    monkeypatch.setattr(B, "_draft_marks", lambda: tmp_path)
    (clients / "bare" / "brand.md").write_text("# Bare Studio\n")
    calls = []

    def fails(prompt, cwd=None):
        calls.append(cwd)
        raise RuntimeError("no answer")
    monkeypatch.setattr(B, "_ask_claude", fails)
    assert B.ensure_card("bare") is False and calls == [clients / "bare"]   # asked in the account's own folder
    assert B.ensure_card("bare") is False and len(calls) == 1   # not again on the next plan check


def test_a_card_the_member_began_is_never_replaced_by_one_made_for_them(clients):
    import yaml as Y
    (clients / "bare" / "brand.md").write_text("# Bare Studio\n")
    g = Y.safe_load((clients / "bare" / "grants.yaml").read_text())
    (clients / "bare" / "grants.yaml").write_text(Y.safe_dump({**g, "closing_card": {"brand": "Bare", "cta": ""}}))
    assert B.draft_card("bare", lambda p: '{"brand": "X", "cta": "Y", "destination": {"kind": "link_in_bio"}}') is None


def test_another_account_s_name_counts_only_as_a_whole_word_and_a_generic_title_not_at_all(clients):
    (clients / "bare" / "brand.md").write_text("# Bare Studio\n")
    (clients / "coach" / "brand.md").write_text("# Brand\n")   # a generic title names nobody
    ok = B.draft_card("bare", lambda p: '{"brand": "Bare Studio", "cta": "Shop the brand new mugs", "destination": {"kind": "link_in_bio"}}')
    assert ok and ok["cta"] == "Shop the brand new mugs"
    (clients / "surf" / "brand.md").write_text("# Ace\n")
    assert B.draft_card("bare", lambda p: '{"brand": "Bare Studio", "cta": "Make space for clay", "destination": {"kind": "link_in_bio"}}')   # "ace" inside "space": not a name
    assert B.draft_card("bare", lambda p: '{"brand": "Bare Studio", "cta": "Better than Ace", "destination": {"kind": "link_in_bio"}}') is None


def test_claude_s_limit_does_not_hold_the_draft_for_a_day(clients, monkeypatch, tmp_path):
    from spine import limit as LIM
    monkeypatch.setattr(B, "_draft_marks", lambda: tmp_path)
    (clients / "bare" / "brand.md").write_text("# Bare Studio\n")
    calls = []

    def limited(prompt, cwd=None):
        calls.append(1)
        raise LIM.LimitReached("You've hit your limit · resets 3am")
    monkeypatch.setattr(B, "_ask_claude", limited)
    assert B.ensure_card("bare") is False and B.ensure_card("bare") is False
    assert len(calls) == 2   # asked again on the next check


def test_a_card_that_fails_to_save_never_breaks_the_plan_check_and_is_tried_again(clients, monkeypatch, tmp_path):
    from spine import db as D
    marks = tmp_path / "marks"
    monkeypatch.setattr(B, "_draft_marks", lambda: marks)
    (clients / "bare" / "brand.md").write_text("# Bare Studio\n")
    answer = '{"brand": "Bare Studio", "cta": "Book a class", "destination": {"kind": "link_in_bio"}}'
    calls, saves, fresh = [], [], []

    class Online:
        def card_draft(self, card):
            saves.append(card)
            if len(saves) == 1:
                raise RuntimeError("HTTP 503")
            return {"saved": False}   # the member saved a card meanwhile: theirs stands

        def close(self):
            pass
    monkeypatch.setattr(D.DB, "for_client", classmethod(lambda cls, d: Online()))
    monkeypatch.setattr(B, "_ask_claude", lambda p, cwd=None: calls.append(1) or answer)
    real = B.C.load_grants
    monkeypatch.setattr(B.C, "load_grants", lambda c, fresh_=False, **k: fresh.append(k.get("fresh")) or real(c, **k))
    assert B.ensure_card("bare") is False   # the save failed: no error out of the plan check
    assert not marks.exists()               # and not held a day: tried again on the next check
    assert B.ensure_card("bare") is False and len(calls) == 2
    assert True in fresh                     # not saved: the grants are read again, so the member's card is seen


def test_the_online_lookup_or_the_reread_failing_never_breaks_the_plan_check(clients, monkeypatch, tmp_path):
    from spine import db as D
    monkeypatch.setattr(B, "_draft_marks", lambda: tmp_path / "marks")
    (clients / "bare" / "brand.md").write_text("# Bare Studio\n")
    monkeypatch.setattr(B, "_ask_claude", lambda p, cwd=None: '{"brand": "Bare Studio", "cta": "Book a class", "destination": {"kind": "link_in_bio"}}')

    def down(cls, d):
        raise RuntimeError("no network")
    monkeypatch.setattr(D.DB, "for_client", classmethod(down))
    assert B.ensure_card("bare") is False   # the Worker can't be reached: no error out of the check

    done = []

    class Saves:
        def card_draft(self, card):
            done.append(card)
            return {"saved": True}

        def close(self):
            pass
    monkeypatch.setattr(D.DB, "for_client", classmethod(lambda cls, d: Saves()))
    real = B.C.load_grants

    def reread(c, **k):
        if done:   # only reading the settings again, after the save
            raise RuntimeError("HTTP 503")
        return real(c, **k)
    monkeypatch.setattr(B.C, "load_grants", reread)
    assert B.ensure_card("bare") is True    # saved, though the settings could not be read again

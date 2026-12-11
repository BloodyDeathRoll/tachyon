"""spine/caption.py: one structure for every post text; no data credits in it, and the film's
footage credit as its one credit line (never on the video)."""

import json
import subprocess

import pytest
import yaml

from spine import caption as K
from spine import clients as C

GOOD = """Why Good and not Epic? Open the spot and the bars tell you. rosa.surf, link in bio.

Every rating comes with its reasons: size, period and wind.

3,056 spots worldwide, 16 days out. Free.
.
.
.
#surfforecast #pipeline #northshore
"""
CREDITS = "Waves: NOAA GFS-Wave + ECMWF open data (CC-BY 4.0) · Weather by Open-Meteo.com (CC-BY 4.0)"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    d = tmp_path / "demo"
    for i, tags in enumerate(["#a #b #c", "#a #b #d", "#a #c #e"]):
        (d / "posts" / f"s{i}").mkdir(parents=True)
        (d / "posts" / f"s{i}" / "caption.txt").write_text(f"x rosa.surf\n.\n.\n.\n{tags}\n")
    (d / "grants.yaml").write_text(yaml.safe_dump({"ig_user_id": "1"}))
    return "demo"


def test_live_structure_passes():
    assert K.lint(GOOD) == []


def test_credits_are_flagged_and_stripped():
    bad = GOOD.replace("3,056 spots", CREDITS + "\n\n3,056 spots")
    assert any("credits" in i for i in K.lint(bad))
    fixed = K.normalize(bad)
    assert "NOAA" not in fixed and K.lint(fixed) == []


def test_missing_spacer_and_tags_are_filled_from_the_clients_usual(client):
    t = K.ensure(client, "Free forecast. rosa.surf, link in bio.\n\n#x #y #z")
    assert t.endswith(".\n.\n.\n#x #y #z\n") and K.lint(t) == []
    t = K.ensure(client, "Free forecast. rosa.surf, link in bio.")
    assert t.split("\n")[-2].split()[0] == "#a" and set(t.split("\n")[-2].split()) == {"#a", "#b", "#c"}
    assert K.lint(t) == []


def test_ensure_asks_claude_only_when_it_cannot_repair(client):
    asked = []

    def ask(p):
        asked.append(p)
        return f"<caption>{GOOD}</caption>"
    assert K.ensure(client, GOOD, ask=ask) == GOOD and asked == []
    assert K.ensure(client, "No call to action here.", ask=ask) == GOOD and "no CTA" in asked[0]


def test_comment_for_link_and_em_dash_are_flagged():
    assert any("comment" in i for i in K.lint(GOOD.replace("Free.", "Comment SURF for the link.")))
    assert any("em dash" in i for i in K.lint(GOOD.replace("Free.", "Free — always.")))


def test_upload_caption_written_from_the_video(client, tmp_path, monkeypatch):
    sd = C.client_dir(client) / "posts" / "up"
    sd.mkdir()
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:size=108x192:rate=30:duration=3",
                    "-c:v", "libx264", str(sd / "video.mp4")], check=True)
    monkeypatch.setattr(K, "transcript", lambda v: "okay so the swell is pumping")
    seen = []

    def ask(p):
        seen.append(p)
        return "<caption>Swell's pumping. rosa.surf, link in bio.\n\n" + CREDITS + "\n\nFree.</caption>"
    text = K.write_for_upload(client, "up", ask=ask)
    assert "frame-1.jpg" in seen[0] and "swell is pumping" in seen[0]
    assert "NOAA" not in text and K.lint(text) == [] and (sd / "caption.txt").read_text() == text


def test_upload_caption_never_overwrites_the_operators(client, monkeypatch):
    sd = C.client_dir(client) / "posts" / "up"
    sd.mkdir()
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:size=108x192:rate=30:duration=3",
                    "-c:v", "libx264", str(sd / "video.mp4")], check=True)
    (sd / "caption.txt").write_text("mine\n")
    monkeypatch.setattr(K, "transcript", lambda v: "")
    assert K.write_for_upload(client, "up", ask=lambda p: f"<caption>{GOOD}</caption>") == "mine\n"


def _film(client_dir, slot, source_text, sources_md=None, caption=GOOD):
    sd = client_dir / "posts" / slot
    (sd / "film").mkdir(parents=True)
    (sd / "film" / "index.html").write_text(source_text)
    if sources_md is not None:
        (sd / "film" / "SOURCES.md").write_text(sources_md)
    (sd / "meta.json").write_text(json.dumps({"film": {"engine": "html", "dir": str(sd / "film"), "source": str(sd / "film" / "index.html")}}))
    if caption is not None:
        (sd / "caption.txt").write_text(caption)
    return sd


def test_the_footage_credit_is_a_line_of_the_post_text_right_above_the_dots(client, tmp_path):
    sd = _film(tmp_path / "demo", "w1", "<!-- over real surf footage (Pixabay) --><h1>Dawn.</h1>",
               "| c1.mp4 | https://pixabay.com/videos/ocean-74888/ |")
    assert K.footage_sources("demo", "w1") == ["Pixabay"]
    assert K.credit_slot("demo", "w1") is True
    text = (sd / "caption.txt").read_text()
    assert text == GOOD.replace("16 days out. Free.\n.\n", "16 days out. Free.\n\nFootage: Pixabay\n.\n")
    assert K.lint(text) == []                       # the credit line is the one place the library is named
    assert K.normalize(text) == text                # and a repair keeps it where it is
    assert K.credit_slot("demo", "w1") is False     # set once: a second render changes nothing
    # the film changes its footage: the line follows it
    (sd / "film" / "SOURCES.md").write_text("| c1.mp4 | https://www.pexels.com/video/1/ |\n| c2.mp4 | https://pixabay.com/videos/x-2/ |")
    assert K.credit_slot("demo", "w1") is True
    assert "\n\nFootage: Pixabay, Pexels\n.\n.\n.\n#surfforecast" in (sd / "caption.txt").read_text()
    # no stock footage any more: the line goes, the rest is as the operator had it
    (sd / "film" / "SOURCES.md").write_text("app captures only")
    (sd / "film" / "index.html").write_text("<h1>Dawn.</h1>")
    assert K.credit_slot("demo", "w1") is True
    assert (sd / "caption.txt").read_text() == GOOD


def test_a_clip_from_the_footage_tools_ledger_is_pixabay_footage_when_the_film_plays_it(client, tmp_path):
    # W51-04: the ledger is {file: id} and names no library, the film's source names none either
    sd = _film(tmp_path / "demo", "w4", '<video id="v" src="coast.mp4" muted></video>')
    (sd / "film" / "pixabay.json").write_text(json.dumps({"coast.mp4": 207527}))
    assert K.footage_sources("demo", "w4") == ["Pixabay"]
    assert K.credit_slot("demo", "w4") is True and "\n\nFootage: Pixabay\n.\n.\n.\n" in (sd / "caption.txt").read_text()
    # a clip that was fetched and is not in the film earns no credit; a broken ledger is no ledger
    sd = _film(tmp_path / "demo", "w5", "<h1>Only the app.</h1>")
    (sd / "film" / "pixabay.json").write_text(json.dumps({"coast.mp4": 207527}))
    assert K.footage_sources("demo", "w5") == []
    (sd / "film" / "pixabay.json").write_text("{")
    assert K.footage_sources("demo", "w5") == []


def test_a_film_without_stock_footage_gets_no_credit_and_an_unwritten_caption_is_left_alone(client, tmp_path):
    sd = _film(tmp_path / "demo", "w2", "<h1>Only the app.</h1>")
    assert K.footage_sources("demo", "w2") == []
    assert K.credit_slot("demo", "w2") is False and (sd / "caption.txt").read_text() == GOOD
    sd = _film(tmp_path / "demo", "w3", "<!-- Pixabay footage -->", caption="")
    assert K.credit_slot("demo", "w3") is False and (sd / "caption.txt").read_text() == ""
    sd = _film(tmp_path / "demo", "w4", "<!-- Pixabay footage -->", caption="Just a line, no dots.\n")
    assert K.credit_slot("demo", "w4") is True
    assert (sd / "caption.txt").read_text() == "Just a line, no dots.\n\nFootage: Pixabay\n"


def test_pixabay_anywhere_else_in_a_caption_is_still_flagged():
    bad = GOOD.replace("Every rating", "Shot on Pixabay clips. Every rating")
    assert any("Pixabay" in i for i in K.lint(bad))
    assert K.lint(K.with_credit(GOOD, ["Pixabay"])) == []


def test_a_credit_drawn_on_the_video_fails_qa(tmp_path):
    from spine import revise as R
    sd = tmp_path / "s"
    sd.mkdir()
    film = sd / "index.html"
    (sd / "meta.json").write_text(json.dumps({"film": {"engine": "html", "source": str(film)}}))
    film.write_text("<!-- real surf footage (Pixabay), Footage: Pixabay was here -->\n<div id=end>rosa.surf</div>\n<script>// Footage: Pixabay\nconst clip = 'c1.mp4';</script>")
    assert R.screen_credit(film) is None and "credit on the video" not in R.spec_verdicts(sd)   # named in comments only
    film.write_text('<div id="credit">Footage: Pixabay</div>')
    assert R.screen_credit(film) == "Footage: Pixabay"
    assert R.spec_verdicts(sd)["credit on the video"].startswith("VERDICT: FAIL")
    assert R._qa_md("s", R.spec_verdicts(sd), None, None).rstrip().endswith("NEEDS_REVISION")
    film.write_text("const End = () => <Sub>Video by Pexels</Sub>;")
    assert R.screen_credit(film) == "Video by Pexels"

"""What a weekly film writer could not get in W51 (2026-12-11), when 9 of 14 films were not written:
the app's spot list (tools/spots.py), the country view of a map film (tools/spotfilm/country.py),
and the rule that nobody answers a question."""
import importlib.util
import io
import json
from pathlib import Path

import pytest

from spine import clients as C
from spine import formats as F
from spine import revise as R
from spine import week as W

TOOLS = Path(__file__).resolve().parent.parent / "tools"

SPOTS = {
    "soup-bowl": {"name": "Soup Bowl", "region": "Barbados", "country": "Barbados", "town": "Bathsheba", "lat": 13.2144, "lon": -59.5221, "rating": 40, "bucket": "FAIR"},
    "tent-bay": {"name": "Tent Bay", "region": "Barbados", "country": "Barbados", "town": "Bathsheba", "lat": 13.2114, "lon": -59.5143, "rating": 38, "bucket": "FAIR"},
    "la-graviere": {"name": "La Gravière", "region": "Landes", "country": "France", "town": "Hossegor", "lat": 43.6739, "lon": -1.442, "rating": 60, "bucket": "GOOD"},
    "bathsheba-point": {"name": "Bathsheba Point", "region": "Barbados", "country": "Barbados", "town": None, "lat": 13.2, "lon": -59.52},
}


def load(name: str, path: Path, monkeypatch):
    monkeypatch.syspath_prepend(str(path.parent))
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def spots(monkeypatch, tmp_path):
    mod = load("tool_spots", TOOLS / "spots.py", monkeypatch)
    monkeypatch.setattr(mod, "CACHE", tmp_path / "cache")
    return mod


@pytest.fixture
def country(monkeypatch):
    return load("tool_country", TOOLS / "spotfilm" / "country.py", monkeypatch)


class Reply(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_find_matches_name_town_and_country_names_first(spots):
    assert [s for s, _ in spots.find(SPOTS, "bathsheba")] == ["bathsheba-point", "soup-bowl", "tent-bay"]   # the name, then the town
    assert [s for s, _ in spots.find(SPOTS, "Soup  BOWL barbados")] == ["soup-bowl"]                         # every word, any field
    assert [s for s, _ in spots.find(SPOTS, "graviere")] == ["la-graviere"]                                   # accents folded
    assert spots.find(SPOTS, "lahinch") == [] and spots.find(SPOTS, "  ") == []


def test_near_is_by_distance_and_a_line_says_the_page(spots):
    got = spots.near(SPOTS, 13.2144, -59.5221, 5)
    assert [s for s, _, _ in got] == ["soup-bowl", "tent-bay", "bathsheba-point"] and got[0][2] == 0
    assert spots.near(SPOTS, 53.0, -9.4, 120) == []
    assert spots.line("soup-bowl", SPOTS["soup-bowl"]) == "soup-bowl | Soup Bowl, Bathsheba, Barbados | 13.2144,-59.5221 | today FAIR 40 | /spot/soup-bowl"
    assert spots.line("bathsheba-point", SPOTS["bathsheba-point"], 1.6).endswith("| today ? | /spot/bathsheba-point | 2 km")


def test_the_list_is_the_live_index_kept_an_hour(spots):
    asked = []

    def opener(req, timeout):
        asked.append(req.full_url)
        return Reply(json.dumps({"spots": SPOTS}).encode())
    assert spots.load("rosa", opener, now=1000.0) == SPOTS
    assert asked == [spots.INDEX["rosa"]]
    f = spots.CACHE / "spots-rosa.json"
    age = f.stat().st_mtime
    assert spots.load("rosa", opener, now=age + spots.KEEP - 1) == SPOTS and len(asked) == 1   # the kept copy
    assert spots.load("rosa", opener, now=age + spots.KEEP + 1) == SPOTS and len(asked) == 2   # an hour on: asked again
    with pytest.raises(KeyError):
        spots.load("nobody", opener)


def test_a_spot_the_app_lacks_is_said_plainly(spots, monkeypatch, capsys):
    monkeypatch.setattr(spots, "load", lambda client: SPOTS)
    assert spots.main(["rosa", "find", "lahinch"]) == 0
    assert capsys.readouterr().out.startswith('no spot matches "lahinch": it has no page in the app.')
    assert spots.main(["rosa", "near", "53.0", "-9.4"]) == 0
    assert capsys.readouterr().out == "no listed spot within 100 km: ask for a wider circle\n"
    assert spots.main(["rosa", "find", "bathsheba"]) == 0
    assert capsys.readouterr().out.splitlines()[1].startswith("soup-bowl | Soup Bowl, Bathsheba, Barbados")
    assert spots.main(["rosa"]) == 2 and spots.main(["rosa", "near", "1"]) == 2


def test_country_view_cuts_sat_pys_box_and_writes_the_picture(country, tmp_path):
    import sat
    u = country.url(13.2144, -59.5221, 1200, 2400)
    assert u.startswith("https://gibs.earthdata.nasa.gov/wms/epsg3857/best/wms.cgi?")
    assert "LAYERS=BlueMarble_NextGeneration" in u and "WIDTH=2400&HEIGHT=2400" in u and "CRS=EPSG%3A3857" in u
    box = [float(x) for x in u.split("BBOX=")[1].split("&")[0].split("%2C")]
    assert box == pytest.approx(list(sat.bounds(13.2144, -59.5221, 1200)), abs=0.01)   # a zoom into sat.py's picture does not jump
    seen = []

    def opener(req, timeout):
        seen.append(req.full_url)
        return Reply(b"\xff\xd8jpeg")
    out = tmp_path / "film" / "country.v2"   # a dot in the prefix stays
    info = country.fetch(13.2144, -59.5221, 1200, out, 1200, opener)
    assert seen == [country.url(13.2144, -59.5221, 1200, 1200)]
    assert (tmp_path / "film" / "country.v2.jpg").read_bytes() == b"\xff\xd8jpeg"
    assert json.loads((tmp_path / "film" / "country.v2.json").read_text()) == info
    assert info["source"] == "NASA Blue Marble Next Generation, GIBS WMS EPSG:3857" and info["width_km"] == 1200


def test_country_view_refuses_an_error_page_and_bad_numbers(country, tmp_path):
    with pytest.raises(RuntimeError, match="no picture from NASA GIBS: <ServiceException"):
        country.fetch(13.2, -59.5, 1200, tmp_path / "c", opener=lambda req, timeout: Reply(b"<ServiceException>bad layer</ServiceException>"))
    assert not (tmp_path / "c.jpg").exists()
    for bad in ((91, 0, 1200, 2400), (0, 181, 1200, 2400), (0, 0, 0, 2400), (0, 0, 1200, 99999)):
        with pytest.raises(ValueError):
            country.fetch(bad[0], bad[1], bad[2], tmp_path / "c", bad[3], opener=lambda req, timeout: pytest.fail("not asked"))


@pytest.mark.parametrize("allowed", [R.ALLOWED, R.ALLOWED_HTML, W.ALLOWED_FILM])
def test_every_film_writer_may_run_both_lookups(allowed):
    got = R.tools(allowed)
    assert "Bash(.venv/bin/python tools/spots.py:*)" in got and "Bash(.venv/bin/python tools/spotfilm/country.py:*)" in got


def test_the_planner_checks_its_spots_against_the_app():
    assert "Bash(.venv/bin/python tools/spots.py:*)" in R.tools(W.ALLOWED_PLAN)
    assert "country.py" not in W.ALLOWED_PLAN and "country.py" not in F.ALLOWED   # only who draws a map
    prompt = W.plan_prompt("rosa", "2099-W02", ["2099-01-12T06:30:00+00:00"], W.ROOT / "x.yaml")
    assert "`.venv/bin/python tools/spots.py rosa find <name, town or country>`" in prompt
    assert "No line for it means no page: pick a listed spot instead." in prompt


def test_weekly_film_prompts_name_the_lookups_and_say_nobody_answers(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    sd = tmp_path / "demo" / "posts" / "s1"
    sd.mkdir(parents=True)
    (tmp_path / "demo" / "grants.yaml").write_text("display_name: Demo\n")
    (sd / "brief.md").write_text("# T\n\nHook: x\n\nbrief")
    (sd / "meta.json").write_text(json.dumps({"title": "T", "film": {"engine": "html", "dir": "clients/demo/posts/s1/film"}}))
    for prompt in (W.html_prompt("demo", "s1"), W.film_prompt("demo", "s1")):
        assert "`.venv/bin/python tools/spots.py demo find <name, town or country>`" in prompt
        assert "`.venv/bin/python tools/spotfilm/country.py <lat> <lon> <width_km> <out_prefix> [px]`" in prompt
        assert "this run has no operator" in prompt and "A reply that ends in a question leaves no video." in prompt
    hint = R.capture_hint("demo")   # an edit run has an operator behind it: the lookups, not the rule
    assert "tools/spots.py demo find" in hint and "no operator" not in hint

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
    hot = dict(SPOTS["la-graviere"], h=[1.4, 2.0])
    assert spots.line("la-graviere", hot, used=None, rng=[1, 2]).endswith("| today GOOD 60, 1.4-2 m | intermediate to expert | /spot/la-graviere | new")
    assert spots.line("la-graviere", hot, 3.2, used="2026-w50-06").endswith("| /spot/la-graviere | used in 2026-w50-06 | 3 km")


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
    monkeypatch.setattr(spots, "posts_text", lambda client: {})
    assert spots.main(["rosa", "find", "lahinch"]) == 0
    assert capsys.readouterr().out.startswith('no spot matches "lahinch": it has no page in the app.')
    assert spots.main(["rosa", "near", "53.0", "-9.4"]) == 0
    assert capsys.readouterr().out == "no listed spot within 100 km: ask for a wider circle\n"
    assert spots.main(["rosa", "find", "bathsheba"]) == 0
    assert capsys.readouterr().out.splitlines()[1] == "soup-bowl | Soup Bowl, Bathsheba, Barbados | 13.2144,-59.5221 | today FAIR 40 | /spot/soup-bowl | new"
    assert spots.main(["rosa"]) == 2 and spots.main(["rosa", "near", "1"]) == 2 and spots.main(["rosa", "find"]) == 2


HOT = {   # the operator's rule (2026-12-11): unused, for intermediates and experts; "pumping right now" is the season, not today's rating
    "coxos": {"name": "Coxos (Ericeira)", "town": "São Lourenço", "country": "Portugal", "rating": 99, "bucket": "FIRING", "h": [1.5, 2.2]},
    "la-salina": {"name": "La Salina", "town": "La Salina", "country": "Mexico", "rating": 100, "bucket": "FIRING", "h": [1.8, 2.8]},
    "la-fonda": {"name": "La Fonda", "country": "Mexico", "rating": 98, "bucket": "FIRING"},
    "la-mision": {"name": "La Misión", "country": "Mexico", "rating": 97, "bucket": "FIRING"},
    "baja-malibu": {"name": "Baja Malibu", "country": "Mexico", "rating": 96, "bucket": "FIRING"},
    "rams": {"name": "Rams", "country": "Sri Lanka", "rating": 95, "bucket": "FIRING"},
    "nolevel": {"name": "No Level", "country": "Fiji", "rating": 94, "bucket": "FIRING"},
    "jobos": {"name": "Jobos", "country": "Puerto Rico", "rating": 52, "bucket": "GOOD"},
    "amoreira": {"name": "Amoreira", "country": "Portugal", "rating": 90, "bucket": "FIRING"},
}
RANGES = {"rams": [2, 3], "nolevel": None, "jobos": [1, 2]}   # the rest: intermediate to expert


def test_used_is_a_post_that_names_the_spot_as_whole_words(spots, tmp_path):
    sd = tmp_path / "clients" / "rosa" / "posts" / "2026-w50-06"
    sd.mkdir(parents=True)
    (sd / "caption.txt").write_text("Coxos, Portugal.\n\nPortugal's best right.")
    (sd / "meta.json").write_text(json.dumps({"title": "Coxos period"}))
    (tmp_path / "clients" / "rosa" / "posts" / "empty").mkdir()
    texts = spots.posts_text("rosa", tmp_path)
    assert list(texts) == ["2026-w50-06"]
    assert spots.used_in("coxos", HOT["coxos"], texts) == "2026-w50-06"                 # the bracket is not part of the name
    assert spots.used_in("la-salina", HOT["la-salina"], texts) is None
    assert spots.used_in("right", {"name": "Righ"}, texts) is None                       # whole words only
    assert spots.used_in("best-right", {"name": "Best Right"}, texts) == "2026-w50-06"  # a shared name counts: no repeat


def test_pumping_is_unused_and_for_the_clients_surfers_whatever_today_rates(spots):
    texts = {"2026-w50-06": " coxos portugal "}
    asked = []

    def level(sid):
        asked.append(sid)
        return RANGES.get(sid, [1, 2])
    got = spots.pumping("rosa", HOT, texts, level=level)
    # not Coxos (used), not Rams (expert to pro), not a spot with no level, and no fourth spot of one
    # country. Jobos is in: GOOD today, and today's rating only orders the list (the season decides)
    assert [sid for sid, _, _ in got] == ["la-salina", "la-fonda", "la-mision", "amoreira", "jobos"]
    assert "coxos" not in asked and "baja-malibu" not in asked   # no request for a spot already out
    assert [sid for sid, _, _ in spots.pumping("rosa", HOT, texts, "mexico", level=level)] == ["la-salina", "la-fonda", "la-mision", "baja-malibu"]
    assert [sid for sid, _, _ in spots.pumping("rosa", HOT, texts, "puerto rico", level=level)] == ["jobos"]
    assert spots.pumping("rosa", HOT, texts, "fiji", level=level) == []
    assert spots.fits([1, 2], (1, 2)) and spots.fits([1, 1], (1, 2))
    assert not spots.fits([1, 3], (1, 2)) and not spots.fits([0, 2], (1, 2)) and not spots.fits(None, (1, 2))


def test_a_spots_level_comes_from_its_own_record_and_is_kept(spots):
    asked = []

    def opener(req, timeout):
        asked.append(req.full_url)
        return Reply(json.dumps({"spot": {"id": "la-salina", "level": {"range": [1, 2], "why": []}}}).encode())
    assert spots.level_of("rosa", "la-salina", opener, now=1000.0) == [1, 2]
    assert asked == ["https://rosa-data-opal.vercel.app/data/spots/la-salina.json"]
    assert spots.level_of("rosa", "la-salina", opener, now=1000.0 + spots.LEVEL_KEEP - 1) == [1, 2] and len(asked) == 1
    assert spots.level_of("rosa", "bare", lambda req, timeout: Reply(b'{"spot": {"id": "bare"}}'), now=1000.0) is None   # the app holds none
    assert spots.level_text([1, 2]) == "intermediate to expert" and spots.level_text([2, 2]) == "expert" and spots.level_text(None) == "level ?"


def test_pumping_prints_the_rule_when_nothing_fits(spots, monkeypatch, capsys):
    monkeypatch.setattr(spots, "load", lambda client: HOT)
    monkeypatch.setattr(spots, "posts_text", lambda client: {"2026-w50-06": " coxos "})
    monkeypatch.setattr(spots, "level_of", lambda client, sid: RANGES.get(sid, [1, 2]))
    assert spots.main(["rosa", "pumping"]) == 0
    out = capsys.readouterr().out.splitlines()
    assert out[0] == "la-salina | La Salina, Mexico | None,None | today FIRING 100, 1.8-2.8 m | intermediate to expert | /spot/la-salina | new"
    assert len(out) == 5 and all(o.endswith("| new") for o in out)
    assert spots.main(["rosa", "pumping", "fiji"]) == 0
    assert capsys.readouterr().out == 'no unused spot for intermediate to expert surfers in "fiji": try another place\n'
    assert spots.main(["rosa", "find", "coxos"]) == 0
    assert capsys.readouterr().out.strip().endswith("| /spot/coxos | used in 2026-w50-06")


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




@pytest.fixture
def sat(country):   # country.py puts tools/spotfilm on the path and imports sat
    import sat
    return sat


def test_sat_reads_the_files_own_smaller_copy_when_the_picture_is_coarse(sat):
    ten = [2, 4, 8, 16]                                    # a 10 m band's overviews: 20, 40, 80, 160 m
    assert sat.overview_level(10, ten, 42.9) == 1          # a 60 km picture 1400 px wide: the 40 m copy, not the full file
    assert sat.overview_level(10, ten, 66.7) == 1
    assert sat.overview_level(10, ten, 390) == 3           # the copy the passes are compared on
    assert sat.overview_level(10, ten, 20) == 0
    assert sat.overview_level(10, ten, 10) is None         # a 24 km picture 2400 px wide needs the full size
    assert sat.overview_level(10, [], 500) is None


def test_sat_has_two_hosts_and_takes_esas_offset_off_the_raw_one(sat):
    pc, aws = sat.SOURCES
    assert (pc["name"], pc["nir"], pc["raw"]) == ("planetary-computer", "B08", True) and pc["token"]
    assert (aws["name"], aws["nir"], aws["raw"], aws["token"]) == ("earth-search", "nir", False, None)
    new, old = {"properties": {"s2:processing_baseline": "05.12"}}, {"properties": {"s2:processing_baseline": "03.01"}}
    assert sat.boa_offset(pc, new) == 1000 and sat.boa_offset(pc, old) == 0
    assert sat.boa_offset(aws, new) == 0                   # Earth Search took it out already
    assert "GDAL_HTTP_LOW_SPEED_LIMIT" in sat.GDAL and "GDAL_HTTP_LOW_SPEED_TIME" in sat.GDAL   # a crawling host is given up


def test_sat_passes_group_a_days_tiles_whatever_the_host_calls_the_satellite(sat):
    def item(i, day, platform, cloud):
        return {"id": i, "properties": {"datetime": f"{day}T01:46:51Z", "platform": platform, "eo:cloud_cover": cloud}}
    asked = []

    def opener(req, timeout):
        asked.append((req.full_url, json.loads(req.data)))
        return Reply(json.dumps({"features": [item("a", "2026-05-17", "Sentinel-2C", 9), item("b", "2026-03-01", "sentinel-2b", 4),
                                              item("c", "2026-05-17", "sentinel-2c", 11)]}).encode())
    ps = sat.passes(35.55, 134.25, 60, stac="https://host.test/search", opener=opener)
    assert [[f["id"] for f in fs] for fs in ps] == [["b"], ["a", "c"]]   # least cloudy first; one pass per day and satellite
    url, body = asked[0]
    assert url == "https://host.test/search" and body["collections"] == ["sentinel-2-l2a"] and body["query"] == {"eo:cloud_cover": {"lt": 30}}


def test_sat_asks_the_next_host_when_one_fails_and_says_so_when_none_gives(sat, monkeypatch, tmp_path, capsys):
    tried = []

    def fetch_from(source, lat, lon, width_km, out, px):
        tried.append(source["name"])
        if source["name"] == "planetary-computer":
            raise OSError("Read failed")
        return {"source": source["name"]}
    monkeypatch.setattr(sat, "fetch_from", fetch_from)
    assert sat.fetch(35.55, 134.25, 60, tmp_path / "t", 1400) == {"source": "earth-search"}
    assert tried == ["planetary-computer", "earth-search"] and "sat: planetary-computer: Read failed" in capsys.readouterr().err
    monkeypatch.setattr(sat, "fetch_from", lambda source, *a: (_ for _ in ()).throw(OSError(f"down {source['name']}")))
    with pytest.raises(RuntimeError, match="no host gave the picture; planetary-computer: down planetary-computer; earth-search: down earth-search"):
        sat.fetch(35.55, 134.25, 60, tmp_path / "t", 1400)


@pytest.mark.parametrize("allowed", [R.ALLOWED, R.ALLOWED_HTML, W.ALLOWED_FILM])
def test_every_film_writer_may_run_both_lookups(allowed):
    got = R.tools(allowed)
    assert "Bash(.venv/bin/python tools/spots.py:*)" in got and "Bash(.venv/bin/python tools/spotfilm/country.py:*)" in got
    assert "WebSearch" in got   # a replacement spot's season comes from a source


def test_the_planner_checks_its_spots_against_the_app():
    assert "Bash(.venv/bin/python tools/spots.py:*)" in R.tools(W.ALLOWED_PLAN)
    assert "country.py" not in W.ALLOWED_PLAN and "country.py" not in F.ALLOWED   # only who draws a map
    prompt = W.plan_prompt("rosa", "2099-W02", ["2099-01-12T06:30:00+00:00"], W.ROOT / "x.yaml")
    assert "`.venv/bin/python tools/spots.py rosa find <name, town or country>`" in prompt
    assert "`.venv/bin/python tools/spots.py rosa pumping [country or region]`" in prompt and "from\nnowhere else" in prompt
    assert "Never a spot marked used, never one with no line" in prompt
    # "pumping right now" is the high season, by a source: the planner can search, and is told what decides
    assert "WebSearch" in R.tools(W.ALLOWED_PLAN)
    assert "the spot's high season this week, not today's rating" in prompt and "leave out a spot whose sources disagree" in prompt


def test_weekly_film_prompts_name_the_lookups_and_say_nobody_answers(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    sd = tmp_path / "demo" / "posts" / "s1"
    sd.mkdir(parents=True)
    (tmp_path / "demo" / "grants.yaml").write_text("display_name: Demo\napp: {captures: engines/remotion/public/captures}\n")   # an account whose videos show its app: the app's lookups are its
    (sd / "brief.md").write_text("# T\n\nHook: x\n\nbrief")
    (sd / "meta.json").write_text(json.dumps({"title": "T", "film": {"engine": "html", "dir": "clients/demo/posts/s1/film"}}))
    for prompt in (W.html_prompt("demo", "s1"), W.film_prompt("demo", "s1")):
        assert "`.venv/bin/python tools/spots.py demo find <name, town or country>`" in prompt
        assert "`.venv/bin/python tools/spotfilm/country.py <lat> <lon> <width_km> <out_prefix> [px]`" in prompt
        assert "this run has no operator" in prompt and "A reply that ends in a question leaves no video." in prompt
        assert "tools/spots.py demo pumping [country or region]" in prompt and "Never replace it with a spot marked used." in prompt
        assert "in its high season this month, by a source WebSearch finds" in prompt and "not by today's rating" in prompt
    hint = R.capture_hint("demo")   # an edit run has an operator behind it: the lookups, not the rule
    assert "tools/spots.py demo find" in hint and "no operator" not in hint

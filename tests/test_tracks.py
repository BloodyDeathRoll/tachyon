"""spine/tracks.py: Instagram Audio API parsing, 6 h cache, fail-soft, audio_configuration."""

import json

import pytest
import yaml

from spine import clients as C
from spine import tracks as T

ROW = {"audio_id": "987", "title": "Sunny Days", "display_artist": "Sound Collection", "duration_in_ms": 61500,
       "cover_artwork_thumbnail_uri": "https://cdn/x.jpg", "download_url": "https://cdn/x.mp3",
       "on_platform_audio_preview_link": "https://instagram.com/reels/audio/987"}


class FakeGraph:
    def __init__(self, rows=None, fail=None):
        self.rows, self.fail, self.calls = rows or [], fail, []

    def get(self, path, **params):
        self.calls.append((path, params))
        if self.fail:
            raise RuntimeError(self.fail)
        return {"data": self.rows, "paging": {}}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "CLIENTS", tmp_path)
    d = tmp_path / "demo"
    (d / "assets" / "music").mkdir(parents=True)
    (d / "posts" / "s1").mkdir(parents=True)
    (d / "grants.yaml").write_text(yaml.safe_dump({"ig_user_id": "1784"}))
    (d / "posts" / "s1" / "meta.json").write_text(json.dumps({"title": "x"}))
    return d


def test_parses_trending_and_search(client):
    g = FakeGraph([ROW])
    t = T.list_tracks("demo", source="instagram", graph=g)
    assert t == [{"id": "ig:987", "audio_id": "987", "title": "Sunny Days", "artist": "Sound Collection", "mood": None,
                  "source": "instagram", "path": None, "cover": "https://cdn/x.jpg", "duration": 61.5,
                  "preview": "https://cdn/x.mp3", "link": "https://instagram.com/reels/audio/987"}]
    assert g.calls == [("ig_audio", {"audio_type": "music", "user_id": "1784"})]          # trending: no query
    T.list_tracks("demo", source="instagram", query="surf rock", graph=g)
    assert g.calls[-1][1]["search_query"] == "surf rock"


def test_cache_six_hours(client):
    g = FakeGraph([ROW])
    T.ig_tracks("demo", graph=g, now=1000)
    T.ig_tracks("demo", graph=g, now=1000 + 3600)
    assert len(g.calls) == 1
    T.ig_tracks("demo", graph=g, now=1000 + T.IG_TTL + 1)
    assert len(g.calls) == 2


def test_fails_soft_with_reason(client):
    g = FakeGraph(fail="Cannot call API for app")
    assert T.list_tracks("demo", source="instagram", graph=g) == []
    assert "Cannot call API" in T.last_error("demo")
    T.ig_tracks("demo", graph=FakeGraph([ROW]), now=10 ** 10)
    assert T.last_error("demo") is None


def test_set_instagram_track_stores_audio_configuration(client, monkeypatch):
    T.ig_tracks("demo", graph=FakeGraph([ROW]))
    monkeypatch.setattr(T, "apply", lambda c, s: None)
    T.set_track("demo", "s1", "ig:987")
    m = json.loads((client / "posts" / "s1" / "meta.json").read_text())
    assert m["track"] == "ig:987"
    assert m["audio_configuration"] == {"audio_id": "987", "audio_volume": 100, "video_volume": 1}
    assert T.current_track("demo", "s1") == "ig:987"
    assert any(t["id"] == "ig:987" for t in T.list_tracks("demo"))                       # both sources, cache only


def test_apply_bakes_the_picked_instagram_song_into_the_video(client, monkeypatch):
    import subprocess
    from spine.publisher import spec_check
    sd = client / "posts" / "s1"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:size=108x192:rate=30:duration=3",
                    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest", "-c:v", "libx264", "-c:a", "aac",
                    str(sd / "video.mp4")], check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
                    str(sd / T.IG_PREVIEW)], check=True)
    (sd / "meta.json").write_text(json.dumps({"track": "ig:987", "track_info": {"preview_of": "ig:987"},
                                              "audio_configuration": {"audio_id": "987"}}))
    T.apply("demo", "s1")
    assert spec_check.max_volume(sd / "video.mp4") > -20


def test_ig_song_refetches_a_missing_copy_or_refuses(client, monkeypatch):
    T.ig_tracks("demo", graph=FakeGraph([ROW]))
    (client / "posts" / "s1" / "meta.json").write_text(json.dumps({"track": "ig:987", "track_info": {"title": "Sunny Days"}}))
    got = []

    def fetch(c, s, url):
        got.append(url)
        f = client / "posts" / s / T.IG_PREVIEW
        f.write_bytes(b"abc")
        return f
    monkeypatch.setattr(T, "fetch_ig_preview", fetch)
    assert T.ig_song("demo", "s1").read_bytes() == b"abc" and got == ["https://cdn/x.mp3"]
    (client / "posts" / "s1" / T.IG_PREVIEW).unlink()
    monkeypatch.setattr(T, "fetch_ig_preview", lambda c, s, url: None)
    with pytest.raises(RuntimeError, match="could not download"):
        T.ig_song("demo", "s1")


def test_ig_song_searches_again_when_the_cached_link_expired(client, monkeypatch):
    T.ig_tracks("demo", graph=FakeGraph([ROW]))
    (client / "posts" / "s1" / "meta.json").write_text(json.dumps({"track": "ig:987", "track_info": {"title": "Sunny Days"}}))
    got = []

    def fetch(c, s, url):   # first call: the cached link, expired
        got.append(url)
        if len(got) == 1:
            return None
        f = client / "posts" / s / T.IG_PREVIEW
        f.write_bytes(b"abc")
        return f
    monkeypatch.setattr(T, "fetch_ig_preview", fetch)
    searched = []
    monkeypatch.setattr(T, "ig_tracks", lambda c, q=None, **k: searched.append(q) or [dict(T._ig_known(c)["ig:987"], preview="https://cdn/fresh.mp3")])
    assert T.ig_song("demo", "s1").read_bytes() == b"abc"
    assert got == ["https://cdn/x.mp3", "https://cdn/fresh.mp3"] and searched == ["Sunny Days"]


def test_default_list_is_the_clients_sound_not_local_top_searches(client):
    (client / "assets" / "music" / "tracks.yaml").write_text(yaml.safe_dump(
        {"tracks": [{"id": "a", "title": "A", "mood": "surf rock"}, {"id": "b", "title": "B", "mood": "blues rock"},
                    {"id": "c", "title": "C", "mood": "surf rock"}]}))
    g = FakeGraph([ROW])
    assert [t["id"] for t in T.list_tracks("demo", source="instagram", graph=g)] == ["ig:987"]       # deduped
    assert [c[1].get("search_query") for c in g.calls] == ["surf rock", "blues rock"]                 # never trending
    (client / "assets" / "music" / "tracks.yaml").write_text(yaml.safe_dump({"ig_queries": ["lofi"], "tracks": []}))
    T.list_tracks("demo", source="instagram", graph=g)
    assert g.calls[-1][1]["search_query"] == "lofi"


def test_a_known_song_comes_from_the_newest_list(client):
    """w50-03: an older list's download link had expired; the newest one's was live."""
    song = lambda preview: {"id": "ig:555", "audio_id": "555", "title": "Northfield", "preview": preview}
    T._ig_cache_path("demo").write_text(json.dumps({
        "northfield": {"at": 2000, "tracks": [song("https://cdn/fresh.m4a")]},
        "island": {"at": 1000, "tracks": [song("https://cdn/expired.m4a")]},   # older, listed last
        "_error": "x",
    }))
    assert T._ig_known("demo")["ig:555"]["preview"] == "https://cdn/fresh.m4a"


def test_online_the_songs_come_through_the_worker_not_this_pcs_token(client, monkeypatch):
    """W51 (2026-12-11): the PC's own Instagram token was refused, every list went stale and no song
    could be downloaded. Online, the Worker asks with the client's connection."""
    from spine import remote as R
    monkeypatch.setenv("TACHYON_API", "https://w.example")
    monkeypatch.setattr(C, "token", lambda name: pytest.fail("the PC's token is not used online"))
    asked = []
    monkeypatch.setattr(R, "call", lambda method, path, **k: asked.append((method, path)) or {"audio": [ROW]})
    assert [t["id"] for t in T.ig_tracks("demo", "surf rock & roll")] == ["ig:987"]
    assert [t["preview"] for t in T.ig_tracks("demo")] == ["https://cdn/x.mp3"]
    assert asked == [("GET", "/api/ig/demo/audio?q=surf%20rock%20%26%20roll"), ("GET", "/api/ig/demo/audio")]
    # the Worker's refusal is the picker's reason, and the list fails soft
    def refused(method, path, **k):
        raise R.RemoteError(502, "instagram", "Graph 190/None: refused")
    monkeypatch.setattr(R, "call", refused)
    assert T.ig_tracks("demo", "funk") == []
    assert T.last_error("demo") == "502 instagram: Graph 190/None: refused"

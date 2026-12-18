

def test_film_outside_films_dir_is_never_registered_or_deleted(tmp_path, monkeypatch):
    from spine import revise as R, week as W
    films = tmp_path / "engines" / "remotion" / "src" / "films"
    films.mkdir(parents=True)
    (films / "index.ts").write_text("// @imports\n")
    src = films.parent / "Showreel.tsx"
    src.write_text("export const Showreel = 1;\n")
    monkeypatch.setattr(R, "ROOT", tmp_path)
    monkeypatch.setattr(W, "FILMS", films)
    monkeypatch.setattr(R, "_typecheck", lambda: (False, "boom"))
    R._register_if_new({"source": "engines/remotion/src/Showreel.tsx", "reel": "Showreel"})
    assert src.exists() and (films / "index.ts").read_text() == "// @imports\n"


# ── QA's safe zones: the edge count never fails a video by itself; a flagged cut is looked at ──

def _counts(monkeypatch, R, reel, story):
    """tools/safezone.py check answers with these worst-band ratios (bottom band)."""
    import subprocess as sp

    def run(cmd, **kw):
        assert cmd[1:3] == ["tools/safezone.py", "check"]
        x = reel if cmd[cmd.index("--variant") + 1] == "reel" else story
        v = "PASS" if x < 0.25 else "WARN" if x <= 0.6 else "FAIL"
        out = (f"video.mp4 · safe box 65,285–1015,1248 · edge density in safe box 0.019\n"
               f"  top    band 1080x285 at 0,0: 0.001  (0.07x safe box)\n"
               f"  bottom band 1080x672 at 0,1248: 0.013  ({x:.2f}x safe box)\n"
               f"VERDICT: {v} (worst band {x:.2f}x; text or UI in a band shows as > 0.6x)\n")
        return sp.CompletedProcess(cmd, 0 if v != "FAIL" else 1, out, "")

    monkeypatch.setattr(R.subprocess, "run", run)


def test_safe_zone_number_under_the_line_is_not_looked_at(tmp_path, monkeypatch):
    from spine import revise as R
    _counts(monkeypatch, R, 0.19, 0.59)
    v = R.safe_zone_verdicts(tmp_path, look=lambda *a: (_ for _ in ()).throw(AssertionError("looked")))
    assert v["reel"].startswith("VERDICT: PASS (worst band 0.19x") and v["story"].startswith("VERDICT: WARN (worst band 0.59x")
    assert R._qa_md("s", v, None, None).rstrip().endswith("VERDICT: APPROVED")


def test_safe_zone_flagged_and_only_background_in_the_band_passes(tmp_path, monkeypatch):
    from spine import revise as R
    _counts(monkeypatch, R, 0.71, 0.73)
    asked = []

    def look(slot_dir, flagged):
        asked.append(flagged)
        return {k: (True, "the rest of the phone screen and the footage") for k in flagged}

    v = R.safe_zone_verdicts(tmp_path, look=look)
    assert asked == [{"reel": "video.mp4", "story": "video-story.mp4"}]   # one look for both files
    assert v["reel"] == "VERDICT: PASS (looked at: the rest of the phone screen and the footage; edge count bottom 0.71x)"
    assert v["story"].startswith("VERDICT: PASS (looked at:") and v["story"].endswith("edge count bottom 0.73x)")
    assert R._qa_md("s", v, None, None).rstrip().endswith("VERDICT: APPROVED")


def test_safe_zone_flagged_with_text_in_the_band_fails_and_says_what(tmp_path, monkeypatch):
    from spine import revise as R
    _counts(monkeypatch, R, 0.71, 0.40)   # only the reel is flagged, so only the reel is looked at
    v = R.safe_zone_verdicts(tmp_path, look=lambda d, flagged: {k: (False, "rosa.surf sits in the bottom band, frame 8") for k in flagged})
    assert v["reel"] == "VERDICT: FAIL (looked at: rosa.surf sits in the bottom band, frame 8; edge count bottom 0.71x)"
    assert v["story"].startswith("VERDICT: WARN (worst band 0.40x")
    assert R._qa_md("s", v, None, None).rstrip().endswith("VERDICT: NEEDS_REVISION")


def test_safe_zone_flagged_and_no_look_only_warns(tmp_path, monkeypatch, capsys):
    from spine import limit as LIM, revise as R
    _counts(monkeypatch, R, 0.71, 0.73)
    for err in (RuntimeError("no Claude on this PC"), LIM.LimitReached("You've hit your 5-hour limit · resets 1pm (Asia/Jerusalem)"),
                RuntimeError("claude failed: a FAIL nobody asked for")):
        def look(d, flagged, err=err):
            raise err
        v = R.safe_zone_verdicts(tmp_path, look=look)
        assert v["reel"].startswith("VERDICT: WARN (edge count bottom 0.71x; not looked at: ")
        assert "\n" not in v["reel"]
        assert R._qa_md("s", v, None, None).rstrip().endswith("VERDICT: APPROVED")   # the number alone never fails QA
    assert "safe zones not looked at" in capsys.readouterr().err


def test_qa_fails_on_a_verdict_not_on_a_word_in_its_reason():
    from spine import revise as R
    assert R._qa_md("s", {"reel": "VERDICT: PASS (looked at: the word FAIL on a poster in the footage)"}, None, None).rstrip().endswith("VERDICT: APPROVED")
    assert R._qa_md("s", {"reel spec": "VERDICT: FAIL (not h264)"}, None, None).rstrip().endswith("VERDICT: NEEDS_REVISION")


def _claude_says(monkeypatch, R, answer, code=0):
    """`_look` with ffmpeg and Claude replaced: the sheet is written, Claude answers `answer`.
    Returns the prompts Claude got (on the command line, or on stdin as plat.call sends it on Windows)."""
    import subprocess as sp
    from pathlib import Path
    prompts = []
    monkeypatch.setattr(R.plat, "which", lambda name: "/usr/bin/claude")
    monkeypatch.setattr(R, "_duration", lambda p: 21.5)
    monkeypatch.setattr(R, "_run", lambda cmd, cwd=None: Path(cmd[4]).write_bytes(b"jpg"))

    def run(cmd, **kw):
        prompts.append(kw.get("input") or cmd[2])
        return sp.CompletedProcess(cmd, code, answer, "")

    monkeypatch.setattr(R.subprocess, "run", run)
    return prompts


def test_look_reads_one_answer_per_file_and_cleans_up(tmp_path, monkeypatch):
    from spine import revise as R
    prompts = _claude_says(monkeypatch, R, "I read both sheets.\n\nREEL: SAFE - only the phone screen continues below.\n**STORY: UNSAFE** - \"Link in bio\" is cut by the bottom band, frame 8\n")
    seen = R._look(tmp_path, {"reel": "video.mp4", "story": "video-story.mp4"})
    assert seen == {"reel": (True, "only the phone screen continues below"), "story": (False, '"Link in bio" is cut by the bottom band, frame 8')}
    assert len(prompts) == 1 and "REEL: " in prompts[0] and "STORY: " in prompts[0]   # one Claude run for both
    assert not (tmp_path / ".safezone").exists()


def test_look_with_no_answer_for_a_file_raises(tmp_path, monkeypatch):
    import pytest
    from spine import revise as R
    _claude_says(monkeypatch, R, "REEL: SAFE - background only\n")
    with pytest.raises(RuntimeError, match="no answer for the story"):
        R._look(tmp_path, {"reel": "video.mp4", "story": "video-story.mp4"})
    assert not (tmp_path / ".safezone").exists()
    monkeypatch.setattr(R.plat, "which", lambda name: None)
    with pytest.raises(RuntimeError, match="no Claude on this PC"):
        R._look(tmp_path, {"reel": "video.mp4"})


def test_look_at_the_story_alone_asks_for_and_reads_the_story_line(tmp_path, monkeypatch):
    import pytest
    from spine import revise as R
    prompts = _claude_says(monkeypatch, R, "STORY: SAFE - footage only\n")
    assert R._look(tmp_path, {"story": "video-story.mp4"}) == {"story": (True, "footage only")}
    prompt = prompts[0]
    assert "STORY: SAFE - " in prompt and "STORY: UNSAFE - " in prompt and "REEL:" not in prompt   # the form names the sheet asked about
    _claude_says(monkeypatch, R, "REEL: SAFE - footage only\n")   # the wrong label is no answer
    with pytest.raises(RuntimeError, match="no answer for the story"):
        R._look(tmp_path, {"story": "video-story.mp4"})

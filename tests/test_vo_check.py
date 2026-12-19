"""tools/vo_check.py: a take is compared with its script in the script's own language (#174)."""
import importlib.util
import runpy
import sys
import types
from pathlib import Path

import pytest

TOOL = Path(__file__).resolve().parent.parent / "tools" / "vo_check.py"
HE = "אז תפסיקו להסביר מה אתם עושים. תראו מי אתם."


@pytest.fixture()
def vo(monkeypatch):
    """The tool without its speech model (faster-whisper lives in the TTS venv, not this one)."""
    fw, vad = types.ModuleType("faster_whisper"), types.ModuleType("faster_whisper.vad")
    fw.WhisperModel = vad.VadOptions = vad.get_speech_timestamps = object
    monkeypatch.setitem(sys.modules, "faster_whisper", fw)
    monkeypatch.setitem(sys.modules, "faster_whisper.vad", vad)
    spec = importlib.util.spec_from_file_location("vo_check", TOOL)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_a_hebrew_script_has_words_and_is_heard_in_hebrew(vo):
    assert vo.words(HE) == ["אז", "תפסיקו", "להסביר", "מה", "אתם", "עושים", "תראו", "מי", "אתם"]
    assert vo.words("תִּרְאוּ מי־אתם") == ["תראו", "מי", "אתם"]          # points and the maqaf are not letters
    assert vo.words("ג׳ינס וצ'אט") == ["ג'ינס", "וצ'אט"]                 # the geresh or the apostrophe: one word either way
    assert vo.MODELS[vo.language(HE)].endswith("large-v3-turbo")
    assert vo.check("אז תפסיקו להסביר מה אתם עושים, תראו מי אתם", HE) == []


def test_a_hebrew_take_cut_short_or_said_twice_is_refused(vo):
    assert any("ends" in i for i in vo.check("אז תפסיקו להסביר מה אתם עושים", HE))
    assert any("said more than once" in i for i in vo.check(f"{HE} {HE}", HE))
    assert any("missing" in i for i in vo.check("אני לא מוכר נוסחה. אני יושב איתכם שעה, תראו מי אתם", HE))


def test_an_english_script_is_checked_as_before(vo):
    assert vo.words("I'm already packing the co-driver's car, 2 boards!") == ["i'm", "already", "packing", "the", "co", "driver's", "car", "2", "boards"]
    assert vo.MODELS[vo.language("Dude, I just check Rosa.")] == "small.en"
    assert vo.check("Dude, I just checked Rosa. Packing the car.", "Dude, I just check Rosa. Packing the car!") == []


def test_a_script_with_no_words_is_not_a_cut_take(vo, monkeypatch):
    monkeypatch.setattr(sys, "argv", [str(TOOL), "take.wav", "... !!!"])
    with pytest.raises(SystemExit) as e:
        runpy.run_path(str(TOOL), run_name="__main__")
    assert "no words" in str(e.value.code) and "VO CUT" not in str(e.value.code)   # spine.voice reads "VO CUT" as a cut take

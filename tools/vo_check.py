"""Hear a voice-over take back and refuse it if words are missing or it ends early.
Runs in the Dia venv (faster-whisper, CPU).

    ~/.cache/tachyon-tts/venv/bin/python tools/vo_check.py take.wav "script text" [name[/spelling] ...]

Prints the transcript; exit 1 when the take misses the script's last words or > 15 % of its words,
when a name the script says (the brand: "Rosa") is not heard as written (or as the spelling the
engine was given: "Rosa/Roza"), when it says the script more than once, or when sound that is not
speech comes before the first word (Dia's metallic buzz, w49-03) or after the last one (static at
the end, w50-01).
"""
import re
import subprocess
import sys

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.vad import VadOptions, get_speech_timestamps

LEAD_MAX = 0.3   # the take is trimmed to its first sound: clean takes start speaking at 0.0 s
TAIL_MAX = 0.3   # the take is trimmed to 0.15 s after its last sound: later than this is not the word's decay
TAIL_DB = -35    # relative to the take's peak


def words(s: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", s.lower().replace("-", " "))


def check(heard: str, script: str, names: tuple[str, ...] = ()) -> list[str]:
    h, s = words(heard), words(script)
    issues = []
    for n in names:   # "Rosa/Roza": Dia and Kokoro are given "Roza", heard back that way it is the name
        name, *also = [words(a)[0] for a in n.split("/")]
        h = [name if w in also else w for w in h]
    wrong = sorted({words(n)[0] for n in names} & set(s) - set(h))   # "Raza" for Rosa passed the 15 % rule (w50-01)
    if wrong:
        issues.append(f"name not heard as written: {wrong}")
    if h[-2:] != s[-2:]:
        issues.append(f"ends {' '.join(h[-3:])!r}, script ends {' '.join(s[-3:])!r}")
    missing = [w for w in s if w not in h]
    if len(missing) > 0.15 * len(s):
        issues.append(f"missing {missing}")
    if len(h) > 1.4 * len(s):   # Gemini said the whole script twice in one take (w50-01)
        issues.append(f"{len(h)} words heard, the script has {len(s)}: said more than once")
    return issues


assert check("I'm already packing the co-", "I'm already packing the car!")
assert not check("Dude, I just checked Rosa. Packing the car.", "Dude, I just check Rosa. Packing the car!")
assert check("Packing the car now. Packing the car now.", "Packing the car now.")
assert check("Okay so, the pass. Raza shows me which days it's on.", "Okay so, The Pass. Rosa shows me which days it's on.", ("Rosa", "rosa.surf"))
assert not check("Okay so, the pass. Rosa shows me which days it's on.", "Okay so, The Pass. Rosa shows me which days it's on.", ("Rosa", "rosa.surf"))
assert not check("Okay so, the pass. Roza shows me. Just check Roza.", "Okay so, The Pass. Rosa shows me. Just check Rosa.", ("Rosa/Roza", "rosa.surf/Roza dot surf"))
assert check("Okay so, the pass. Raza shows me. Just check Raza.", "Okay so, The Pass. Rosa shows me. Just check Rosa.", ("Rosa/Roza", "rosa.surf/Roza dot surf"))


def tail_noise(audio: np.ndarray, last_word_end: float, sr: int = 16000) -> float:
    """Seconds of sound (10 ms frames louder than TAIL_DB) later than TAIL_MAX after the last word."""
    late = audio[int((last_word_end + TAIL_MAX) * sr):]
    n = len(late) // 160
    if not n:
        return 0.0
    rms = np.sqrt((late[:n * 160].reshape(n, 160) ** 2).mean(1))
    return float((20 * np.log10(rms / (np.abs(audio).max() or 1.0) + 1e-12) > TAIL_DB).sum()) / 100


if __name__ == "__main__":
    wav, script = sys.argv[1], sys.argv[2]
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", wav, "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
                         check=True, capture_output=True).stdout
    audio = np.frombuffer(pcm, np.float32)
    segs = list(WhisperModel("small.en", device="cpu", compute_type="int8").transcribe(audio, word_timestamps=True)[0])
    heard = " ".join(s.text.strip() for s in segs)
    print(heard)
    issues = check(heard, script, tuple(sys.argv[3:]))
    after = tail_noise(audio, max((w.end for s in segs for w in s.words), default=0.0))
    if after:
        issues.append(f"{after:.2f} s of noise after the last word")
    speech = get_speech_timestamps(audio, VadOptions())
    lead = speech[0]["start"] / 16000 if speech else 0.0
    if lead > LEAD_MAX:
        issues.append(f"{lead:.2f} s of noise before the first word")
    if issues:
        print("VO CUT: " + "; ".join(issues), file=sys.stderr)
        sys.exit(1)

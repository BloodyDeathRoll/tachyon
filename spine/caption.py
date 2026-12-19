"""The post text (caption.txt): one structure for every post, planned, generated or uploaded.

    python -m spine.caption write <client> <slot>    # an uploaded video: write its caption from the video
    python -m spine.caption cta <client> <slot>      # the video's own closing card changed: its call to action follows
    python -m spine.caption credit <client> <slot>   # set the footage credit line from the slot's film

Structure (the operator's edited w44 captions, 2026-10-28):

    Hook: one short line, a question or a plain statement. The CTA may sit on it.

    One to three short paragraphs: what the video shows, in plain surfer words.

    A closing line of facts from product.md (spots, 16 days out, four updates a day, free).
    CTA, if not on the hook line: the client's own (its closing card, spine/brand.py), e.g. "<its site>, link in bio."

    Footage: Pixabay        <- only when the film uses stock footage; set by credit_slot, not written by hand
    .
    .
    .
    #three #hashtags #here

Never: data-source credits (NOAA, ECMWF, CC-BY ...), model or tech names, URLs other than
the client's own site, "comment for the link".

The footage credit (operator, 2026-12-11): credits go in the post text, never on the video. A film
that uses stock footage gets one line, "Footage: Pixabay", right above the dots; revise.render
calls credit_slot after every render, so the line follows the film.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from . import brand as B
from . import clients as C
from . import limit as LIM
from . import plat

ROOT = Path(__file__).resolve().parent.parent
MAX = 2200
SPACER = ".\n.\n."

def rules(client: str | None = None, meta: dict | None = None) -> str:
    """The caption structure, with the client's own CTA (its closing card, or the video's own words
    over it: `meta`): never another account's."""
    cta, urls = B.caption_cta(client, meta)
    app = B.app(client) if client else None   # the surf app's own words and numbers stay its own
    words = "plain surfer words" if app else "plain words"
    facts = 'e.g. "3,056 spots, 16 days out, four updates a day. Free."' if app else "only numbers product.md gives"
    return f"""The caption follows this structure exactly (it matches every post already live):

<hook: one short line, a question or a plain statement; the CTA may sit at its end>

<one to three short paragraphs: what the video shows, in {words}>

<a closing line of facts from product.md, {facts}>
<the CTA here if it is not on the hook line>
.
.
.
#three #hashtags #only

{cta} Never write data-source credits or licences
(NOAA, ECMWF, GFS, DWD, Open-Meteo, OISST, EOT20, CC-BY), model names, API or other technical
terms, {urls}, or "comment for the link". Short, casual, no em dashes.
Do not write a footage credit ("Footage: Pixabay"): that line is added by itself when the film is rendered."""


# lines that are credits or tech talk, never in a caption (operator deleted them, 2026-10-28)
TECH = re.compile(r"\b(NOAA|ECMWF|GFS|GFS-Wave|DWD|GWAM|Open-Meteo|OISST|EOT20|CC-BY|Copernicus|"
                  r"licen[cs]e|API|JSON|Remotion|Pixabay)\b", re.I)
CREDIT_LINE = re.compile(r"^Footage: [A-Z][A-Za-z]+(, [A-Z][A-Za-z]+)*$")   # the one credit a caption carries (credit_slot)
STOCK = ("Pixabay", "Pexels")   # the libraries films take footage from (brand.md; tools/footage.py)
HASHTAG_LINE = re.compile(r"^(#[\w]+)( #[\w]+){2}$")
COMMENT_FOR = re.compile(r"comment\s+\S+\s+(for|to get)", re.I)


def usual_tags(client: str) -> list[str]:
    """The client's three most used hashtags across its captions (for a caption that has none)."""
    from collections import Counter
    n = Counter()
    for f in (C.client_dir(client) / "posts").glob("*/caption.txt"):
        last = (f.read_text().strip().split("\n") or [""])[-1]
        if HASHTAG_LINE.match(last):
            n.update(last.split())
    return [t for t, _ in n.most_common(3)] if len(n) >= 3 else []


def normalize(text: str, fallback_tags: list[str] | None = None) -> str:
    """Repairs what can be repaired without writing anything new: drops credit / tech lines,
    trims spaces, keeps one blank line between paragraphs, puts the dots spacer right
    above the hashtag line (the client's usual three when the caption has none). The footage
    credit line stays, as the last line above the dots."""
    lines = [l.rstrip() for l in text.replace("\r\n", "\n").strip().split("\n")]
    credit = next((l for l in lines if CREDIT_LINE.match(l)), None)
    lines = [l for l in lines if not CREDIT_LINE.match(l) and not TECH.search(l)]
    tags = []
    while lines and (lines[-1].startswith("#") or lines[-1] in ("", ".")):
        l = lines.pop()
        if l.startswith("#"):
            tags = l.split() + tags
    body = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    if credit:
        body += "\n\n" + credit
    out = body + "\n" + SPACER
    tags = tags or list(fallback_tags or [])
    if tags:
        out += "\n" + " ".join(tags)
    return out + "\n"


def lint(text: str, client: str | None = None, meta: dict | None = None) -> list[str]:
    """Problems that keep a caption off the structure; empty means it fits. `client`: its own
    site and CTA lines count as the call to action (its closing card), beside "link in bio"."""
    t = text.strip()
    issues = []
    if len(t) > MAX:
        issues.append(f"{len(t)} characters, Instagram allows {MAX}")
    lines = t.split("\n")
    if len(lines) < 5 or "\n".join(lines[-4:-1]) != SPACER:
        issues.append("no '.' '.' '.' spacer right above the hashtags")
    if not lines or not HASHTAG_LINE.match(lines[-1]):
        issues.append("the last line must be exactly three hashtags")
    ctas = B.cta_words(client, meta)
    if not any(w in t.lower() for w in ctas):
        issues.append(f"no CTA ({' or '.join(ctas[:2][::-1])})")
    bad = sorted({m.group(0) for l in lines if not CREDIT_LINE.match(l) for m in TECH.finditer(l)})
    if bad:
        issues.append(f"credits or tech words: {', '.join(bad)}")
    if COMMENT_FOR.search(t):
        issues.append("asks people to comment for the link")
    if "—" in t:
        issues.append("em dash")
    return issues


def footage_sources(client: str, slot: str) -> list[str]:
    """The stock libraries the slot's film takes footage from, read from what the film maker leaves:
    the film's source (its header names the footage), SOURCES.md, and pixabay.json in the film's folder:
    tools/footage.py's ledger of the clips it fetched, {file: Pixabay id}, which names no library (W51-04
    played a Pixabay clip and got no credit). A ledger clip the film's source plays is Pixabay footage."""
    sd = C.client_dir(client) / "posts" / slot
    try:
        film = json.loads((sd / "meta.json").read_text()).get("film") or {}
    except (OSError, ValueError):
        film = {}
    files = [ROOT / film["source"]] if film.get("source") else []
    fdir = ROOT / film["dir"] if film.get("dir") else sd / "film"
    files += [fdir / "SOURCES.md"]
    text = "\n".join(f.read_text(errors="ignore") for f in files if f.is_file())
    try:
        ledger = json.loads((fdir / "pixabay.json").read_text())
    except (OSError, ValueError):
        ledger = {}
    if isinstance(ledger, dict) and any(str(clip) in text for clip in ledger):
        text += "\nPixabay"
    return [name for name in STOCK if re.search(rf"\b{name}\b", text, re.I)]


def with_credit(text: str, sources: list[str]) -> str:
    """The caption with its footage credit line set to `sources` (none: no line)."""
    lines = []
    for l in text.replace("\r\n", "\n").split("\n"):
        if CREDIT_LINE.match(l.rstrip()):
            while lines and not lines[-1].strip():   # the blank line that set it apart goes with it
                lines.pop()
        else:
            lines.append(l)
    if not sources:
        return "\n".join(lines)
    credit = "Footage: " + ", ".join(sources)
    for i in range(len(lines) - 2):   # right above the dots; a caption without them: at its end
        if [l.strip() for l in lines[i:i + 3]] == [".", ".", "."]:
            head = "\n".join(lines[:i]).rstrip()
            return (head + "\n\n" if head else "") + credit + "\n" + "\n".join(lines[i:])
    return "\n".join(lines).rstrip() + "\n\n" + credit + "\n"


def credit_slot(client: str, slot: str) -> bool:
    """Credits go in the post text, never on the video (operator, 2026-12-11): the slot's caption
    gets the footage credit of its film, or loses one the film no longer needs. True when the
    caption changed. A slot with no caption yet is left alone: its writer has not run."""
    cap = C.client_dir(client) / "posts" / slot / "caption.txt"
    if not cap.is_file() or not cap.read_text().strip():
        return False
    old = cap.read_text()
    new = with_credit(old, footage_sources(client, slot))
    if new == old:
        return False
    cap.write_text(new)
    return True


def _claude(prompt: str, timeout: int = 10 * 60) -> str:
    cmd, kw = plat.call(["claude", "-p", prompt, "--allowedTools", "Read", "--permission-mode", "acceptEdits", "--model", plat.CLAUDE_MODEL])
    r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=timeout, **kw)
    LIM.check(r.returncode, r.stdout, r.stderr)
    if r.returncode != 0:
        raise RuntimeError(f"claude failed: {LIM.reason(r.returncode, r.stdout, r.stderr)[-400:]}")
    return r.stdout


def _between(out: str) -> str:
    m = re.search(r"<caption>\s*(.*?)\s*</caption>", out, re.S)
    if not m:
        raise RuntimeError("no <caption> in the answer")
    return m.group(1)


def ensure(client: str, text: str, context: str = "", ask=None, meta: dict | None = None) -> str:
    """Normalise; if it still does not fit and `ask` is given, have Claude fix it (once)."""
    tags = usual_tags(client)
    t = normalize(text, tags)
    issues = lint(t, client, meta)
    if not issues or ask is None:
        return t
    c = f"clients/{client}"
    fixed = ask(f"""Rewrite this Instagram caption so it fits the structure. Keep its meaning and wording
where you can. Read {c}/brand.md and {c}/product.md first (numbers only from product.md).
{rules(client, meta)}

Problems now: {'; '.join(issues)}
{context}
Caption:
<caption>
{text.strip()}
</caption>

Answer with the fixed caption between <caption> and </caption> and nothing else.""")
    return normalize(_between(fixed), tags)


# ── uploads: read the video, write the caption ───────────────────────────────
WHISPER_PY = plat.venv_python(Path.home() / ".cache" / "tachyon-tts" / "venv")   # has faster_whisper


def frames(video: Path, out: Path, n: int = 6) -> list[Path]:
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0",
                                str(video)], capture_output=True, text=True, check=True).stdout.strip() or 0)
    paths = []
    for i in range(n):
        p = out / f"frame-{i + 1}.jpg"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{dur * (i + 0.5) / n:.2f}", "-i", str(video),
                        "-frames:v", "1", "-vf", "scale=540:-2", "-q:v", "4", str(p)], check=True)
        paths.append(p)
    return paths


def transcript(video: Path) -> str:
    """What is said in the video ('' when nothing is, or speech-to-text is not installed)."""
    if not WHISPER_PY.exists():
        return ""
    # audio decoded by ffmpeg (that venv's PyAV cannot open files), 16 kHz mono float
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", str(video), "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
                         capture_output=True, timeout=5 * 60).stdout
    if not pcm:
        return ""
    code = ("import sys,numpy as np;from faster_whisper import WhisperModel;"
            "a=np.frombuffer(sys.stdin.buffer.read(),dtype=np.float32);"
            "m=WhisperModel('small',device='cpu',compute_type='int8');"
            "s,_=m.transcribe(a,vad_filter=True);print(' '.join(x.text.strip() for x in s))")
    r = subprocess.run([str(WHISPER_PY), "-c", code], input=pcm, capture_output=True, timeout=10 * 60)
    r.stdout = r.stdout.decode(errors="replace")
    said = r.stdout.strip() if r.returncode == 0 else ""
    return said if len(said.split()) >= 4 else ""   # music alone comes back as a stray "you"


def write_for_upload(client: str, slot: str, ask=_claude) -> str:
    d = C.client_dir(client)
    sd = d / "posts" / slot
    video = sd / "video.mp4"
    c = f"clients/{client}"
    with tempfile.TemporaryDirectory() as tmp:
        shots = frames(video, Path(tmp))
        said = transcript(video)
        out = ask(f"""You write the Instagram caption for a Reel the operator uploaded for "{client}".
Read {c}/brand.md, {c}/product.md and {c}/strategy.md, and a few {c}/posts/*/caption.txt to hear the voice.
Look at these frames from the video, in order: {', '.join(str(p) for p in shots)}.
{('What is said in the video: ' + said) if said else 'Nothing is said in the video.'}
Write about what the video actually shows; numbers only from product.md.
{rules(client)}

Answer with the caption between <caption> and </caption> and nothing else.""")
    if (sd / "caption.txt").exists() and (sd / "caption.txt").read_text().strip():
        return (sd / "caption.txt").read_text()   # the operator wrote one meanwhile: theirs stands
    text = ensure(client, _between(out), ask=ask)
    (sd / "caption.txt").write_text(text)
    return text


def follow_card(client: str, slot: str, ask=_claude) -> str:
    """A video's caption ends on the card the video ends on (operator, 2026-12-19): its own words
    over the account's, or the account's again once the video's own are gone. Only the call to
    action changes; the rest of the caption stays word for word."""
    sd = C.client_dir(client) / "posts" / slot
    meta = json.loads((sd / "meta.json").read_text()) if (sd / "meta.json").exists() else {}
    cap = sd / "caption.txt"
    text = cap.read_text() if cap.exists() else ""
    if not text.strip():
        return ""   # no caption yet: the one written later follows the card by its rules
    cta, urls = B.caption_cta(client, meta)
    out = ask(f"""This Instagram caption's call to action must match the end card of its video now.
{cta} The caption carries no {urls}.

Change only the call to action (and any line that names the old one's link or site). Keep every
other line exactly as it is, the hashtags too. Short, casual, no em dashes, never "comment for the link".

Caption:
<caption>
{text.strip()}
</caption>

Answer with the caption between <caption> and </caption> and nothing else.""")
    new = ensure(client, _between(out), ask=ask, meta=meta)
    left = lint(new, client, meta)
    if left:   # never a caption that does not end on the video's card: the job fails, the caption stays as it was
        raise RuntimeError(f"the caption still does not fit the video's card: {'; '.join(left)}")
    cap.write_text(new)
    return new


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[0] == "credit":   # set the footage credit line from the slot's film
        print("changed" if credit_slot(argv[1], argv[2]) else "as it was")
        return 0
    if len(argv) == 3 and argv[0] == "cta":   # the video's own card changed: its caption's call to action follows
        print(follow_card(argv[1], argv[2]))
        return 0
    if len(argv) == 3 and argv[0] == "write":
        try:
            print(write_for_upload(argv[1], argv[2]))
            return 0
        except Exception as e:  # noqa: BLE001 — the video stays; the operator can write the text
            print(f"caption failed: {e}", file=sys.stderr)
            return 1
        finally:
            (C.client_dir(argv[1]) / "posts" / argv[2] / "caption.writing").unlink(missing_ok=True)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

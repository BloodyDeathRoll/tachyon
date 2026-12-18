"""Plan validation: what a planned video still needs before it is made. It runs on the plan, before
any film is written or rendered, and each thing found is a blocker (deploy/worker/src/blockers.ts)
on the account, one task per cause:

    missing_closing_card          the account has no closing card, or one with no name or call to action
    missing_link_or_destination   the card's call to action leads nowhere defined
    missing_brand_asset           the card names a logo file that is not the account's, or not there
    missing_spoken_lines          the plan has a person speak to camera and nobody wrote their words
    system_fix                    ours to fix, nothing asked of the member: an AI-made person on screen
                                  and the Instagram AI label off (the label is the operator's call)

A video with one of the first four is not made: it stays planned, and `produce` (spine/week.py)
refuses it whichever way it is asked. There is no deadline and no fallback: the video waits until
the account supplies what is missing, and it never takes another account's.
"""

from __future__ import annotations

import json
import re
import sys

from . import brand as B
from . import clients as C
from .db import DB

HOLDS = ("missing_closing_card", "missing_link_or_destination", "missing_brand_asset", "missing_spoken_lines")   # the video waits for these
WORDS_PER_SEC = (2.0, 2.8)   # spoken words that fit a second: 20 to 28 in a 10 s segment

SPEAKS = re.compile(r"\b(?:speak(?:s|ing)?|say(?:s|ing)?|read(?:s|ing)?)\s+the\s+lines\b", re.I)
BEAT = re.compile(r"(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*s\s*:")
QUOTED = re.compile(r"[\"“]([^\"”]{1,60})[\"”]")
AI_PERSON = re.compile(r"\b(?:heygen|avatar|twin)\b", re.I)


class Blocked(RuntimeError):
    """The video waits for its account: `needs` are the blocker types it waits for."""

    def __init__(self, client: str, slot: str, needs: list[dict]):
        self.client, self.slot, self.needs = client, slot, needs
        super().__init__(f"{slot} is not made yet: it waits for {', '.join(n['title'] for n in needs)}")


def _num(v) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None


def spoken_of(it: dict) -> dict | None:
    """The person who speaks to camera in a plan item, or None: its `spoken` key, else what its
    brief says in words ("2-12 s: ... speaking the lines below ... "word" and "word" in gold").
    {by, start_sec, end_sec, must_say, ai_person}; the words they say are the item's `voiceover`."""
    sp = it.get("spoken")
    brief = str(it.get("brief") or "")
    if isinstance(sp, dict):
        start, end = _num(sp.get("start_sec")), _num(sp.get("end_sec"))
        ok = start is not None and end is not None and end > start
        must = [str(w).strip() for w in sp.get("must_say") or [] if str(w).strip()] if isinstance(sp.get("must_say"), list) else []
        return {"by": "member", "start_sec": start if ok else None, "end_sec": end if ok else None, "must_say": must,
                "ai_person": bool(sp.get("ai_person")) or bool(AI_PERSON.search(brief))}
    m = SPEAKS.search(brief)
    if not m:
        return None
    beats = list(BEAT.finditer(brief))
    at = next((i for i in range(len(beats) - 1, -1, -1) if beats[i].start() <= m.start()), None)
    if at is None:
        beat, start, end = brief, None, None
    else:
        beat = brief[beats[at].end():beats[at + 1].start() if at + 1 < len(beats) else len(brief)]
        start, end = float(beats[at][1]), float(beats[at][2])
        if end <= start:
            start = end = None
    said = beat[SPEAKS.search(beat).end():] if SPEAKS.search(beat) else ""
    return {"by": "member", "start_sec": start, "end_sec": end, "must_say": [w.strip() for w in QUOTED.findall(said) if w.strip()],
            "ai_person": bool(AI_PERSON.search(beat))}


def words(sp: dict) -> list[int] | None:
    """How many words fit the segment, [fewest, most]; None when the plan gave no timing."""
    if sp.get("start_sec") is None or sp.get("end_sec") is None:
        return None
    secs = sp["end_sec"] - sp["start_sec"]
    return [round(secs * WORDS_PER_SEC[0]), round(secs * WORDS_PER_SEC[1])]


def needs(client: str, slot: str, meta: dict, week: str | None = None) -> list[dict]:
    """What the video lacks, each as a blocker to raise: {type, scope, scope_key, title,
    explanation, rules, video}. Empty: it may be made."""
    out = []
    card = B.closing_card(client)
    lacks = B.missing(card)
    if [k for k in lacks if k != "destination"]:
        out.append({"type": "missing_closing_card", "scope": "account", "title": "Define your closing card",
                    "explanation": "Your videos end on a closing card: your name, your call to action and where it leads. "
                                   "This account has not defined one yet, so its videos wait for it.",
                    "rules": {"missing": lacks}})
    elif lacks:
        out.append({"type": "missing_link_or_destination", "scope": "account", "title": "Say where your call to action leads",
                    "explanation": "Your closing card has a call to action, and where it leads is not defined: "
                                   "the link in your bio, a website, a WhatsApp number or something else.",
                    "rules": {"kinds": list(B.KINDS)}})
    elif isinstance(card.get("logo"), str) and card["logo"].strip() and B.logo(client, card) is None:
        out.append({"type": "missing_brand_asset", "scope": "account", "title": "Upload your logo",
                    "explanation": "Your closing card names a logo and the file is not in your account.",
                    "rules": {"asset": "logo"}})
    sp = meta.get("spoken")
    batch = week or meta.get("plan")
    scope, key = ("video", slot) if not batch or batch == "manual" else ("batch", batch)   # a video made on its own is its own task
    if isinstance(sp, dict):
        if not str(meta.get("voiceover_script") or "").strip():
            seg = {"start_sec": sp["start_sec"], "end_sec": sp["end_sec"]} if sp.get("start_sec") is not None and sp.get("end_sec") is not None else None
            need = {"title": meta.get("title"), "hook": meta.get("hook_formula"), "must_say": sp.get("must_say") or []}
            if words(sp):
                need["words"] = words(sp)
            out.append({"type": "missing_spoken_lines", "scope": scope, "scope_key": key,
                        "title": "Write the lines you say",
                        "explanation": "You speak to camera in these videos and your lines are not written yet. "
                                       "Each video shows how many words fit and the words it must include.",
                        "rules": {"words_per_sec": list(WORDS_PER_SEC)}, "video": {"slot_id": slot, "segment": seg, "need": need}})
        if sp.get("ai_person") and not meta.get("is_ai_generated"):
            out.append({"type": "system_fix", "scope": scope, "scope_key": f"{key}:ai-label",
                        "title": "Instagram AI label", "assignee": "operator",
                        "explanation": "An AI-made person appears in these videos and their Instagram AI label is off. We are fixing this; nothing is needed from you.",
                        "rules": {"fix": "is_ai_generated"}, "video": {"slot_id": slot, "segment": None, "need": {"title": meta.get("title")}}})
    return out


def held(found: list[dict]) -> list[dict]:
    """The needs a video waits for (a fix of ours does not stop it being made)."""
    return [n for n in found if n["type"] in HOLDS]


def require(client: str, slot: str, meta: dict) -> None:
    """Blocked, unless the video has everything it needs to be made."""
    waits = held(needs(client, slot, meta))
    if waits:
        raise Blocked(client, slot, waits)


def check(client: str, week: str, slots: list[str]) -> dict[str, list[str]]:
    """Validate the planned videos before any is made and raise a blocker per cause, each with the
    videos it blocks. Returns {slot: [what it waits for]} for the videos that are held. With no
    Worker (the local dashboard) nothing is raised online; the videos are held all the same."""
    d = C.client_dir(client)
    tasks: dict[tuple[str, str], dict] = {}
    blocked: dict[str, list[str]] = {}
    for slot in slots:
        p = d / "posts" / slot / "meta.json"
        if not p.exists():
            continue
        found = needs(client, slot, json.loads(p.read_text()), week)
        for n in found:
            n = dict(n)
            video = n.pop("video", None) or {"slot_id": slot, "segment": None, "need": {}}
            t = tasks.setdefault((n["type"], n.get("scope_key") or "account"), {**n, "videos": []})
            t["videos"].append(video)
        if held(found):
            blocked[slot] = [n["type"] for n in held(found)]
    if tasks:
        db = DB.for_client(d)
        try:
            for t in tasks.values():
                if hasattr(db, "raise_blocker"):
                    db.raise_blocker(t)
                print(f"{client}: {t['title']} ({t['type']}): {', '.join(v['slot_id'] for v in t['videos'])}", file=sys.stderr)
        finally:
            db.close()
    return blocked

"""A client's closing card: the name, the call to action and where it leads, as its videos end on
them. It is the account's own (grants `closing_card`, the `clients` row online) and there is no
default: an account without one has no end card, no link and no CTA to show, and its videos are
not made until it defines one. Nothing here, and nothing in the prompts built from it, names a
brand, a link or a logo that is not the client's.

    closing_card:
      brand: <the name exactly as it should appear>
      cta: <the call to action, exact wording>
      destination: {kind: link_in_bio | website_url | whatsapp | other, value: <the URL or number>}
      handle: <Instagram handle to show, optional>
      logo: <the logo file, a path in the repo or under clients/<client>/, optional>
      name_with_logo: <false: the logo is the name, the card shows no name beside it; default true>
      caption_ctas: [<the CTA endings its captions vary between>, optional]
      logo_key, logo_sha: <set online when the logo is uploaded: the PC copies it to the path in `logo`>

A video may override the card's words (its meta.json `closing_card`: brand, cta, destination,
handle); the logo, colours and font stay the account's.
"""

from __future__ import annotations

import re
import shutil
from pathlib import Path
from urllib.parse import urlsplit

from . import clients as C

ROOT = Path(__file__).resolve().parent.parent
KINDS = ("link_in_bio", "website_url", "whatsapp", "other")
PUBLIC = ROOT / "engines" / "remotion" / "public"
UTM = "utm_source=instagram&utm_medium=social&utm_campaign="


class MissingCard(RuntimeError):
    """The account has no closing card, or one that lacks `missing`: its videos wait for it."""

    def __init__(self, client: str, missing: list[str]):
        self.client, self.missing = client, missing
        what = "no closing card is defined" if missing == ["closing_card"] else f"the closing card has no {', '.join(missing)}"
        super().__init__(f"{what} for {client}: its videos are not made until the account defines it")


OVERRIDE = ("brand", "cta", "destination", "handle")


def closing_card(client: str, meta: dict | None = None) -> dict | None:
    """The account's card; with a video's `meta`, that video's own words over it."""
    card = C.load_grants(client).get("closing_card")
    if not isinstance(card, dict):
        return None
    own = (meta or {}).get("closing_card")
    return {**card, **{k: own[k] for k in OVERRIDE if k in own}} if isinstance(own, dict) else card


def _text(v) -> str:
    return v.strip() if isinstance(v, str) else ""


def missing(card: dict | None) -> list[str]:
    """What a card lacks before a video may end on it; empty: it is whole."""
    if not isinstance(card, dict):
        return ["closing_card"]
    out = [k for k in ("brand", "cta") if not _text(card.get(k))]
    d = card.get("destination")
    kind, value = (d.get("kind"), _text(d.get("value"))) if isinstance(d, dict) else (None, "")
    ok = (kind == "link_in_bio"
          or (kind == "website_url" and bool(re.fullmatch(r"https?://[^\s/]+\.[^\s/]+(/\S*)?", value)))
          or (kind == "whatsapp" and bool(re.fullmatch(r"\d{8,15}", re.sub(r"[\s+()-]", "", value))))
          or (kind == "other" and bool(value)))
    return out if ok else out + ["destination"]


def require(client: str) -> dict:
    """The client's card, whole. MissingCard otherwise: the caller makes nothing."""
    card = closing_card(client)
    lacks = missing(card)
    if lacks:
        raise MissingCard(client, lacks)
    return card


def url(card: dict) -> str | None:
    """Where the card's call to action leads, when that is a link."""
    d = card.get("destination") or {}
    value = _text(d.get("value"))
    if d.get("kind") == "website_url":
        return value
    if d.get("kind") == "whatsapp":
        return "https://wa.me/" + re.sub(r"\D", "", value)
    return value if d.get("kind") == "other" and re.match(r"https?://", value) else None


def domain(card: dict) -> str | None:
    """The site's name as people type it (rosa.surf), for a card that leads to a website."""
    d = card.get("destination") or {}
    host = urlsplit(_text(d.get("value"))).hostname if d.get("kind") == "website_url" else None
    return host.removeprefix("www.") if host else None


def shown(card: dict) -> str:
    """What a video points its viewers at on screen: the site's name, else the call to action."""
    return domain(card) or f'"{card["cta"].strip()}"'


def bio_link(card: dict, slot: str) -> str | None:
    """The address the bio link carries while the slot's video is the newest, when the card leads to one."""
    to = url(card)
    return f"{to}{'&' if '?' in to else '?'}{UTM}{slot}" if to else None


def meta(client: str, slot: str, video: dict | None = None) -> dict:
    """meta.json's CTA and links for a video of the client, from its card (`video`: its meta, for
    its own override). No card: none of them, never another account's."""
    card = closing_card(client, video)
    if missing(card):
        return {"cta": None, "landing": None, "bio_link_while_live": None}
    return {"cta": f"link in bio ({shown(card)} on the end card)", "landing": url(card), "bio_link_while_live": bio_link(card, slot)}


def logo(client: str, card: dict) -> Path | None:
    """The card's logo file, when it has one that is in the repo or the client's own folder."""
    rel = _text(card.get("logo"))
    if not rel:
        return None
    mine = f"clients/{client}/"
    p = (C.CLIENTS / client / rel[len(mine):] if rel.startswith(mine) else ROOT / rel).resolve()   # an uploaded logo: the account's own folder
    own = C.CLIENTS / client
    if not p.is_file() or not (p.is_relative_to(PUBLIC) or p.is_relative_to(own.resolve())):
        return None   # a path into another client's folder is no logo of this one
    return p


def remotion_logo(client: str, card: dict) -> str | None:
    """The logo as Remotion reads it, `staticFile("<this>")`: a file outside its public folder is copied in first."""
    p = logo(client, card)
    if not p:
        return None
    if p.is_relative_to(PUBLIC):
        return p.relative_to(PUBLIC).as_posix()
    to = PUBLIC / "brand" / f"{client}-logo{p.suffix.lower()}"
    to.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(p, to)
    return to.relative_to(PUBLIC).as_posix()


def app(client: str) -> dict | None:
    """The account's own app, when its videos show one (grants `app`): its screen captures (dark
    and light), the reference films built on them, and its voice-over style. None: the account has
    no app, and no prompt offers it anyone's screens, films or voice.

        app:
          captures: <dir of its dark-theme screen captures, in the repo>
          captures_light: <the light-theme ones, same file names>
          reference_films: [<.tsx files whose parts its films reuse>]
          voiceover: <how its voice-overs sound, for the plan>
          name: <the app's name, as the prompts say it>
    """
    a = C.load_grants(client).get("app")
    return a if isinstance(a, dict) and isinstance(a.get("captures"), str) and a["captures"].strip() else None


NO_CARD = "no end card (this account has not defined one: no name, link, logo or call to action at the end)"


def end_card(client: str, card: dict | None) -> str:
    """The end card in a film prompt's words: what it shows, all of it the account's own. No
    card: no end card, said so. (spine/week.py's produce makes no video for such an account; a
    prompt built anyway still names nothing of anyone's.)"""
    if missing(card):
        return NO_CARD
    has_logo = logo(client, card) is not None
    parts = ["the logo"] if has_logo else []
    if not has_logo or card.get("name_with_logo", True):
        parts.append(f'the name "{card["brand"].strip()}"')
    parts.append(f'"{card["cta"].strip()}"')
    if _text(card.get("handle")):
        parts.append(f'the handle "@{card["handle"].strip().lstrip("@")}"')
    return "an end card with " + (", ".join(parts[:-1]) + " and " + parts[-1] if len(parts) > 1 else parts[0])


OWN = "The end card is this account's own: no other brand's name, link or logo anywhere in the video."


def _caption_card(client: str | None, meta: dict | None) -> dict | None:
    """The card a caption follows: the video's own words over the account's (`meta`). A video whose
    own card changes the CTA or where it leads drops the account's caption endings: they name the
    account's line and site, not the video's (operator, 2026-12-19)."""
    card = closing_card(client, meta) if client else None
    base = closing_card(client) if client else None
    if card and base and (card.get("cta") != base.get("cta") or card.get("destination") != base.get("destination")):
        card = {k: v for k, v in card.items() if k != "caption_ctas"}   # a video's card that says the same keeps them
    return card


def caption_cta(client: str | None, meta: dict | None = None) -> tuple[str, str]:
    """For the caption rules, from the card the video ends on (`meta`: its own words over the
    account's): the sentence on the CTA, and which URLs a caption never carries."""
    card = _caption_card(client, meta)
    if missing(card):
        return 'The CTA is "Link in bio.".', "any URL"
    site = domain(card)
    ends = [e for e in card.get("caption_ctas") or [] if _text(e)]
    if site:
        ends = ends or [f"{site}, link in bio.", "Link in bio."]
        return f"The CTA lands on {site}; vary the ending: " + ", ".join(f'"{e}"' for e in ends) + ".", f"URLs other than {site}"
    ends = ends or [card["cta"].strip(), "Link in bio."]
    return "The CTA is the account's own line; vary the ending: " + ", ".join(f'"{e}"' for e in ends) + ".", "any URL"


def cta_words(client: str | None, meta: dict | None = None) -> list[str]:
    """What counts as a call to action in a caption of the client: "link in bio", its site, its own
    lines; with a video's `meta`, those of the card that video ends on."""
    card = _caption_card(client, meta)
    if missing(card):
        return ["link in bio"]
    own = [card["cta"], *(card.get("caption_ctas") or [])]
    return ["link in bio", *filter(None, [domain(card)]), *(_text(e).rstrip(".→ ").lower() for e in own if _text(e).rstrip(".→ "))]


# ── a card made for an account that has none ──────────────────────────────────
DRAFT_FILES = ("brand.md", "product.md", "strategy.md", "funnel.md", "audience.md")


def _ask_claude(prompt: str, cwd: Path | None = None) -> str:
    """Claude with no tools at all: what it may know is in the prompt, nothing on disk."""
    import subprocess
    from . import limit as LIM
    from . import plat
    cmd, kw = plat.call(["claude", "-p", prompt, "--tools", "", "--model", plat.CLAUDE_MODEL])
    r = subprocess.run(cmd, cwd=cwd or Path(__file__).resolve().parent.parent, capture_output=True, text=True, timeout=10 * 60, **kw)
    LIM.check(r.returncode, r.stdout, r.stderr)
    if r.returncode != 0:
        raise RuntimeError(f"claude failed: {LIM.reason(r.returncode, r.stdout, r.stderr)[-300:]}")
    return r.stdout


GENERIC = {"brand", "brand voice", "about", "overview", "product", "strategy", "audience", "the brand", "business"}


def unwritten(card: dict | None) -> bool:
    """No card written at all: no name and no line. One begun (a name, no link) is the member's to
    finish, never replaced by one made for them (the Worker checks it in its write too)."""
    return not card or (not _text(card.get("brand")) and not _text(card.get("cta")))


def _names_of(client: str) -> set[str]:
    """What names another account: its card's brand and site, and its brand.md's title (not a
    generic one like "Brand"). Read from this PC's own files and grants: an account not pulled here
    is not known to it, which is the best this side can do; the Worker keeps a member's own card."""
    out = set()
    card = closing_card(client)
    if card:
        out |= {_text(card.get("brand")).lower(), (domain(card) or "").lower()}
    p = C.client_dir(client) / "brand.md"
    if p.exists():
        m = re.search(r"^#\s+(.+)$", p.read_text(errors="replace"), re.M)
        if m:
            out.add(m.group(1).strip().lower())
    return {n for n in out if len(n) >= 3 and n not in GENERIC}


def draft_card(client: str, ask=None) -> dict | None:
    """A closing card for an account with none, made from that account's own files only (operator,
    2026-12-19: a card belongs to one business; when none is defined, Tachyon prepares one). The
    files' text goes in the prompt and Claude runs with no tools, in the account's own folder: it
    reads nothing else. None when the account has a whole card, has no files to make it from, or
    the answer is not whole or names another account. Never written here: the caller saves it."""
    if not unwritten(closing_card(client)):
        return None
    d = C.client_dir(client)
    texts = [(n, (d / n).read_text(errors="replace")[:20000]) for n in DRAFT_FILES if (d / n).exists()]
    if not texts:
        return None
    given = "\n\n".join(f"=== clients/{client}/{n} ===\n{t}" for n, t in texts)
    prompt = f"""Write the closing card of the business "{client}": the last frame of each of its Instagram
videos. Here are its own files, and only they may be used: nothing of any
other business, app or account, and invent no link.

{given}

Answer with one JSON object and nothing else:
{{"brand": "<the business's name exactly as it presents itself>",
  "cta": "<one short call to action, its own words, e.g. Book a strategy call>",
  "destination": {{"kind": "link_in_bio"}} or {{"kind": "website_url", "value": "<its own https:// address, only if the files give it>"}}}}
Never "comment for the link". When unsure where it leads, use link_in_bio."""
    out = ask(prompt) if ask else _ask_claude(prompt, cwd=d)
    m = re.search(r"\{.*\}", out, re.S)
    if not m:
        return None
    import json
    try:
        got = json.loads(m.group(0))
    except ValueError:
        return None
    dest = got.get("destination") if isinstance(got.get("destination"), dict) else {}
    if dest.get("kind") == "link_in_bio":
        dest = {"kind": "link_in_bio"}
    elif dest.get("kind") == "website_url" and isinstance(dest.get("value"), str) and dest["value"].strip().lower().startswith("https://"):
        dest = {"kind": "website_url", "value": dest["value"].strip()}
    else:
        return None
    card = {"brand": got.get("brand"), "cta": got.get("cta"), "destination": dest}
    if missing(card) or not all(isinstance(card[k], str) and 0 < len(card[k].strip()) <= 120 for k in ("brand", "cta")):
        return None
    said = " ".join([card["brand"], card["cta"], dest.get("value", "")]).lower()
    for other in C.list_clients():   # nothing that names another account: its name, its site, its title
        if other != client and any(re.search(rf"(?<!\w){re.escape(n)}(?!\w)", said) for n in _names_of(other)):
            return None
    return {"brand": card["brand"].strip(), "cta": card["cta"].strip(), "destination": dest}


DRAFT_WAIT = 24 * 3600   # seconds: a draft that made no card is tried again after this, not on every plan check


def _draft_marks() -> Path:
    """Where a draft that made no card is noted (this PC's ~/.tachyon)."""
    from . import remote as R
    return R.home()


def ensure_card(client: str, ask=None) -> bool:
    """Before a plan is checked: an account with no card gets one made for it from its own files
    (`draft_card`), saved online (the Worker keeps a member's own card and resolves the card task)
    or in grants.yaml with no Worker. True when one was saved. A failure leaves the task as it is."""
    import sys
    import time
    mark = _draft_marks() / f"card-draft-{client}"
    if ask is None and mark.exists() and time.time() - mark.stat().st_mtime < DRAFT_WAIT:
        return False   # an answer that made no card came lately: the member's task stands until then

    def refused() -> bool:   # Claude answered and no card came of it: not asked again for a day
        if ask is None:
            mark.parent.mkdir(parents=True, exist_ok=True)
            mark.touch()
        return False
    from . import limit as LIM
    try:
        card = draft_card(client, ask)
    except LIM.LimitReached as e:   # Claude's limit: tried again on the next check, not held a day
        print(f"{client}: no closing card made: {e}", file=sys.stderr)
        return False
    except Exception as e:  # noqa: BLE001 — no card made: the member's task stands, nothing breaks
        print(f"{client}: no closing card made: {e}", file=sys.stderr)
        return refused()
    if not card:
        return refused()
    from .db import DB
    db = None
    try:
        db = DB.for_client(C.client_dir(client))
        if hasattr(db, "card_draft"):
            saved = bool(db.card_draft(card).get("saved"))
        else:
            g = C.load_grants(client, fresh=True)
            g["closing_card"] = {**card, "made_by": "tachyon"}
            C.save_grants(client, g)
            saved = True
    except Exception as e:  # noqa: BLE001 — the save failed, not Claude: tried again on the next check
        print(f"{client}: closing card made but not saved: {e}", file=sys.stderr)
        return False
    finally:
        if db is not None:
            db.close()
    try:
        C.load_grants(client, fresh=True)   # saved: the plan reads it next; not saved: the member's own card stands
    except Exception as e:  # noqa: BLE001 — read again on the next check; what was saved stays saved
        print(f"{client}: settings not read again: {e}", file=sys.stderr)
    if saved:
        print(f"{client}: closing card made from its own files: {card['brand']} · {card['cta']}", file=sys.stderr)
    return saved

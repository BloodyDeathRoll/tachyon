"""Claude's usage limit, for every `claude -p` the runs start (spine/week.py, revise.py).

Claude's own words when the plan's usage runs out (W52, 2026-12-17): "You've hit your 5-hour limit ·
resets 1pm (Asia/Jerusalem)". A LimitReached's text is two lines the Worker reads off a job's result
(deploy/worker/src/jobs.ts limitOf): Claude's words, and when to go on. Until then the pages offer no
Re-run, Continue or Try again (they would fail the same way); the cron resumes a stopped week then."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

LIMIT = re.compile(r"You['’]ve hit your [^\n]*limit[^\n]*")
LIMIT_LINE = "Claude limit reached: "
RESUME_LINE = "Resume at: "
PROBE = timedelta(minutes=30)   # a reset time Claude did not give: try again then
RESETS = re.compile(r"resets (\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([^)]+)\)", re.I)


def resume_at(said: str, at: datetime) -> datetime:
    """A minute after the next reset time Claude named; PROBE from `at` when the words give none."""
    from zoneinfo import ZoneInfo
    m = RESETS.search(said)
    try:
        zone = ZoneInfo(m[4]) if m else None
    except (KeyError, ValueError):
        zone = None
    if not m or zone is None:
        return at + PROBE
    h = int(m[1]) % 12 + (12 if m[3].lower() == "pm" else 0)
    local = at.astimezone(zone)
    t = local.replace(hour=h, minute=int(m[2] or 0), second=0, microsecond=0)
    if t <= local:
        t += timedelta(days=1)
    return (t + timedelta(minutes=1)).astimezone(timezone.utc)


class LimitReached(RuntimeError):
    """Claude's usage limit: `said` (Claude's words) and `until` (when to go on)."""

    def __init__(self, said: str, at: datetime | None = None):
        self.said = said
        self.until = resume_at(said, at or datetime.now(timezone.utc))
        super().__init__(f"{LIMIT_LINE}{said}\n{RESUME_LINE}{self.until.isoformat(timespec='seconds')}")


def check(returncode: int, stdout: str, stderr: str) -> None:
    """Raise LimitReached when a `claude -p` stopped on the limit: a reply that is the limit itself
    (exit code either way), or the limit said on stderr; never a reply that only quotes it."""
    m = LIMIT.match(stdout.strip()) or (LIMIT.search(stderr) if returncode != 0 else None)
    if m:
        raise LimitReached(m[0].strip())


def reason(returncode: int, stdout: str, stderr: str) -> str:
    """Why a `claude -p` failed: its reply and its errors, not the sign-in warning in front of them."""
    err = "\n".join(ln for ln in stderr.splitlines() if not ln.startswith("Warning: this sign-in ends"))
    return "\n".join(x for x in (stdout.strip(), err.strip()) if x) or stderr.strip() or f"exit {returncode}"

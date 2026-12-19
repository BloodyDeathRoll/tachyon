import json
import subprocess
from pathlib import Path

import pytest

WORKER = Path(__file__).resolve().parent.parent / "deploy" / "worker"


@pytest.fixture(autouse=True)
def local_db(monkeypatch):
    """Every test runs on the local SQLite, whatever ~/.tachyon/worker.json says on this PC
    (spine/remote.py). The tests that talk to the Worker set their own TACHYON_API."""
    monkeypatch.setenv("TACHYON_API", "")


@pytest.fixture(autouse=True)
def no_card_drafted(monkeypatch, tmp_path_factory):
    """No test reaches the real Claude to make a closing card (spine/brand.py draft_card): one that
    wants a card made passes its own `ask`. Without one, the account has no card made, as before."""
    from spine import brand as B

    def refuse(prompt, cwd=None):
        raise RuntimeError("a test asked the real Claude for a closing card")
    monkeypatch.setattr(B, "_ask_claude", refuse)
    marks = tmp_path_factory.mktemp("card-drafts")
    monkeypatch.setattr(B, "_draft_marks", lambda: marks)   # never this PC's own ~/.tachyon


@pytest.fixture(scope="session")
def worker():
    """The real Worker on a local port (deploy/worker/test/serve.mjs, Miniflare): {"url", "token"},
    the token being alice's, a member of rosa. Skipped without node_modules."""
    if not (WORKER / "node_modules").exists():
        pytest.skip("deploy/worker has no node_modules (npm install)")
    p = subprocess.Popen(["node", "test/serve.mjs"], cwd=WORKER, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        line = p.stdout.readline()
        if not line:
            pytest.fail(f"serve.mjs gave no address (exit {p.wait()})")
        yield json.loads(line)
    finally:
        p.stdin.close()
        p.wait(timeout=30)

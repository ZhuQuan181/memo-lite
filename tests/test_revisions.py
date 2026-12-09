"""Edit history: every text edit snapshots the previous version, and restore undoes it."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from memo_lite.db import Database
from memo_lite.main import create_app


@pytest.fixture
def client() -> TestClient:
    tmp = Path(tempfile.mkdtemp())
    app = create_app(Database(tmp / "test.db"))
    with TestClient(app) as test_client:
        yield test_client


def _token(client: TestClient) -> str:
    client.post("/api/signup", json={"username": "alice", "password": "secret123"})
    return client.post("/api/login", json={"username": "alice", "password": "secret123"}).json()["token"]


def _auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def _memo(client: TestClient, token: str, content: str, tags=None) -> dict:
    return client.post(
        "/api/memos", json={"content": content, "tags": tags or []}, headers=_auth(token)
    ).json()


def test_a_fresh_memo_has_no_history(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "first")
    rows = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()
    assert rows == []


def test_an_edit_snapshots_the_previous_version(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "first")
    client.put(f"/api/memos/{memo['id']}", json={"content": "second"}, headers=_auth(token))
    rows = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()
    assert len(rows) == 1
    # The revision is the state *before* the edit, so it is the original text.
    assert rows[0]["content"] == "first"


def test_a_pin_only_edit_creates_no_revision(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "first")
    client.put(f"/api/memos/{memo['id']}", json={"pinned": True}, headers=_auth(token))
    rows = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()
    assert rows == []


def test_history_is_newest_first(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "v1")
    client.put(f"/api/memos/{memo['id']}", json={"content": "v2"}, headers=_auth(token))
    client.put(f"/api/memos/{memo['id']}", json={"content": "v3"}, headers=_auth(token))
    rows = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()
    # Two snapshots: "v1" (before v2) and "v2" (before v3), newest first.
    assert [r["content"] for r in rows] == ["v2", "v1"]


def test_restore_brings_the_old_text_back(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "v1")
    client.put(f"/api/memos/{memo['id']}", json={"content": "v2"}, headers=_auth(token))
    revision = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()[0]
    restored = client.post(
        f"/api/memos/{memo['id']}/restore/{revision['id']}", headers=_auth(token)
    )
    assert restored.status_code == 200
    assert restored.json()["content"] == "v1"


def test_restore_snapshots_the_current_state_too(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "v1")
    client.put(f"/api/memos/{memo['id']}", json={"content": "v2"}, headers=_auth(token))
    revision = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()[0]
    client.post(f"/api/memos/{memo['id']}/restore/{revision['id']}", headers=_auth(token))
    # Restoring is not a one-way door: the "v2" that was live before the restore
    # is now itself a revision, so undoing is possible.
    rows = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()
    assert "v2" in [r["content"] for r in rows]


def test_restore_carries_the_old_tags(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "text", tags=["old"])
    client.put(
        f"/api/memos/{memo['id']}", json={"content": "text", "tags": ["new"]}, headers=_auth(token)
    )
    revision = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()[0]
    restored = client.post(
        f"/api/memos/{memo['id']}/restore/{revision['id']}", headers=_auth(token)
    ).json()
    assert restored["tags"] == ["old"]


def test_a_revision_of_another_account_is_unreachable(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "v1")
    client.put(f"/api/memos/{memo['id']}", json={"content": "v2"}, headers=_auth(token))
    revision = client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(token)).json()[0]
    # Bob cannot read or restore Alice's history.
    client.post("/api/signup", json={"username": "bob", "password": "secret123"})
    bob = client.post("/api/login", json={"username": "bob", "password": "secret123"}).json()["token"]
    assert client.get(f"/api/memos/{memo['id']}/revisions", headers=_auth(bob)).status_code == 404
    assert (
        client.post(f"/api/memos/{memo['id']}/restore/{revision['id']}", headers=_auth(bob)).status_code
        == 404
    )


def test_a_missing_revision_is_404(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "v1")
    client.put(f"/api/memos/{memo['id']}", json={"content": "v2"}, headers=_auth(token))
    resp = client.post(f"/api/memos/{memo['id']}/restore/999999", headers=_auth(token))
    assert resp.status_code == 404

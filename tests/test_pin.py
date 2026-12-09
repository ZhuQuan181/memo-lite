"""Pinning: a pinned memo leads an unfiltered timeline and survives paging."""

from __future__ import annotations

import sys
import tempfile
import time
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


def _memo(client: TestClient, token: str, content: str) -> dict:
    resp = client.post("/api/memos", json={"content": content}, headers={"Authorization": f"Bearer {token}"})
    assert resp.status_code == 201
    return resp.json()


def test_a_new_memo_is_not_pinned(client: TestClient) -> None:
    token = _token(client)
    assert _memo(client, token, "hello")["pinned"] is False


def test_pinning_a_memo_sets_the_flag(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "hello")
    resp = client.put(
        f"/api/memos/{memo['id']}",
        json={"pinned": True},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    assert resp.json()["pinned"] is True


def test_an_edit_that_does_not_mention_pin_leaves_it_alone(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "hello")
    client.put(f"/api/memos/{memo['id']}", json={"pinned": True}, headers={"Authorization": f"Bearer {token}"})
    # A content-only edit must not silently unpin.
    resp = client.put(
        f"/api/memos/{memo['id']}",
        json={"content": "hello, edited"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.json()["pinned"] is True


def test_a_pinned_memo_leads_an_unfiltered_timeline(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    first = _memo(client, token, "first")
    second = _memo(client, token, "second")
    third = _memo(client, token, "third")
    # Pin the oldest one; it should now lead, above the two newer memos.
    client.put(f"/api/memos/{first['id']}", json={"pinned": True}, headers=auth)
    rows = client.get("/api/memos", headers=auth).json()
    assert rows[0]["id"] == first["id"]
    assert rows[0]["pinned"] is True


def test_pinned_memos_are_not_repeated_in_the_paged_window(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    first = _memo(client, token, "first")
    second = _memo(client, token, "second")
    client.put(f"/api/memos/{first['id']}", json={"pinned": True}, headers=auth)
    rows = client.get("/api/memos", headers=auth).json()
    ids = [r["id"] for r in rows]
    # The pinned memo appears exactly once, at the front, and the unpinned one
    # appears in the chronological window below it — no duplicate.
    assert ids.count(first["id"]) == 1
    assert ids[0] == first["id"]
    assert ids[-1] == second["id"]


def test_a_search_hides_the_pinned_section(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    first = _memo(client, token, "apples and pears")
    _memo(client, token, "oranges")
    client.put(f"/api/memos/{first['id']}", json={"pinned": True}, headers=auth)
    # A query that does not match the pinned memo returns only matching memos;
    # the pinned section is suppressed so it cannot lead an unrelated result.
    rows = client.get("/api/memos", params={"q": "oranges"}, headers=auth).json()
    assert [r["id"] for r in rows] == [] or all("oranges" in r["content"] for r in rows)
    assert all(r["id"] != first["id"] for r in rows)


def test_a_memo_is_pinned_under_its_owner_only(client: TestClient) -> None:
    token = _token(client)
    memo = _memo(client, token, "hello")
    # A different account cannot pin someone else's memo (404, not a silent no-op).
    client.post("/api/signup", json={"username": "bob", "password": "secret123"})
    bob = client.post("/api/login", json={"username": "bob", "password": "secret123"}).json()["token"]
    resp = client.put(
        f"/api/memos/{memo['id']}",
        json={"pinned": True},
        headers={"Authorization": f"Bearer {bob}"},
    )
    assert resp.status_code == 404


def test_export_carries_the_pin(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    memo = _memo(client, token, "important")
    client.put(f"/api/memos/{memo['id']}", json={"pinned": True}, headers=auth)
    body = client.get("/api/export", headers=auth).json()
    row = next(m for m in body["memos"] if m["id"] == memo["id"])
    assert row["pinned"] is True


def test_import_restores_the_pin(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    resp = client.post(
        "/api/import",
        json={"memos": [{"content": "restored", "tags": [], "pinned": True}]},
        headers=auth,
    )
    assert resp.status_code == 200
    rows = client.get("/api/memos", headers=auth).json()
    restored = next(m for m in rows if m["content"] == "restored")
    assert restored["pinned"] is True


def test_import_of_a_pinless_file_still_works(client: TestClient) -> None:
    # A backup written before pinning existed has no "pinned" key at all.
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    resp = client.post(
        "/api/import",
        json={"memos": [{"content": "old backup", "tags": []}]},
        headers=auth,
    )
    assert resp.status_code == 200
    rows = client.get("/api/memos", headers=auth).json()
    restored = next(m for m in rows if m["content"] == "old backup")
    assert restored["pinned"] is False


def test_a_tag_filter_ignores_the_pinned_section(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    # A pinned memo tagged "work", and an unpinned one tagged "work".
    pinned = client.post(
        "/api/memos", json={"content": "pinned work", "tags": ["work"]}, headers=auth
    ).json()
    client.post("/api/memos", json={"content": "plain work", "tags": ["work"]}, headers=auth)
    client.put(f"/api/memos/{pinned['id']}", json={"pinned": True}, headers=auth)
    # Filtering by "work" must return BOTH matching memos in one chronological
    # list — the pinned one is not hidden by the unpinned-only window, and no
    # non-matching pinned memo leaks in.
    rows = client.get("/api/memos", params={"tag": "work"}, headers=auth).json()
    contents = [r["content"] for r in rows]
    assert "pinned work" in contents
    assert "plain work" in contents


def test_the_pinned_section_leads_only_the_first_page(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    # One pinned memo and enough unpinned ones to force a second page.
    pinned = client.post(
        "/api/memos", json={"content": "pinned"}, headers=auth
    ).json()
    for index in range(4):
        client.post("/api/memos", json={"content": f"row {index}"}, headers=auth)
    client.put(f"/api/memos/{pinned['id']}", json={"pinned": True}, headers=auth)

    first = client.get("/api/memos", params={"limit": 3}, headers=auth).json()
    assert first[0]["pinned"] is True, "the pinned memo leads the first page"
    cursor = first[-1]["id"]
    second = client.get(
        "/api/memos", params={"limit": 3, "cursor": cursor}, headers=auth
    ).json()
    # The second page must not repeat the pinned memo.
    assert all(not row["pinned"] for row in second), "the pinned memo leaked into page two"


def test_a_pin_only_change_does_not_bump_updated_at(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    memo = _memo(client, token, "hello")
    before = memo["updated_at"]
    # Sleep past the timestamp's millisecond resolution so a bumped updated_at
    # would be strictly greater and the assertion would not pass by coincidence.
    time.sleep(0.003)
    resp = client.put(
        f"/api/memos/{memo['id']}",
        json={"pinned": True},
        headers=auth,
    )
    assert resp.status_code == 200
    assert resp.json()["pinned"] is True
    # The clock recorded the write but the text did not change, so updated_at
    # must be untouched — otherwise the "已编辑" marker would false-flag a pin.
    assert resp.json()["updated_at"] == before


def test_a_content_change_still_bumps_updated_at(client: TestClient) -> None:
    token = _token(client)
    auth = {"Authorization": f"Bearer {token}"}
    memo = _memo(client, token, "hello")
    before = memo["updated_at"]
    time.sleep(0.003)
    resp = client.put(
        f"/api/memos/{memo['id']}",
        json={"content": "hello, edited"},
        headers=auth,
    )
    assert resp.status_code == 200
    # A real edit must move the clock so the "已编辑" marker can appear.
    assert resp.json()["updated_at"] > before

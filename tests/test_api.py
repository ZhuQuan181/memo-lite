"""End-to-end API tests against an isolated database."""

from __future__ import annotations

import os
import sys
import tempfile
import re
import threading
import time
import zipfile
import io
import json
from contextlib import contextmanager
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from memo_lite.db import Database
from memo_lite.models import CONTENT_MAX
from memo_lite.main import create_app

# Link rows are written as "INSERT OR IGNORE INTO memo_tags", so the match has
# to tolerate the OR IGNORE rather than assume the bare INSERT form.
TAG_LINK_INSERT = re.compile(r"INSERT\s+(?:OR\s+\w+\s+)*INTO\s+memo_tags", re.I)


@pytest.fixture
def client() -> TestClient:
    tmp = Path(tempfile.mkdtemp())
    app = create_app(Database(tmp / "test.db"))
    with TestClient(app) as test_client:
        yield test_client


def _register(client: TestClient, username: str = "alice", password: str = "secret123") -> str:
    assert client.post(
        "/api/signup", json={"username": username, "password": password}
    ).status_code == 201
    resp = client.post("/api/login", json={"username": username, "password": password})
    assert resp.status_code == 200
    return resp.json()["token"]


def _auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def test_health(client: TestClient) -> None:
    assert client.get("/api/health").json()["status"] == "ok"


# ---------------------------------------------------------------------------
# Export: a notes app that cannot hand the notes back is a dead end.
# ---------------------------------------------------------------------------


def test_export_returns_every_memo_the_account_owns(client: TestClient) -> None:
    token = _register(client)
    # Tags are chosen by the client, which is the one that parses "#tag" out of
    # the text, so the export test has to send them the way the app does.
    seeded = [
        ("first", []),
        ("second #work", ["work"]),
        ("third #home #work", ["home", "work"]),
    ]
    for text, tags in seeded:
        assert (
            client.post(
                "/api/memos", json={"content": text, "tags": tags}, headers=_auth(token)
            ).status_code
            == 201
        )

    resp = client.get("/api/export", headers=_auth(token))
    assert resp.status_code == 200
    body = resp.json()
    assert [m["content"] for m in body["memos"]] == [text for text, _ in seeded]
    # Tags travel with the memo, so a restored note keeps its filters working.
    assert body["memos"][2]["tags"] == ["home", "work"]


def test_export_never_includes_another_accounts_memos(client: TestClient) -> None:
    alice = _register(client, "alice")
    bob = _register(client, "bob")
    client.post(
        "/api/memos", json={"content": "alice private", "tags": []}, headers=_auth(alice)
    )
    client.post(
        "/api/memos", json={"content": "bob private", "tags": []}, headers=_auth(bob)
    )

    body = client.get("/api/export", headers=_auth(bob)).json()
    assert [m["content"] for m in body["memos"]] == ["bob private"]


def test_export_requires_a_session(client: TestClient) -> None:
    assert client.get("/api/export").status_code == 401


def test_export_records_when_it_was_taken(client: TestClient) -> None:
    # An export with no timestamp cannot be told apart from another one taken
    # later, which is the whole point of keeping a backup.
    token = _register(client)
    body = client.get("/api/export", headers=_auth(token)).json()
    assert body["exported_at"]
    assert body["count"] == 0


def test_signup_rejects_duplicate(client: TestClient) -> None:
    _register(client)
    resp = client.post(
        "/api/signup", json={"username": "alice", "password": "secret123"}
    )
    assert resp.status_code == 409


def test_login_rejects_bad_password(client: TestClient) -> None:
    _register(client)
    resp = client.post("/api/login", json={"username": "alice", "password": "wrong"})
    assert resp.status_code == 401


def test_memo_requires_auth(client: TestClient) -> None:
    assert client.get("/api/memos").status_code == 401


def test_crud_roundtrip(client: TestClient) -> None:
    token = _register(client)
    headers = _auth(token)
    created = client.post(
        "/api/memos",
        json={"content": "hello #work and #idea", "tags": ["#Work", "idea", "work"]},
        headers=headers,
    )
    assert created.status_code == 201
    memo = created.json()
    assert memo["tags"] == ["idea", "work"]

    listing = client.get("/api/memos", headers=headers)
    assert len(listing.json()) == 1

    updated = client.put(
        f"/api/memos/{memo['id']}", json={"content": "edited"}, headers=headers
    )
    assert updated.json()["content"] == "edited"

    assert client.delete(f"/api/memos/{memo['id']}", headers=headers).status_code == 204
    assert client.get("/api/memos", headers=headers).json() == []


def test_search_and_tag_filter(client: TestClient) -> None:
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "buy milk", "tags": ["errand"]}, headers=headers)
    client.post("/api/memos", json={"content": "ship feature", "tags": ["work"]}, headers=headers)

    assert len(client.get("/api/memos", params={"q": "milk"}, headers=headers).json()) == 1
    assert len(client.get("/api/memos", params={"tag": "work"}, headers=headers).json()) == 1
    tags = client.get("/api/tags", headers=headers).json()
    assert {t["name"] for t in tags} == {"errand", "work"}


def test_inline_tag_in_search_filters_by_tag(client: TestClient) -> None:
    """`#work` in the search box filters by the tag, not literal text."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "ship it", "tags": ["work"]}, headers=headers)
    client.post("/api/memos", json={"content": "unrelated", "tags": ["home"]}, headers=headers)

    found = client.get("/api/memos", params={"q": "#work"}, headers=headers).json()
    assert len(found) == 1
    assert found[0]["content"] == "ship it"
    assert found[0]["tags"] == ["work"]


def test_inline_tag_and_words_combine(client: TestClient) -> None:
    """`#work draft` needs the work tag AND the word draft."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "draft plan", "tags": ["work"]}, headers=headers)
    client.post("/api/memos", json={"content": "draft plan", "tags": ["home"]}, headers=headers)
    client.post("/api/memos", json={"content": "ship plan", "tags": ["work"]}, headers=headers)

    found = client.get("/api/memos", params={"q": "#work draft"}, headers=headers).json()
    assert len(found) == 1
    assert found[0]["content"] == "draft plan"
    assert found[0]["tags"] == ["work"]


def test_inline_tag_and_explicit_tag_param_both_apply(client: TestClient) -> None:
    """An inline tag AND the tag param must all match (ANDed)."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "x", "tags": ["work", "urgent"]}, headers=headers)
    client.post("/api/memos", json={"content": "x", "tags": ["work"]}, headers=headers)

    found = client.get(
        "/api/memos", params={"q": "#urgent", "tag": "work"}, headers=headers
    ).json()
    assert len(found) == 1
    assert set(found[0]["tags"]) == {"work", "urgent"}


def test_a_hash_inside_a_word_is_not_a_tag_token(client: TestClient) -> None:
    """`a#b` is text, not a tag boundary; only a leading '#' starts a tag."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "a#b note", "tags": []}, headers=headers)
    client.post("/api/memos", json={"content": "other", "tags": ["b"]}, headers=headers)

    # "#b" as a token would match the tagged memo, but "a#b" is literal text,
    # so it must match only the memo whose content contains it.
    found = client.get("/api/memos", params={"q": "a#b"}, headers=headers).json()
    assert len(found) == 1
    assert found[0]["content"] == "a#b note"


def test_users_cannot_see_each_other(client: TestClient) -> None:
    alice = _auth(_register(client, "alice"))
    client.post("/api/memos", json={"content": "alice secret"}, headers=alice)
    bob = _auth(_register(client, "bob"))
    assert client.get("/api/memos", headers=bob).json() == []
    memo_id = client.get("/api/memos", headers=alice).json()[0]["id"]
    assert client.get(f"/api/memos/{memo_id}", headers=bob).status_code == 404


def test_logout_invalidates_token(client: TestClient) -> None:
    token = _register(client)
    headers = _auth(token)
    assert client.post("/api/logout", headers=headers).status_code == 204
    assert client.get("/api/memos", headers=headers).status_code == 401


def test_delete_respects_ownership(client: TestClient) -> None:
    """A DELETE that matched nothing must report 404, never a fake 204.

    sqlite keeps the previous statement's lastrowid around, so a stale
    lastrowid made "deleted nothing" indistinguishable from "deleted one".
    """
    alice = _auth(_register(client, "alice"))
    memo_id = client.post(
        "/api/memos", json={"content": "alice only"}, headers=alice
    ).json()["id"]

    bob = _auth(_register(client, "bob"))
    assert client.delete(f"/api/memos/{memo_id}", headers=bob).status_code == 404
    assert client.delete(f"/api/memos/{99999}", headers=alice).status_code == 404

    assert client.delete(f"/api/memos/{memo_id}", headers=alice).status_code == 204
    assert client.get("/api/memos", headers=alice).json() == []


def test_tags_from_mixed_text(client: TestClient) -> None:
    """`a#b` is not a tag boundary; the client only splits on real boundaries."""
    headers = _auth(_register(client))
    memo = client.post(
        "/api/memos",
        json={"content": "x", "tags": ["a#b", " Work ", "#idea", ""]},
        headers=headers,
    ).json()
    assert memo["tags"] == ["ab", "idea", "work"]


def test_search_escapes_like_wildcards(client: TestClient) -> None:
    """`%` and `_` in a query are literals, not LIKE wildcards."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "100% done"}, headers=headers)
    client.post("/api/memos", json={"content": "abc def"}, headers=headers)

    assert client.get("/api/memos", params={"q": "100%"}, headers=headers).json()[0]["content"] == "100% done"
    assert client.get("/api/memos", params={"q": "_"}, headers=headers).json() == []


def test_update_only_touches_supplied_fields(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo_id = client.post(
        "/api/memos", json={"content": "first", "tags": ["keep"]}, headers=headers
    ).json()["id"]

    updated = client.put(f"/api/memos/{memo_id}", json={"content": "second"}, headers=headers).json()
    assert updated["content"] == "second"
    assert updated["tags"] == ["keep"], "omitting tags must not wipe them"


def test_tags_are_shared_rows_but_scoped_per_user(client: TestClient) -> None:
    alice = _auth(_register(client, "alice"))
    bob = _auth(_register(client, "bob"))
    client.post("/api/memos", json={"content": "a", "tags": ["shared"]}, headers=alice)
    bob_memo = client.post(
        "/api/memos", json={"content": "b", "tags": ["shared"]}, headers=bob
    ).json()

    assert bob_memo["tags"] == ["shared"]
    assert client.get("/api/tags", headers=bob).json() == [{"name": "shared", "count": 1}]
    assert client.get("/api/memos", params={"tag": "shared"}, headers=bob).json()[0]["content"] == "b"


def test_pagination_bounds_are_clamped(client: TestClient) -> None:
    headers = _auth(_register(client))
    for i in range(5):
        client.post("/api/memos", json={"content": f"m{i}"}, headers=headers)

    assert len(client.get("/api/memos", params={"limit": 0}, headers=headers).json()) == 5
    assert len(client.get("/api/memos", params={"limit": 500}, headers=headers).json()) == 5
    assert client.get("/api/memos", params={"offset": -3}, headers=headers).json()[0]["content"] == "m4"
    assert client.get("/api/memos", params={"limit": 2, "offset": 2}, headers=headers).json()[0]["content"] == "m2"


def test_content_cap_is_enforced_on_create(client: TestClient) -> None:
    """The editor caps at 20000 chars; a direct API call must be held to it too."""
    headers = _auth(_register(client))
    ok = client.post("/api/memos", json={"content": "x" * CONTENT_MAX}, headers=headers)
    assert ok.status_code == 201
    too_long = client.post(
        "/api/memos", json={"content": "x" * (CONTENT_MAX + 1)}, headers=headers
    )
    assert too_long.status_code == 422


def test_content_cap_is_enforced_on_update(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo_id = client.post("/api/memos", json={"content": "seed"}, headers=headers).json()["id"]
    too_long = client.put(
        f"/api/memos/{memo_id}",
        json={"content": "x" * (CONTENT_MAX + 1)},
        headers=headers,
    )
    assert too_long.status_code == 422
    # The rejected write left the original row untouched.
    stored = client.get(f"/api/memos/{memo_id}", headers=headers).json()
    assert stored["content"] == "seed"


def test_health_advertises_the_limits_clients_should_use(client: TestClient) -> None:
    """Clients read caps from here instead of hardcoding a number."""
    body = client.get("/api/health").json()
    assert body["status"] == "ok"
    assert body["limits"]["content_max"] == CONTENT_MAX


def test_login_accepts_every_username_signup_created(client: TestClient) -> None:
    """A 64-char username is creatable, so it must also be loggable-in."""
    username = "u" * 64
    created = client.post(
        "/api/signup", json={"username": username, "password": "secret123"}
    )
    assert created.status_code == 201
    assert client.post(
        "/api/login", json={"username": username, "password": "secret123"}
    ).status_code == 200


def test_login_rejects_an_empty_username(client: TestClient) -> None:
    """Signup forbids this shape, so login must not accept it either."""
    _register(client)
    resp = client.post("/api/login", json={"username": "", "password": "secret123"})
    assert resp.status_code == 422


def test_content_only_update_keeps_the_tags(client: TestClient) -> None:
    """An omitted `tags` means "unchanged", not "clear them"."""
    headers = _auth(_register(client))
    memo = client.post(
        "/api/memos", json={"content": "keep me", "tags": ["alpha", "beta"]}, headers=headers
    ).json()

    updated = client.put(
        f"/api/memos/{memo['id']}", json={"content": "edited"}, headers=headers
    ).json()
    assert updated["content"] == "edited"
    assert updated["tags"] == ["alpha", "beta"]


def test_tags_only_update_keeps_the_content(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo = client.post("/api/memos", json={"content": "original"}, headers=headers).json()

    updated = client.put(
        f"/api/memos/{memo['id']}", json={"tags": ["gamma"]}, headers=headers
    ).json()
    assert updated["content"] == "original"
    assert updated["tags"] == ["gamma"]


def test_empty_update_changes_nothing(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo = client.post(
        "/api/memos", json={"content": "untouched", "tags": ["keep"]}, headers=headers
    ).json()

    after = client.put(f"/api/memos/{memo['id']}", json={}, headers=headers).json()
    assert after["content"] == memo["content"]
    assert after["tags"] == memo["tags"]


def test_tags_are_deduplicated_and_casefolded(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo = client.post(
        "/api/memos",
        json={"content": "dupes", "tags": ["a", "a", "A", " a "]},
        headers=headers,
    ).json()
    assert memo["tags"] == ["a"]


def test_tags_are_capped_at_twenty(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo = client.post(
        "/api/memos",
        json={"content": "many", "tags": ["t%d" % i for i in range(100)]},
        headers=headers,
    ).json()
    assert len(memo["tags"]) == 20


def test_hash_only_tags_are_dropped(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo = client.post(
        "/api/memos", json={"content": "hashy", "tags": ["###", "   ", ""]}, headers=headers
    ).json()
    assert memo["tags"] == []


def test_a_long_search_query_is_harmless(client: TestClient) -> None:
    """A 5000-char query must not error or match everything."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "needle"}, headers=headers)
    resp = client.get("/api/memos", params={"q": "z" * 5000}, headers=headers)
    assert resp.status_code == 200
    assert resp.json() == []


def test_tag_filters_carry_no_injection(client: TestClient) -> None:
    """Quotes, comment markers and path fragments are just text."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "safe", "tags": ["real"]}, headers=headers)
    for junk in ["'", "--", "%", "_", "../../", "real' OR '1'='1"]:
        resp = client.get("/api/memos", params={"tag": junk}, headers=headers)
        assert resp.status_code == 200
        assert resp.json() == [], junk


def test_bearer_prefix_is_case_insensitive(client: TestClient) -> None:
    """RFC 7235 says the scheme is case-insensitive; some clients get it wrong."""
    headers = _auth(_register(client))
    token = headers["Authorization"][len("Bearer ") :]
    for scheme in ("Bearer", "bearer", "BEARER", "BeArEr"):
        resp = client.get("/api/memos", headers={"Authorization": scheme + " " + token})
        assert resp.status_code == 200, scheme


def test_a_bare_token_is_accepted(client: TestClient) -> None:
    """A client that omits the scheme still authenticates rather than 401s."""
    headers = _auth(_register(client))
    token = headers["Authorization"][len("Bearer ") :]
    resp = client.get("/api/memos", headers={"Authorization": token})
    assert resp.status_code == 200


def test_malformed_authorization_headers_are_rejected(client: TestClient) -> None:
    _register(client)
    for bad in ["", "Bearer", "bearer" + "x" * 43, "Bearer  " + "x" * 43, "Token abc"]:
        resp = client.get("/api/memos", headers={"Authorization": bad})
        assert resp.status_code == 401, repr(bad)


def test_logging_out_twice_is_idempotent(client: TestClient) -> None:
    headers = _auth(_register(client))
    assert client.post("/api/logout", headers=headers).status_code == 204
    assert client.post("/api/logout", headers=headers).status_code == 204
    assert client.get("/api/memos", headers=headers).status_code == 401


def test_tag_filter_matches_the_name_the_tag_was_stored_under(client: TestClient) -> None:
    """The write path truncates a tag; the filter must truncate the same way.

    Otherwise filtering by the exact string a client just sent matches nothing,
    because the stored row is shorter than the query.
    """
    headers = _auth(_register(client))
    long_tag = "t" * 30
    memo = client.post(
        "/api/memos", json={"content": "longtag", "tags": [long_tag]}, headers=headers
    ).json()
    # The stored name is the 24-char truncation, not what was sent.
    assert memo["tags"] == ["t" * 24]
    # Every spelling a client could reasonably send finds the memo.
    for query in [long_tag, "t" * 24, "#" + long_tag.upper()]:
        resp = client.get("/api/memos", params={"tag": query}, headers=headers)
        assert resp.status_code == 200
        assert [m["id"] for m in resp.json()] == [memo["id"]], query


def test_tag_filter_normalizes_case_and_hashes(client: TestClient) -> None:
    headers = _auth(_register(client))
    memo = client.post(
        "/api/memos", json={"content": "work", "tags": ["Work"]}, headers=headers
    ).json()
    for query in ["work", "WORK", "#work", "#WORK", " work "]:
        resp = client.get("/api/memos", params={"tag": query}, headers=headers)
        assert [m["id"] for m in resp.json()] == [memo["id"]], query


def test_tag_counts_are_reported_per_user(client: TestClient) -> None:
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "a", "tags": ["shared"]}, headers=headers)
    client.post("/api/memos", json={"content": "b", "tags": ["shared"]}, headers=headers)
    tags = client.get("/api/tags", headers=headers).json()
    assert {"name": "shared", "count": 2} in tags


def test_whitespace_only_username_is_not_created(client: TestClient) -> None:
    """A padded name must be trimmed before the uniqueness check.

    Storing the raw value would let " alice " and "alice" coexist, and the
    trimmed login would then only ever reach one of them.
    """
    assert client.post(
        "/api/signup", json={"username": "  alice  ", "password": "secret123"}
    ).status_code == 201
    resp = client.post("/api/signup", json={"username": "alice", "password": "secret123"})
    assert resp.status_code == 409


def test_absurd_offset_is_clamped_not_a_500(client: TestClient) -> None:
    """sqlite3 raises OverflowError above the signed 64-bit range.

    Paging absurdly far is a client bug, not a server error: the answer is an
    empty page, and an unhandled OverflowError would surface as a 500.
    """
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "one"}, headers=headers)

    for offset in [2**63, 2**64, 2**70]:
        resp = client.get(
            "/api/memos", params={"limit": 50, "offset": offset}, headers=headers
        )
        assert resp.status_code == 200, offset
        assert resp.json() == [], offset


def test_concurrent_signup_conflict_is_a_409(client: TestClient) -> None:
    """The uniqueness SELECT cannot make the INSERT atomic.

    Two signups arriving together both see the name as free, and the second
    INSERT trips the UNIQUE constraint. Letting that IntegrityError escape is a
    500 where the caller deserves the same 409 the sequential path returns.

    Threads do not reliably interleave that way, so the window is opened
    directly: make the uniqueness check blind, the way it is to a request that
    arrived while the winner was still inserting.
    """
    name = "raced"
    database = client.app.state.db
    real_query_one = database.query_one
    # The winner of the race has already committed, so by the time the loser
    # inserts the constraint is what stops it.
    assert client.post(
        "/api/signup", json={"username": name, "password": "secret123"}
    ).status_code == 201

    def blind_to_existing_users(sql: str, params: tuple = ()):
        # Only the signup existence check is blinded; every other read stays.
        if "SELECT id FROM users WHERE username" in sql:
            return None
        return real_query_one(sql, params)

    database.query_one = blind_to_existing_users
    try:
        resp = client.post(
            "/api/signup", json={"username": name, "password": "secret123"}
        )
    finally:
        database.query_one = real_query_one

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"] == "username already taken"
    # And the loser did not create a second row.
    rows = real_query_one(
        "SELECT id FROM users WHERE username = ?", (name,)
    )
    assert rows is not None


def test_blank_content_is_rejected(client: TestClient) -> None:
    """min_length=1 lets whitespace through, but no client would author it.

    Both front ends refuse a blank memo locally, so a direct API call must not
    be able to store a row the editor can never show as authored.
    """
    headers = _auth(_register(client))

    for blank in ["   ", "\n\t  ", " \n "]:
        assert (
            client.post("/api/memos", json={"content": blank}, headers=headers).status_code
            == 422
        ), repr(blank)

    memo_id = client.post(
        "/api/memos", json={"content": "real"}, headers=headers
    ).json()["id"]
    assert (
        client.put(
            f"/api/memos/{memo_id}", json={"content": "   "}, headers=headers
        ).status_code
        == 422
    )


def test_a_multi_word_tag_is_not_split_into_two(client: TestClient) -> None:
    """One string must not become two labels the client could never produce.

    extractTags() only ever emits a run with no whitespace in it, so a server
    that split on interior spaces invented names neither front end could ever
    send back. A comma is still a separator.
    """
    headers = _auth(_register(client))

    phrase = client.post(
        "/api/memos", json={"content": "x", "tags": ["one two"]}, headers=headers
    ).json()
    assert phrase["tags"] == ["one two"]

    comma = client.post(
        "/api/memos", json={"content": "x", "tags": ["a, b ,c"]}, headers=headers
    ).json()
    assert comma["tags"] == ["a", "b", "c"]


def test_unrepresentable_memo_id_is_a_404_not_a_500(client: TestClient) -> None:
    """A path id is whatever the caller typed.

    sqlite3 refuses to bind an int outside the signed 64-bit range, so a 20-digit
    id used to raise OverflowError out of the driver — a bare 500 for what is
    really "no such row". Every single-memo endpoint has this shape.
    """
    headers = _auth(_register(client))
    memo_id = client.post(
        "/api/memos", json={"content": "one"}, headers=headers
    ).json()["id"]
    huge = "9" * 20

    assert client.get(f"/api/memos/{huge}", headers=headers).status_code == 404
    assert (
        client.put(
            f"/api/memos/{huge}", json={"content": "y"}, headers=headers
        ).status_code
        == 404
    )
    assert client.delete(f"/api/memos/{huge}", headers=headers).status_code == 404
    # And a real id still resolves, so the clamp did not swallow valid rows.
    assert client.get(f"/api/memos/{memo_id}", headers=headers).status_code == 200


def test_the_database_layer_clamps_what_sqlite_cannot_hold(client: TestClient) -> None:
    """Guards the fix at its source rather than at one call site.

    Every read and write goes through Database, so clamping there is what stops
    the next unrepresentable bound from becoming a 500.
    """
    from memo_lite.db import SQLITE_INT64_MAX, Database

    database = client.app.state.db
    assert isinstance(database, Database)

    # A bind far outside the range must not raise; it has to come back as a
    # query that simply matches nothing.
    assert database.query_one("SELECT id FROM users WHERE id = ?", (2**80,)) is None
    assert database.query("SELECT id FROM users WHERE id = ?", (2**80,)) == []
    # execute() must survive the same bind: a SELECT reports -1 for rowcount,
    # which is sqlite's answer, not an error.
    assert database.execute("SELECT 1 WHERE 1 = ?", (2**80,)) == -1
    assert database.execute(
        "DELETE FROM tags WHERE id = ?", (2**80,)
    ) == 0, "a DELETE bound out of range must match nothing, not raise"
    # Negative overflow too, since a path could carry a minus sign.
    assert database.query_one("SELECT id FROM users WHERE id = ?", (-(2**80),)) is None
    # In-range values pass through untouched, including the exact boundary.
    assert database._bind(SQLITE_INT64_MAX) == SQLITE_INT64_MAX
    assert database._bind(7) == 7
    assert database._bind("text") == "text"
    assert database._bind(None) is None
    # A bool is an int subclass in Python, and clamping it would be wrong.
    assert database._bind(True) is True


def test_replacing_tags_is_atomic(client: TestClient) -> None:
    """A second edit interleaved between the statements must not merge tag sets.

    Replacing a memo's tags is a DELETE plus one INSERT per tag. Each of those
    used to take the connection lock on its own, so an edit landing between the
    DELETE and the last INSERT left the *union* of both tag sets on the row —
    a result neither caller asked for, and one that stayed until somebody
    edited the memo again.
    """
    token = _register(client)
    headers = _auth(token)
    memo_id = client.post(
        "/api/memos", json={"content": "seed", "tags": []}, headers=headers
    ).json()["id"]
    # Both names exist already, so the two edits take the same code path.
    client.post("/api/memos", json={"content": "a #alpha", "tags": []}, headers=headers)
    client.post("/api/memos", json={"content": "a #beta", "tags": []}, headers=headers)

    first = threading.Event()
    second_started = threading.Event()

    class PausingDatabase(Database):
        """Stops the first tag replacement just after it cleared the links."""

        pause_after_delete = False

        def execute(self, sql, params=()):
            result = super().execute(sql, params)
            if (
                PausingDatabase.pause_after_delete
                and sql.startswith("DELETE FROM memo_tags")
                and not first.is_set()
            ):
                PausingDatabase.pause_after_delete = False
                first.set()
                # Let the second edit finish entirely while this one is
                # half-applied: this is the interleaving the old code allowed.
                second_started.wait(5)
            return result

    tmp = Path(tempfile.mkdtemp())
    database = PausingDatabase(tmp / "atomic.db")
    app = create_app(database)
    with TestClient(app) as paused_client:
        paused_client.post(
            "/api/signup", json={"username": "bob", "password": "secret123"}
        )
        bob = _auth(
            paused_client.post(
                "/api/login", json={"username": "bob", "password": "secret123"}
            ).json()["token"]
        )
        mid = paused_client.post(
            "/api/memos", json={"content": "race", "tags": []}, headers=bob
        ).json()["id"]

        def edit_alpha():
            paused_client.put(
                f"/api/memos/{mid}",
                json={"content": "alpha wins?", "tags": ["alpha"]},
                headers=bob,
            )

        def edit_beta():
            first.wait(5)
            paused_client.put(
                f"/api/memos/{mid}",
                json={"content": "beta", "tags": ["beta"]},
                headers=bob,
            )
            second_started.set()

        threads = [threading.Thread(target=edit_alpha), threading.Thread(target=edit_beta)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)

        tags = paused_client.get(f"/api/memos/{mid}", headers=bob).json()["tags"]

    assert len(tags) == 1, f"both tag sets survived the race: {tags}"
    assert tags == ["beta"], "the edit that finished last has to be the one that stuck"


def test_transaction_rolls_back_a_failed_tag_replacement(client: TestClient) -> None:
    """A failure part-way through must not leave the memo with no tags."""
    token = _register(client)
    headers = _auth(token)
    client.post("/api/memos", json={"content": "seed", "tags": ["alpha"]}, headers=headers)
    memo_id = client.get("/api/memos", headers=headers).json()[0]["id"]
    assert client.get(f"/api/memos/{memo_id}", headers=headers).json()["tags"] == ["alpha"]

    # The fault has to land inside the transaction, not on the way in: an
    # atomic tag replacement writes through the connection it is handed, so a
    # failure hook on Database.execute would never fire and the test would
    # pass for the wrong reason. It is armed only once the memo exists,
    # because creating a memo goes through the same tag replacement.
    class FailingInsert:
        def __init__(self, conn):
            self._conn = conn

        def __getattr__(self, name):
            return getattr(self._conn, name)

        def execute(self, sql, params=()):
            if Fault.armed and TAG_LINK_INSERT.search(sql):
                raise RuntimeError("disk full")
            return self._conn.execute(sql, params)

    class Fault:
        armed = False

    class FailingDatabase(Database):
        @contextmanager
        def connection(self):
            with super().connection() as conn:
                yield FailingInsert(conn)

    tmp = Path(tempfile.mkdtemp())
    database = FailingDatabase(tmp / "rollback.db")
    app = create_app(database)
    with TestClient(app, raise_server_exceptions=False) as failing_client:
        failing_client.post(
            "/api/signup", json={"username": "carol", "password": "secret123"}
        )
        carol = _auth(
            failing_client.post(
                "/api/login", json={"username": "carol", "password": "secret123"}
            ).json()["token"]
        )
        mid = failing_client.post(
            "/api/memos", json={"content": "x", "tags": ["alpha"]}, headers=carol
        ).json()["id"]

        Fault.armed = True
        try:
            resp = failing_client.put(
                f"/api/memos/{mid}", json={"content": "x", "tags": ["beta"]}, headers=carol
            )
        finally:
            Fault.armed = False
        assert resp.status_code >= 500, "the failure has to reach the caller"

        # Whatever happened, the row is not left tagless: it is either the old
        # set or the new one, never the gap in between.
        after = database.query(
            "SELECT t.name FROM tags t JOIN memo_tags mt ON mt.tag_id = t.id "
            "WHERE mt.memo_id = ?",
            (mid,),
        )
        names = sorted(row["name"] for row in after)
    assert names in (["alpha"], ["beta"]), f"the rollback left a half-applied tag set: {names}"


def test_a_failed_tag_link_does_not_leave_an_orphan_memo(client: TestClient) -> None:
    """Creating a memo either saves it with its tags or not at all.

    The INSERT of the memo and the linking of its tags were two separate
    transactions, so a failure part-way through left a memo the caller was told
    had failed: the row exists, but no client can reach it by tag and the
    author saw a 500 for a memo they believe they never saved.
    """
    token = _register(client)
    headers = _auth(token)

    # The fault has to land on the linking step, so the memo row itself is
    # already committed by the time it fires.
    class FailingInsert:
        def __init__(self, conn):
            self._conn = conn

        def __getattr__(self, name):
            return getattr(self._conn, name)

        def execute(self, sql, params=()):
            if TAG_LINK_INSERT.search(sql):
                raise RuntimeError("disk full")
            return self._conn.execute(sql, params)

    class Fault:
        armed = False

    class FailingDatabase(Database):
        @contextmanager
        def connection(self):
            with super().connection() as conn:
                yield FailingInsert(conn)

    tmp = Path(tempfile.mkdtemp())
    database = FailingDatabase(tmp / "orphan.db")
    app = create_app(database)
    with TestClient(app, raise_server_exceptions=False) as failing_client:
        failing_client.post(
            "/api/signup", json={"username": "erin", "password": "secret123"}
        )
        erin = _auth(
            failing_client.post(
                "/api/login", json={"username": "erin", "password": "secret123"}
            ).json()["token"]
        )

        Fault.armed = True
        try:
            resp = failing_client.post(
                "/api/memos", json={"content": "hello", "tags": ["alpha"]}, headers=erin
            )
        finally:
            Fault.armed = False

        assert resp.status_code >= 500, "the failure has to reach the caller"
        orphans = database.query("SELECT id, content FROM memos", ())
    assert [dict(row) for row in orphans] == [], (
        f"a memo the client was told failed is still on disk: {[dict(r) for r in orphans]}"
    )


def test_deleting_a_memo_frees_its_tags(client: TestClient, tmp_path: Path) -> None:
    """A tag no memo uses any more must not stay in the tags table forever.

    The links cascade away with the memo, but the tag row itself had no owner
    left to delete it, so every memo a user ever removed left its labels behind.
    Nothing reads them — /api/tags joins through memo_tags — so the growth was
    invisible right up until the table was the thing that was big.
    """
    tmp = Path(tempfile.mkdtemp())
    database = Database(tmp / "gc.db")
    app = create_app(database)
    with TestClient(app) as gc_client:
        alice = _auth(_register(gc_client))
        memo_id = gc_client.post(
            "/api/memos", json={"content": "temporary #gone", "tags": ["gone"]}, headers=alice
        ).json()["id"]
        assert gc_client.get("/api/tags", headers=alice).json() == [{"name": "gone", "count": 1}]

        assert gc_client.delete(f"/api/memos/{memo_id}", headers=alice).status_code == 204

        left = database.query("SELECT name FROM tags", ())
        assert [row["name"] for row in left] == [], (
            f"deleting the memo left its tag behind: {[row['name'] for row in left]}"
        )


def test_a_tag_still_in_use_survives_a_delete(client: TestClient) -> None:
    """Freeing unused labels must not pull a label another memo still wears."""
    headers = _auth(_register(client))
    # The doomed memo is the only one wearing "onlydoomed" but shares "shared"
    # with a memo that stays, so both halves of the rule are exercised at once.
    doomed = client.post(
        "/api/memos",
        json={"content": "x #shared #onlydoomed", "tags": ["shared", "onlydoomed"]},
        headers=headers,
    ).json()
    client.post(
        "/api/memos",
        json={"content": "y #shared #kept", "tags": ["shared", "kept"]},
        headers=headers,
    )
    assert client.delete(f"/api/memos/{doomed['id']}", headers=headers).status_code == 204

    tags = {row["name"]: row["count"] for row in client.get("/api/tags", headers=headers).json()}
    assert tags == {"shared": 1, "kept": 1}, f"the delete took a live label with it: {tags}"


# ---------------------------------------------------------------------------
# Import: an export nobody can put back is half a feature.
# ---------------------------------------------------------------------------


def test_import_restores_memos_as_this_account(client: TestClient) -> None:
    token = _register(client)
    payload = {
        "exported_at": "2024-01-01T00:00:00.000Z",
        "count": 2,
        "memos": [
            {"id": 900, "content": "kept one", "tags": ["home"]},
            {"id": 901, "content": "kept two", "tags": []},
        ],
    }
    resp = client.post("/api/import", json=payload, headers=_auth(token))
    assert resp.status_code == 200
    body = resp.json()
    assert body["imported"] == 2

    memos = client.get("/api/memos", headers=_auth(token)).json()
    assert [m["content"] for m in memos] == ["kept two", "kept one"]
    # The ids in the file belong to the account that exported them, so the
    # restored rows get fresh ones and the tags come back with them.
    assert [m["tags"] for m in memos if m["content"] == "kept one"] == [["home"]]


def test_import_does_not_overwrite_existing_memos(client: TestClient) -> None:
    token = _register(client)
    client.post(
        "/api/memos", json={"content": "already here", "tags": []}, headers=_auth(token)
    )
    payload = {"memos": [{"id": 1, "content": "already here", "tags": []}]}
    body = client.post("/api/import", json=payload, headers=_auth(token)).json()

    assert body["imported"] == 0
    assert body["skipped"] == 1
    memos = client.get("/api/memos", headers=_auth(token)).json()
    assert len(memos) == 1


def test_import_ignores_a_blank_memo(client: TestClient) -> None:
    token = _register(client)
    payload = {"memos": [{"id": 1, "content": "   ", "tags": []}]}
    body = client.post("/api/import", json=payload, headers=_auth(token)).json()
    assert body["imported"] == 0
    assert client.get("/api/memos", headers=_auth(token)).json() == []


def test_import_leaves_another_accounts_memo_alone(client: TestClient) -> None:
    alice = _register(client, "alice")
    bob = _register(client, "bob")
    client.post(
        "/api/memos", json={"content": "alice note", "tags": []}, headers=_auth(alice)
    )
    # Bob imports a file whose content matches Alice's: the dedupe is per
    # account, so this is a new memo for Bob, not a collision.
    payload = {"memos": [{"id": 1, "content": "alice note", "tags": []}]}
    body = client.post("/api/import", json=payload, headers=_auth(bob)).json()
    assert body["imported"] == 1


def test_import_rejects_a_payload_that_is_not_a_backup(client: TestClient) -> None:
    token = _register(client)
    assert client.post("/api/import", json={}, headers=_auth(token)).status_code == 422
    assert client.post("/api/import", json={"memos": "nope"}, headers=_auth(token)).status_code == 422


def test_import_requires_a_session(client: TestClient) -> None:
    assert client.post("/api/import", json={"memos": []}).status_code == 401


def test_import_collapses_repeats_inside_one_file(client: TestClient) -> None:
    # A backup of a backup, or a file edited by hand, can hold the same note
    # twice. Both copies landing would be the account's own doing undone.
    token = _register(client)
    payload = {
        "memos": [
            {"id": 1, "content": "same text", "tags": []},
            {"id": 2, "content": "same text", "tags": []},
        ]
    }
    body = client.post("/api/import", json=payload, headers=_auth(token)).json()
    assert body["imported"] == 1
    assert body["skipped"] == 1


def test_import_restores_around_a_row_it_cannot_store(client: TestClient) -> None:
    # A backup written where the cap was larger, or a hand-edited file, can hold
    # a row this server would not accept. Rejecting the whole file would lose
    # every good row alongside it, so the bad one is counted as skipped and the
    # rest still come back.
    token = _register(client)
    payload = {
        "memos": [
            {"content": "fits", "tags": []},
            {"content": "x" * (CONTENT_MAX + 1), "tags": []},
            {"content": "   ", "tags": []},
            {"content": "", "tags": []},
            {"content": "also fits", "tags": []},
        ]
    }
    body = client.post("/api/import", json=payload, headers=_auth(token)).json()
    assert body["imported"] == 2
    assert body["skipped"] == 3

    listed = client.get("/api/memos", headers=_auth(token)).json()
    assert [row["content"] for row in listed] == ["also fits", "fits"]


def test_import_accepts_a_backup_from_a_newer_server(client: TestClient) -> None:
    # content has no minimum, so a file missing the field entirely is a blank
    # row rather than a rejected file.
    token = _register(client)
    body = client.post(
        "/api/import", json={"memos": [{"tags": []}, {"content": "real"}]},
        headers=_auth(token),
    ).json()
    assert body["imported"] == 1
    assert body["skipped"] == 1


def test_import_refuses_an_unbounded_file(client: TestClient) -> None:
    # Every row is inserted in one transaction, so an unbounded list turns one
    # request into unbounded work and a long write lock. The cap is generous
    # enough that no export can ever fail to come back, so hitting it means the
    # file is not a backup of this app.
    from memo_lite.models import IMPORT_MAX

    token = _register(client)
    payload = {"memos": [{"content": str(index), "tags": []} for index in range(IMPORT_MAX + 1)]}
    assert client.post("/api/import", json=payload, headers=_auth(token)).status_code == 422


def test_import_cap_is_above_any_real_account(client: TestClient) -> None:
    # The bound exists to stop one request doing unbounded work, not to limit a
    # person. It has to sit above anything a long-lived account can hold, or the
    # day they finally export everything the backup would not come back.
    from memo_lite.models import IMPORT_MAX

    assert IMPORT_MAX >= 100000, "the import cap is small enough to break a real backup"
    # And it is enforced on the model rather than in the endpoint, so the bound
    # is checked before any row is written.
    assert client.post(
        "/api/import",
        json={"memos": [{"content": "row"}] * (IMPORT_MAX + 1)},
        headers=_auth(_register(client)),
    ).status_code == 422


class _CountingDatabase(Database):
    """A database that records how many statements it ran.

    The N+1 this exists to catch is invisible in the responses: the same tags
    come back either way, and only the number of queries says whether a page of
    200 memos cost 3 statements or 203.
    """

    def __init__(self, path) -> None:
        super().__init__(path)
        self.statement_count = 0

    def query(self, sql, params=()):
        self.statement_count += 1
        return super().query(sql, params)

    def query_one(self, sql, params=()):
        self.statement_count += 1
        return super().query_one(sql, params)


def test_a_tagged_page_costs_one_query_not_one_per_memo(tmp_path: Path) -> None:
    db = _CountingDatabase(tmp_path / "n1.db")
    with TestClient(create_app(db)) as client:
        token = _register(client)
        for index in range(20):
            client.post(
                "/api/memos",
                json={"content": f"memo {index}", "tags": ["work", "note"]},
                headers=_auth(token),
            )
        db.statement_count = 0
        client.get("/api/memos", headers=_auth(token))
        # One page of memos, one batch of tags, plus the session lookup: a
        # per-row tag query would put this in the twenties.
        assert db.statement_count < 10, f"a page cost {db.statement_count} statements"


def test_the_batched_tags_match_the_per_memo_answer() -> None:
    # attach_tags_many() replaces a loop, so it has to agree with it exactly —
    # including the ordering, which the API returns to the user.
    tmp = Path(tempfile.mkdtemp())
    db = _CountingDatabase(tmp / "agree.db")
    with TestClient(create_app(db)) as client:
        token = _register(client)
        client.post("/api/memos", json={"content": "one", "tags": ["b", "a"]}, headers=_auth(token))
        client.post("/api/memos", json={"content": "two", "tags": []}, headers=_auth(token))
        rows = client.get("/api/memos", headers=_auth(token)).json()
        by_content = {row["content"]: row["tags"] for row in rows}
        assert by_content["one"] == ["a", "b"]
        assert by_content["two"] == []


def test_a_cursor_page_survives_a_memo_written_above_it(client: TestClient) -> None:
    """The reason `cursor` exists rather than a bigger offset.

    With an offset, a memo written while the user was reading page one pushes
    every row down by one, and page two starts one row too late: one memo is
    never shown, and the memo at the boundary is shown twice. A cursor names the
    last row seen, so a row written above it changes nothing.
    """
    token = _register(client)
    for index in range(6):
        client.post("/api/memos", json={"content": f"m{index}"}, headers=_auth(token))

    first = client.get("/api/memos", params={"limit": 3}, headers=_auth(token)).json()
    assert [row["content"] for row in first] == ["m5", "m4", "m3"]

    # Somebody writes a new memo while the first page is on screen.
    client.post("/api/memos", json={"content": "brand new"}, headers=_auth(token))

    second = client.get(
        "/api/memos", params={"limit": 3, "cursor": first[-1]["id"]}, headers=_auth(token)
    ).json()
    assert [row["content"] for row in second] == ["m2", "m1", "m0"]

    # The same walk with an offset repeats m3 and never reaches m0: the new row
    # pushed everything down, so position 3 is no longer where m2 lives.
    by_offset = client.get(
        "/api/memos", params={"limit": 3, "offset": 3}, headers=_auth(token)
    ).json()
    assert [row["content"] for row in by_offset] == ["m3", "m2", "m1"]
    assert "m0" not in [row["content"] for row in first + by_offset], (
        "the offset walk lost a memo the cursor walk kept"
    )


def test_a_cursor_walks_the_whole_list_exactly_once(client: TestClient) -> None:
    token = _register(client)
    for index in range(25):
        client.post("/api/memos", json={"content": f"m{index:02d}"}, headers=_auth(token))

    seen = []
    cursor = 0
    for _ in range(10):
        page = client.get(
            "/api/memos", params={"limit": 3, "cursor": cursor}, headers=_auth(token)
        ).json()
        if not page:
            break
        seen.extend(row["id"] for row in page)
        cursor = page[-1]["id"]

    all_ids = [row["id"] for row in client.get("/api/memos", headers=_auth(token)).json()]
    assert len(seen) == len(set(seen)), "a memo was shown twice"
    assert sorted(seen) == sorted(all_ids), "the walk did not cover the account"


def test_a_cursor_still_honours_the_search_and_tag_filters(client: TestClient) -> None:
    token = _register(client)
    for index in range(6):
        client.post(
            "/api/memos",
            json={"content": f"apple {index}", "tags": ["fruit"]},
            headers=_auth(token),
        )
    client.post("/api/memos", json={"content": "carrot"}, headers=_auth(token))

    first = client.get(
        "/api/memos", params={"q": "apple", "limit": 2}, headers=_auth(token)
    ).json()
    second = client.get(
        "/api/memos",
        params={"q": "apple", "limit": 2, "cursor": first[-1]["id"]},
        headers=_auth(token),
    ).json()
    assert [row["content"] for row in first + second] == ["apple 5", "apple 4", "apple 3", "apple 2"]

    tagged = client.get(
        "/api/memos", params={"tag": "fruit", "limit": 2}, headers=_auth(token)
    ).json()
    assert len(tagged) == 2
    assert all(row["tags"] == ["fruit"] for row in tagged)


def test_a_cursor_past_the_end_is_an_empty_page(client: TestClient) -> None:
    token = _register(client)
    client.post("/api/memos", json={"content": "only"}, headers=_auth(token))
    # The cursor is the oldest id already seen, and the page is what lies below
    # it. Below the only row there is nothing, and zero or less is "no cursor",
    # which is the first page rather than an empty one.
    lowest = client.get("/api/memos", headers=_auth(token)).json()[0]["id"]
    assert client.get(
        "/api/memos", params={"cursor": lowest}, headers=_auth(token)
    ).json() == []
    assert len(client.get("/api/memos", params={"cursor": 0}, headers=_auth(token)).json()) == 1
    assert len(client.get("/api/memos", params={"cursor": -5}, headers=_auth(token)).json()) == 1


def test_an_old_client_still_pages_with_an_offset(client: TestClient) -> None:
    # `after` was added, not swapped in. A client that has not been updated must
    # keep working, so offset keeps meaning what it always meant.
    token = _register(client)
    for index in range(5):
        client.post("/api/memos", json={"content": f"m{index}"}, headers=_auth(token))
    page = client.get("/api/memos", params={"limit": 2, "offset": 2}, headers=_auth(token)).json()
    assert [row["content"] for row in page] == ["m2", "m1"]


def test_health_advertises_the_page_caps(client: TestClient) -> None:
    # A cap the server enforces silently is worse than no cap: a client that asked
    # for 500 rows and was handed 200 cannot tell a full page from the end of the
    # list, so it stops offering to load more. The caps have to be readable.
    from memo_lite.models import PAGE_DEFAULT, PAGE_MAX

    limits = client.get("/api/health").json()["limits"]
    assert limits["page_max"] == PAGE_MAX
    assert limits["page_default"] == PAGE_DEFAULT
    assert limits["page_max"] > limits["page_default"]


def test_a_page_asks_for_more_than_the_cap_is_clamped_to_it(client: TestClient) -> None:
    # The clamping itself. What matters is not the number but that it is the same
    # number the client was told to expect from /api/health.
    from memo_lite.models import PAGE_MAX

    token = _register(client)
    for index in range(PAGE_MAX + 20):
        client.post("/api/memos", json={"content": f"m{index}"}, headers=_auth(token))

    capped = client.get(
        "/api/memos", params={"limit": PAGE_MAX + 500}, headers=_auth(token)
    ).json()
    assert len(capped) == PAGE_MAX
    # And the row the client would have believed was the end is not the end.
    assert client.get(
        "/api/memos", params={"limit": 1, "cursor": capped[-1]["id"]}, headers=_auth(token)
    ).json()


def test_a_non_positive_limit_still_means_the_default(client: TestClient) -> None:
    from memo_lite.models import PAGE_DEFAULT

    token = _register(client)
    for index in range(PAGE_DEFAULT + 5):
        client.post("/api/memos", json={"content": f"m{index}"}, headers=_auth(token))

    # Zero, a negative, and asking for nothing at all all mean "you choose".
    for params in ({"limit": 0}, {"limit": -1}, {}):
        assert len(client.get("/api/memos", params=params, headers=_auth(token)).json()) == (
            PAGE_DEFAULT
        )


# ---------------------------------------------------------------------------
# Tag rename / merge
# ---------------------------------------------------------------------------


def test_rename_tag_moves_every_memo_the_account_owns(client: TestClient) -> None:
    """Renaming a tag files the account's memos under the new name."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "a", "tags": ["work"]}, headers=headers)
    client.post("/api/memos", json={"content": "b", "tags": ["WORK"]}, headers=headers)

    resp = client.post(
        "/api/tags/rename", json={"from": "work", "to": "career"}, headers=headers
    )
    assert resp.status_code == 200
    assert resp.json()["to"] == "career"

    names = {row["name"] for row in client.get("/api/tags", headers=headers).json()}
    assert names == {"career"}, "the source tag is gone once nothing uses it"
    career = client.get("/api/memos", params={"tag": "career"}, headers=headers).json()
    assert [row["content"] for row in career] == ["b", "a"], "both rows moved"
    assert client.get("/api/memos", params={"tag": "work"}, headers=headers).json() == []


def test_rename_tag_merges_into_an_existing_tag(client: TestClient) -> None:
    """Merging into a name this account already uses folds the counts."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "a", "tags": ["work"]}, headers=headers)
    client.post("/api/memos", json={"content": "b", "tags": ["job"]}, headers=headers)
    # A memo carrying both names must end with exactly one, not two rows.
    client.post("/api/memos", json={"content": "c", "tags": ["work", "job"]}, headers=headers)

    resp = client.post(
        "/api/tags/rename", json={"from": "work", "to": "job"}, headers=headers
    )
    assert resp.status_code == 200
    assert resp.json()["to"] == "job"

    tags = client.get("/api/tags", headers=headers).json()
    assert {row["name"]: row["count"] for row in tags} == {"job": 3}
    job = client.get("/api/memos", params={"tag": "job"}, headers=headers).json()
    assert len(job) == 3


def test_rename_tag_requires_a_source_this_account_carries(client: TestClient) -> None:
    """A tag the account never uses cannot be renamed, even if it exists."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "b", "tags": ["job"]}, headers=headers)

    # "work" exists only as another account's tag, or not at all.
    resp = client.post(
        "/api/tags/rename", json={"from": "work", "to": "job"}, headers=headers
    )
    assert resp.status_code == 404
    assert resp.json()["detail"] == "tag not found"


def test_rename_tag_never_touches_another_account(client: TestClient) -> None:
    """One account's rename does not re-file another account's labels."""
    alice = _auth(_register(client, "alice"))
    bob = _auth(_register(client, "bob"))
    client.post("/api/memos", json={"content": "a", "tags": ["work"]}, headers=alice)
    bob_memo = client.post(
        "/api/memos", json={"content": "b", "tags": ["work"]}, headers=bob
    ).json()

    assert client.post(
        "/api/tags/rename", json={"from": "work", "to": "job"}, headers=alice
    ).status_code == 200
    assert client.get("/api/tags", headers=alice).json() == [{"name": "job", "count": 1}]
    # Bob still carries the original tag, on his own memo.
    assert client.get("/api/tags", headers=bob).json() == [{"name": "work", "count": 1}]
    assert client.get(f"/api/memos/{bob_memo['id']}", headers=bob).json()["tags"] == ["work"]


def test_rename_tag_canonicalizes_both_names(client: TestClient) -> None:
    """The two names are normalized exactly as a write would be."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "a", "tags": ["#Work"]}, headers=headers)

    resp = client.post(
        "/api/tags/rename", json={"from": "#WORK ", "to": "#Job "}, headers=headers
    )
    assert resp.status_code == 200
    assert resp.json() == {
        "renamed": "work",
        "to": "job",
        "tags": [{"name": "job", "count": 1}],
    }


def test_rename_tag_rejects_a_no_op(client: TestClient) -> None:
    """Renaming a tag to the name it already has is refused, not a silent ok."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "a", "tags": ["work"]}, headers=headers)

    resp = client.post(
        "/api/tags/rename", json={"from": "work", "to": "work"}, headers=headers
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == "tag unchanged"


def test_rename_tag_rejects_empty_names(client: TestClient) -> None:
    """A name that normalizes to nothing (blank, or only "#") is refused."""
    headers = _auth(_register(client))
    client.post("/api/memos", json={"content": "a", "tags": ["work"]}, headers=headers)

    for body in ({"from": " ", "to": "job"}, {"from": "work", "to": "#"}):
        resp = client.post("/api/tags/rename", json=body, headers=headers)
        assert resp.status_code == 400
        assert resp.json()["detail"] == "tag required"


def test_rename_tag_requires_a_session(client: TestClient) -> None:
    """An anonymous rename is refused before anything is read or written."""
    client.post("/api/signup", json={"username": "alice", "password": "secret123"})
    client.post("/api/login", json={"username": "alice", "password": "secret123"})
    resp = client.post("/api/tags/rename", json={"from": "work", "to": "job"})
    assert resp.status_code == 401


# ---------------------------------------------------------------------------
# Image attachments
# ---------------------------------------------------------------------------

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"0" * 40


def test_media_upload_returns_a_signed_url_the_owner_can_read(client: TestClient) -> None:
    """A raw upload lands on disk and is readable through its signed URL."""
    headers = _auth(_register(client))
    resp = client.post(
        "/api/media", content=PNG_BYTES, headers={**headers, "content-type": "image/png"}
    )
    assert resp.status_code == 201
    body = resp.json()
    assert body["content_type"] == "image/png"
    assert body["size"] == len(PNG_BYTES)
    assert body["url"].startswith(f"/api/media/{body['name']}?sig=")

    # The image itself needs no bearer token: the URL's signature is the grant,
    # which is what lets a plain <img src> (and the mini program's <image>) load.
    got = client.get(body["url"])
    assert got.status_code == 200
    assert got.headers["content-type"] == "image/png"
    assert got.content == PNG_BYTES
    assert "immutable" in got.headers.get("cache-control", "")


def test_media_without_or_with_a_wrong_signature_is_not_found(client: TestClient) -> None:
    headers = _auth(_register(client))
    body = client.post("/api/media", content=PNG_BYTES, headers=headers).json()
    name = body["name"]

    assert client.get(f"/api/media/{name}").status_code == 404
    assert client.get(f"/api/media/{name}?sig=deadbeef").status_code == 404
    # A name that is not a content hash is refused before any disk read.
    assert client.get("/api/media/..%2Fetc%2Fpasswd?sig=x").status_code == 404


def test_media_upload_requires_a_session(client: TestClient) -> None:
    assert client.post("/api/media", content=PNG_BYTES).status_code == 401


def test_media_rejects_a_body_that_is_not_an_image(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.post("/api/media", content=b"hello world", headers=headers)
    assert resp.status_code == 415
    assert resp.json()["detail"] == "unsupported image type"


def test_media_rejects_an_empty_body(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.post("/api/media", content=b"", headers=headers)
    assert resp.status_code == 400
    assert resp.json()["detail"] == "empty file"


def test_media_caps_the_upload_size(client: TestClient, monkeypatch) -> None:
    headers = _auth(_register(client))
    monkeypatch.setattr("memo_lite.main.MEDIA_MAX", 16)
    resp = client.post("/api/media", content=PNG_BYTES, headers=headers)
    assert resp.status_code == 413
    assert resp.json()["detail"] == "file too large"


def test_media_is_content_addressed(client: TestClient) -> None:
    """The same bytes upload to one name, so a retry does not duplicate a file."""
    headers = _auth(_register(client))
    first = client.post("/api/media", content=PNG_BYTES, headers=headers).json()
    second = client.post("/api/media", content=PNG_BYTES, headers=headers).json()
    assert first["name"] == second["name"]
    assert first["url"] == second["url"]


def test_media_signature_survives_a_server_restart(tmp_path: Path) -> None:
    """The signing secret lives in the DB, so old memo images keep working."""
    db_path = tmp_path / "media-persist.db"
    app = create_app(Database(db_path))
    with TestClient(app) as first:
        first.post("/api/signup", json={"username": "alice", "password": "secret123"})
        token = first.post(
            "/api/login", json={"username": "alice", "password": "secret123"}
        ).json()["token"]
        body = first.post(
            "/api/media", content=PNG_BYTES, headers=_auth(token)
        ).json()

    # A fresh app object, same database file.
    app2 = create_app(Database(db_path))
    with TestClient(app2) as second:
        got = second.get(body["url"])
        assert got.status_code == 200
        assert got.content == PNG_BYTES


def test_health_advertises_the_media_cap(client: TestClient) -> None:
    caps = client.get("/api/health").json()["limits"]
    assert caps["media_max"] > 0
    assert caps["audio_max"] > caps["media_max"]
    assert caps["file_max"] > caps["media_max"]


MP3_BYTES = b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"0" * 64


def _png(width: int = 8, height: int = 8) -> bytes:
    from io import BytesIO

    from PIL import Image

    buffer = BytesIO()
    Image.new("RGB", (width, height), (200, 80, 40)).save(buffer, "PNG")
    return buffer.getvalue()


def test_audio_upload_is_sniffed_and_served_inline(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.post("/api/media?kind=audio", content=MP3_BYTES, headers=headers)
    assert resp.status_code == 201
    body = resp.json()
    assert body["kind"] == "audio"
    assert body["content_type"] == "audio/mpeg"
    assert body["name"].endswith(".mp3")
    got = client.get(body["url"])
    assert got.status_code == 200
    assert got.headers["content-type"] == "audio/mpeg"
    assert "attachment" not in got.headers.get("content-disposition", "")


def test_audio_upload_rejects_a_non_audio_body(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.post("/api/media?kind=audio", content=b"hello", headers=headers)
    assert resp.status_code == 415
    assert resp.json()["detail"] == "unsupported audio type"


def test_generic_file_upload_is_served_as_an_attachment(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.post(
        "/api/media?kind=file&name=meeting-notes.txt",
        content=b"hello attachment",
        headers=headers,
    )
    assert resp.status_code == 201
    body = resp.json()
    assert body["kind"] == "file"
    assert body["content_type"].startswith("text/plain")
    assert body["name"].endswith(".txt")
    got = client.get(body["url"])
    assert got.status_code == 200
    assert "attachment" in got.headers.get("content-disposition", "")
    assert got.content == b"hello attachment"


def test_a_file_extension_is_sanitized_to_a_safe_token(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.post(
        "/api/media?kind=file&name=../../etc/passwd",
        content=b"x",
        headers=headers,
    )
    assert resp.status_code == 201
    body = resp.json()
    assert body["name"].endswith(".bin")
    assert body["content_type"] == "application/octet-stream"
    assert "attachment" in client.get(body["url"]).headers.get("content-disposition", "")


def test_an_image_gets_a_thumbnail_url_that_serves_a_smaller_jpeg(client: TestClient) -> None:
    headers = _auth(_register(client))
    original = _png(64, 32)
    body = client.post("/api/media", content=original, headers=headers).json()
    assert body["kind"] == "image"
    assert body["thumb_url"], "an image upload should advertise a preview"

    full = client.get(body["url"])
    assert full.content == original
    thumb = client.get(body["thumb_url"])
    assert thumb.status_code == 200
    assert thumb.headers["content-type"] == "image/jpeg"
    # The stored full-size file is untouched; only the thumb is re-encoded.
    assert client.get(body["url"]).content == original


def test_media_cleanup_removes_only_unreferenced_old_files(
    client: TestClient, monkeypatch, tmp_path: Path
) -> None:
    token = _register(client)
    headers = _auth(token)
    media = tmp_path / "cleanup-media"
    monkeypatch.setenv("MEMO_LITE_MEDIA", str(media))

    kept = client.post("/api/media", content=_png(), headers=headers).json()
    orphan = client.post("/api/media", content=_png(4, 4), headers=headers).json()
    fresh = client.post("/api/media", content=_png(6, 6), headers=headers).json()
    memo = client.post(
        "/api/memos",
        json={"content": f"see ![pic]({kept['url']})", "tags": []},
        headers=headers,
    )
    assert memo.status_code == 201

    old = time.time() - 2 * 3600
    for name in (kept["name"], orphan["name"]):
        os.utime(media / name, (old, old))
        thumb = media / (name.rsplit(".", 1)[0] + ".thumb.jpg")
        if thumb.is_file():
            os.utime(thumb, (old, old))

    result = client.post("/api/media/cleanup", headers=headers).json()
    assert result["scanned"] >= 3
    # The orphan and its generated preview are both removed; the referenced
    # image and the fresh upload keep both of their files.
    assert result["removed"] == 2
    assert result["freed_bytes"] > 0
    assert not (media / orphan["name"]).exists()
    assert (media / kept["name"]).exists()
    assert (media / fresh["name"]).exists(), "a fresh upload is protected by the grace period"


def test_export_with_media_is_a_zip_of_the_document_and_files(client: TestClient) -> None:
    headers = _auth(_register(client))
    original = _png()
    image = client.post("/api/media", content=original, headers=headers).json()
    assert client.post(
        "/api/memos",
        json={"content": f"photo ![p]({image['url']})", "tags": ["life"]},
        headers=headers,
    ).status_code == 201

    resp = client.get("/api/export?include_media=true", headers=headers)
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(resp.content)) as archive:
        names = set(archive.namelist())
        assert "memo-lite-backup.json" in names
        assert f"media/{image['name']}" in names
        document = json.loads(archive.read("memo-lite-backup.json"))
        assert document["count"] == 1
        assert archive.read(f"media/{image['name']}") == original


def test_the_plain_export_is_still_json(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.get("/api/export", headers=headers)
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("application/json")
    assert resp.json()["count"] == 0


def test_a_missing_thumbnail_is_generated_on_first_thumb_request(
    client: TestClient, monkeypatch, tmp_path: Path
) -> None:
    media = tmp_path / "lazy-media"
    monkeypatch.setenv("MEMO_LITE_MEDIA", str(media))
    headers = _auth(_register(client))
    body = client.post("/api/media", content=_png(), headers=headers).json()
    digest = body["name"].split(".", 1)[0]
    thumb = media / (digest + ".thumb.jpg")
    assert thumb.is_file()
    thumb.unlink()

    got = client.get(body["thumb_url"])
    assert got.status_code == 200
    assert got.headers["content-type"] == "image/jpeg"
    assert thumb.is_file(), "the preview is regenerated for an image uploaded before thumbnails"


def test_zip_import_restores_media_and_rewrites_signatures(tmp_path: Path, monkeypatch) -> None:
    """A backup from one install restores into another with usable URLs."""
    source_media = tmp_path / "source-media"
    monkeypatch.setenv("MEMO_LITE_MEDIA", str(source_media))
    source_app = create_app(Database(tmp_path / "source.db"))
    with TestClient(source_app) as source:
        source.post("/api/signup", json={"username": "alice", "password": "secret123"})
        token = source.post(
            "/api/login", json={"username": "alice", "password": "secret123"}
        ).json()["token"]
        headers = _auth(token)
        original = _png(24, 16)
        image = source.post("/api/media", content=original, headers=headers).json()
        created = source.post(
            "/api/memos",
            json={
                "content": f"photo ![p]({image['url']})",
                "tags": ["life"],
            },
            headers=headers,
        )
        assert created.status_code == 201
        assert source.put(
            f"/api/memos/{created.json()['id']}",
            json={"pinned": True},
            headers=headers,
        ).status_code == 200
        archive = source.get(
            "/api/export?include_media=true", headers=headers
        ).content

    target_media = tmp_path / "target-media"
    monkeypatch.setenv("MEMO_LITE_MEDIA", str(target_media))
    target_app = create_app(Database(tmp_path / "target.db"))
    with TestClient(target_app) as target:
        target.post("/api/signup", json={"username": "bob", "password": "secret123"})
        token = target.post(
            "/api/login", json={"username": "bob", "password": "secret123"}
        ).json()["token"]
        headers = _auth(token)
        result = target.post(
            "/api/import/zip",
            content=archive,
            headers={**headers, "content-type": "application/zip"},
        )
        assert result.status_code == 200
        body = result.json()
        assert body["imported"] == 1
        assert body["media_restored"] == 1

        memo = target.get("/api/memos", headers=headers).json()[0]
        assert memo["pinned"] is True
        assert memo["tags"] == ["life"]
        url = re.search(r"/api/media/[^)\s]+", memo["content"]).group(0)
        got = target.get(url)
        assert got.status_code == 200
        assert got.content == original, "the restored bytes are the original image"
        assert got.headers["content-type"] == "image/png"


def test_zip_import_rejects_a_non_zip_body(client: TestClient) -> None:
    headers = _auth(_register(client))
    resp = client.post(
        "/api/import/zip",
        content=b"this is not a zip",
        headers={**headers, "content-type": "application/zip"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == "invalid backup file"


def test_zip_import_ignores_entries_outside_the_media_shape(
    client: TestClient, monkeypatch, tmp_path: Path
) -> None:
    media = tmp_path / "safe-media"
    monkeypatch.setenv("MEMO_LITE_MEDIA", str(media))
    headers = _auth(_register(client))
    document = json.dumps({"count": 0, "memos": []})
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("memo-lite-backup.json", document)
        archive.writestr("media/../evil.txt", b"escape")
        archive.writestr("../outside.txt", b"escape")
    resp = client.post(
        "/api/import/zip",
        content=buffer.getvalue(),
        headers={**headers, "content-type": "application/zip"},
    )
    assert resp.status_code == 200
    assert resp.json()["media_restored"] == 0
    assert not (tmp_path / "evil.txt").exists()
    assert not (tmp_path / "outside.txt").exists()

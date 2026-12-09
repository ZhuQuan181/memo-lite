"""Login rate limiting: failed guesses must be throttled, correct ones must not lock out."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from memo_lite.auth import LoginRateLimiter
from memo_lite.db import Database
from memo_lite.main import create_app
from memo_lite.models import LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_SECONDS


@pytest.fixture
def client() -> TestClient:
    tmp = Path(tempfile.mkdtemp())
    app = create_app(Database(tmp / "test.db"))
    with TestClient(app) as test_client:
        yield test_client


def _signup(client: TestClient, username: str = "alice", password: str = "secret123") -> None:
    assert client.post(
        "/api/signup", json={"username": username, "password": password}
    ).status_code == 201


# --- the limiter object itself, with an injected clock ----------------------


def test_a_limiter_blocks_after_too_many_failures() -> None:
    now = [0.0]
    limiter = LoginRateLimiter(max_attempts=3, window_seconds=100, clock=lambda: now[0])
    key = "alice|1.2.3.4"
    assert limiter.retry_after(key) == 0
    limiter.record_failure(key)
    limiter.record_failure(key)
    assert limiter.retry_after(key) == 0
    # The third failure trips it.
    limiter.record_failure(key)
    assert limiter.retry_after(key) > 0


def test_the_block_lifts_once_the_window_passes() -> None:
    now = [0.0]
    limiter = LoginRateLimiter(max_attempts=2, window_seconds=100, clock=lambda: now[0])
    key = "alice|host"
    limiter.record_failure(key)
    now[0] = 50
    limiter.record_failure(key)
    assert limiter.retry_after(key) > 0
    # Move past the window: the oldest failure has aged out, so the key frees up.
    now[0] = 200
    assert limiter.retry_after(key) == 0


def test_a_reset_clears_the_counter() -> None:
    now = [0.0]
    limiter = LoginRateLimiter(max_attempts=1, window_seconds=100, clock=lambda: now[0])
    key = "alice|host"
    limiter.record_failure(key)
    assert limiter.retry_after(key) > 0
    limiter.reset(key)
    assert limiter.retry_after(key) == 0


def test_usernames_are_throttled_independently() -> None:
    limiter = LoginRateLimiter(max_attempts=1, window_seconds=100)
    limiter.record_failure("alice|host")
    # A different username on the same host is a separate key and stays free.
    assert limiter.retry_after("bob|host") == 0


# --- the endpoint ------------------------------------------------------------


def test_health_advertises_the_login_limits(client: TestClient) -> None:
    body = client.get("/api/health").json()
    assert body["login_max_attempts"] == LOGIN_MAX_ATTEMPTS
    assert body["login_window_seconds"] == LOGIN_WINDOW_SECONDS


def test_repeated_failures_are_throttled_and_admit_retry_after(client: TestClient) -> None:
    _signup(client)
    # The first LOGIN_MAX_ATTEMPTS failures all return 401; the next one is 429.
    for _ in range(LOGIN_MAX_ATTEMPTS):
        resp = client.post("/api/login", json={"username": "alice", "password": "wrong"})
        assert resp.status_code == 401
    resp = client.post("/api/login", json={"username": "alice", "password": "wrong"})
    assert resp.status_code == 429
    assert resp.json()["detail"] == "too many login attempts"
    assert int(resp.headers["Retry-After"]) > 0


def test_a_correct_password_is_never_throttled(client: TestClient) -> None:
    _signup(client)
    # Even after blowing the attempt budget on a wrong password, a right one
    # still gets in — the throttle records failures, it does not lock the account.
    for _ in range(LOGIN_MAX_ATTEMPTS):
        client.post("/api/login", json={"username": "alice", "password": "wrong"})
    resp = client.post("/api/login", json={"username": "alice", "password": "secret123"})
    assert resp.status_code == 200
    assert resp.json()["token"]


def test_a_success_clears_the_counter(client: TestClient) -> None:
    _signup(client)
    # Fail once, succeed, then fail LOGIN_MAX_ATTEMPTS times again: the earlier
    # failure must not have counted toward a new block.
    client.post("/api/login", json={"username": "alice", "password": "wrong"})
    client.post("/api/login", json={"username": "alice", "password": "secret123"})
    for _ in range(LOGIN_MAX_ATTEMPTS):
        assert client.post(
            "/api/login", json={"username": "alice", "password": "wrong"}
        ).status_code == 401
    # The reset wiped the earlier failure, so the fresh run is only now hitting
    # the ceiling — the next attempt is the first blocked one (429), proving the
    # earlier failure did not push it over sooner.
    resp = client.post("/api/login", json={"username": "alice", "password": "wrong"})
    assert resp.status_code == 429


def test_usernames_are_throttled_separately_at_the_endpoint(client: TestClient) -> None:
    _signup(client, "alice")
    _signup(client, "bob")
    for _ in range(LOGIN_MAX_ATTEMPTS):
        client.post("/api/login", json={"username": "alice", "password": "wrong"})
    # Bob's attempts are a different key and still get 401, not 429.
    resp = client.post("/api/login", json={"username": "bob", "password": "wrong"})
    assert resp.status_code == 401

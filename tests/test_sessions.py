"""Session store behaviour: tokens must not accumulate without limit."""

from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from memo_lite.auth import SessionStore


def test_a_token_resolves_to_its_owner() -> None:
    store = SessionStore()
    token = store.create(7)
    assert store.resolve(token) == 7
    assert store.resolve(None) is None
    assert store.resolve("not-a-token") is None


def test_revoke_forgets_a_token() -> None:
    store = SessionStore()
    token = store.create(7)
    store.revoke(token)
    assert store.resolve(token) is None


def test_an_expired_token_is_refused() -> None:
    store = SessionStore(ttl_seconds=-1)
    token = store.create(7)
    assert store.resolve(token) is None


def test_signing_in_without_ending_it_does_not_grow_forever() -> None:
    # A client that signs in and never comes back mints a token per attempt and
    # never presents it for revocation. Unbounded, that is a memory leak anyone
    # can drive from /api/login.
    store = SessionStore()
    store.MAX_TOKENS = 50
    for index in range(500):
        store.create(index)
    assert store.count() <= 50, "the store grew past its ceiling"


def test_the_most_recent_session_survives_the_ceiling() -> None:
    # Eviction has to be fair: the person who just signed in must not be the one
    # dropped to make room.
    store = SessionStore()
    store.MAX_TOKENS = 10
    old = [store.create(index) for index in range(10)]
    newest = store.create(99)
    assert store.resolve(newest) == 99
    assert store.resolve(old[0]) is None, "the newest token evicted an old one"


def test_expired_tokens_are_dropped_before_live_ones() -> None:
    # Dead entries are already worthless, so they go first and a live session is
    # only ever at risk once there is nothing left to reclaim.
    store = SessionStore(ttl_seconds=3600)
    store.MAX_TOKENS = 6
    live = store.create(1)
    dead = [store.create(index) for index in range(5)]
    now = time.time()
    for token in dead:
        store._tokens[token] = (store._tokens[token][0], now - 1)

    # Enough new sessions to push past the ceiling, but not so many that a live
    # token has to be sacrificed to make room.
    for index in range(100, 103):
        store.create(index)

    assert store.resolve(live) == 1, "a live token was evicted while dead ones were kept"
    for token in dead:
        assert store.resolve(token) is None

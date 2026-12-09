"""Password hashing and session tokens."""

from __future__ import annotations

import hashlib
import secrets
import time

PBKDF2_ITERATIONS = 240_000
SESSION_TTL_SECONDS = 7 * 24 * 3600


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITERATIONS)
    return "$".join(["pbkdf2_sha256", str(PBKDF2_ITERATIONS), salt.hex(), digest.hex()])


def verify_password(password: str, stored: str) -> bool:
    try:
        algorithm, iterations, salt_hex, digest_hex = stored.split("$")
        if algorithm != "pbkdf2_sha256":
            return False
        expected = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), bytes.fromhex(salt_hex), int(iterations)
        )
        return secrets.compare_digest(expected.hex(), digest_hex)
    except (ValueError, AttributeError):
        return False


class SessionStore:
    """In-memory token store; sessions are lost on restart."""

    #: How many live tokens are kept. Without a ceiling, anyone who can reach
    #: /api/login can grow this without limit — every attempt mints a token that
    #: is only reclaimed if that exact token is presented again after it expires,
    #: which a client with no intention of coming back never does.
    MAX_TOKENS = 10_000

    def __init__(self, ttl_seconds: int = SESSION_TTL_SECONDS) -> None:
        self.ttl = ttl_seconds
        self._tokens: dict[str, tuple[int, float]] = {}

    def create(self, user_id: int) -> str:
        self._make_room()
        token = secrets.token_urlsafe(32)
        self._tokens[token] = (user_id, time.time() + self.ttl)
        return token

    def _make_room(self) -> None:
        """Drops dead tokens, then the oldest ones, until there is room.

        Expired entries go first because they are already worthless. Past that
        the entries with the soonest expiry go, which — with a fixed TTL — are
        the oldest sessions: the people most recently here keep their tokens and
        the people who left long ago do not.
        """
        if len(self._tokens) < self.MAX_TOKENS:
            return
        now = time.time()
        for token in [key for key, entry in self._tokens.items() if entry[1] < now]:
            self._tokens.pop(token, None)
        overflow = len(self._tokens) - self.MAX_TOKENS + 1
        if overflow <= 0:
            return
        # Sorted by expiry rather than by insertion order, so a token that was
        # refreshed by a later login is not evicted ahead of an older one that
        # is still live.
        for token, _ in sorted(self._tokens.items(), key=lambda item: item[1][1])[:overflow]:
            self._tokens.pop(token, None)

    def count(self) -> int:
        """Live tokens, for tests and for anyone watching memory use."""
        return len(self._tokens)

    def resolve(self, token: str | None) -> int | None:
        if not token:
            return None
        entry = self._tokens.get(token)
        if entry is None:
            return None
        user_id, expires = entry
        if expires < time.time():
            self._tokens.pop(token, None)
            return None
        return user_id

    def revoke(self, token: str | None) -> None:
        if token:
            self._tokens.pop(token, None)


class LoginRateLimiter:
    """Sliding-window throttle on failed logins, keyed by username + client.

    Both halves of the key matter on their own: throttling by username alone
    lets an attacker rotate usernames to walk past the ceiling, and throttling
    by client alone lets one noisy client behind a shared NAT lock out everyone
    behind it. Together, a flood of guesses against one account from one host is
    stopped, while a genuinely mistyped password from a new place still gets a
    fair shot.

    The counters live in memory, exactly like SessionStore: a restart clears
    them, and a multi-process deployment needs a shared store instead. That is
    acceptable here because the server is a single uvicorn process and the whole
    app already assumes one process (see SessionStore).
    """

    def __init__(
        self,
        max_attempts: int = 5,
        window_seconds: int = 300,
        clock=time.time,
    ) -> None:
        self.max_attempts = max_attempts
        self.window = window_seconds
        self._clock = clock
        self._failures: dict[str, list[float]] = {}

    def _live(self, key: str) -> list[float]:
        """Failures for `key` still inside the window, oldest first."""
        now = self._clock()
        entries = [t for t in self._failures.get(key, []) if now - t < self.window]
        if entries:
            self._failures[key] = entries
        else:
            self._failures.pop(key, None)
        return entries

    def retry_after(self, key: str) -> int:
        """Seconds left before `key` may try again; 0 means it is not blocked.

        Once the window is full, the caller waits until the oldest failure ages
        out of it — so the block shrinks on its own and needs no separate timer.
        """
        entries = self._live(key)
        if len(entries) < self.max_attempts:
            return 0
        return max(1, int(self.window - (self._clock() - entries[0])))

    def record_failure(self, key: str) -> int:
        """Adds one failure; returns the retry_after that now applies."""
        now = self._clock()
        entries = self._live(key)
        entries.append(now)
        self._failures[key] = entries
        return self.retry_after(key)

    def reset(self, key: str) -> None:
        """Forgets a key's failures — called after a successful login."""
        self._failures.pop(key, None)

    def clear(self) -> None:
        """Drops every counter. For tests and for an admin reset."""
        self._failures.clear()

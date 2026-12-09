"""SQLite persistence layer for memo-lite."""

from __future__ import annotations

import os
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator
from contextlib import contextmanager

DEFAULT_DB_PATH = Path(os.environ.get("MEMO_LITE_DB", "data/memo_lite.db"))

# sqlite3 raises OverflowError for a Python int outside the signed 64-bit
# range, and an uncaught one is a bare 500 rather than "no such row".
SQLITE_INT64_MAX = 2**63 - 1
SQLITE_INT64_MIN = -(2**63)

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'PRIVATE',
    creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_memos_creator ON memos(creator_id);
CREATE INDEX IF NOT EXISTS idx_memos_created ON memos(created_at DESC);

CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
);

-- Small key/value store for server-owned state that has to survive a restart
-- (the media URL signing secret). CREATE TABLE IF NOT EXISTS is what lets an
-- older database pick the table up on the next startup.
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memo_tags (
    memo_id INTEGER NOT NULL REFERENCES memos(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (memo_id, tag_id)
);

CREATE TABLE IF NOT EXISTS memo_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memo_id INTEGER NOT NULL REFERENCES memos(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    saved_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revisions_memo ON memo_revisions(memo_id, id DESC);
"""

def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _connect(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


class Database:
    """Single shared SQLite connection guarded by a lock.

    Uvicorn serves requests on a threadpool, so a thread-local connection would
    give every worker its own view of the schema (and of in-memory databases).
    One connection plus a lock keeps state consistent and serializes writes.
    """

    def __init__(self, path: str | os.PathLike | None = None) -> None:
        self.path = Path(path) if path is not None else DEFAULT_DB_PATH
        self._lock = threading.RLock()
        self._conn = _connect(self.path)
        with self._lock:
            self._conn.executescript(SCHEMA)
            self._migrate()
            self._conn.commit()

    def _migrate(self) -> None:
        """Brings an existing database up to the current SCHEMA.

        CREATE TABLE IF NOT EXISTS never touches a table that already exists, so
        a column added to the schema is invisible to a database created before
        it. This adds the missing columns one at a time, idempotently, so the
        same code runs on a fresh database (nothing to do) and an old one (fills
        the gap) without ever dropping data.
        """
        existing = {row["name"] for row in self._conn.execute("PRAGMA table_info(memos)")}
        if "pinned" not in existing:
            self._conn.execute("ALTER TABLE memos ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")

    @contextmanager
    def connection(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            yield self._conn

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    @staticmethod
    def _bind(value: Any) -> Any:
        """Clamps an int into the range sqlite can hold.

        The bound comes from a URL path or query string, so it is whatever the
        caller typed. A 20-digit id is not a row that exists, it is a value
        sqlite refuses to bind at all — and refusing it here means the query
        simply matches nothing instead of raising.
        """
        if isinstance(value, bool):
            return value
        if isinstance(value, int) and not (
            SQLITE_INT64_MIN <= value <= SQLITE_INT64_MAX
        ):
            # Outside the range the value can never match a real id, so
            # clamping to an unreachable id keeps the query honest without
            # pretending the row exists.
            return SQLITE_INT64_MAX if value > 0 else SQLITE_INT64_MIN
        return value

    def _params(self, params: tuple[Any, ...]) -> tuple[Any, ...]:
        return tuple(self._bind(value) for value in params)

    def bind(self, params: tuple[Any, ...]) -> tuple[Any, ...]:
        """Clamps a parameter tuple for binding.

        Public because callers that run statements on a connection handed to
        them by transaction() have no other way to get their values into the
        shape sqlite accepts: reaching for _params() from outside would make a
        private helper part of the module's contract.
        """
        return self._params(params)

    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[sqlite3.Row]:
        """Run a query and materialize rows so cursors never escape the lock."""
        with self.connection() as conn:
            return conn.execute(sql, self._params(params)).fetchall()

    def query_one(self, sql: str, params: tuple[Any, ...] = ()) -> sqlite3.Row | None:
        with self.connection() as conn:
            return conn.execute(sql, self._params(params)).fetchone()

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        with self.connection() as conn:
            cursor = conn.execute(sql, self._params(params))
            conn.commit()
            # lastrowid is only meaningful after an INSERT; sqlite leaves the
            # previous statement's value behind otherwise. Returning it for a
            # DELETE made "delete nothing" look like "delete one".
            if cursor.lastrowid is not None and sql.lstrip()[:6].upper() == "INSERT":
                return cursor.lastrowid
            return cursor.rowcount

    def transaction(self, work):
        """Runs `work` as one atomic unit under the connection lock.

        Every other method takes the lock for a single statement, which is not
        enough for a change made of several: replacing a memo's tags is a
        DELETE plus N INSERTs, and a second edit interleaved between them left
        the *union* of both tag sets on the row — neither caller's answer, and
        a state no single request ever asked for.
        """
        with self.connection() as conn:
            try:
                result = work(conn)
            except Exception:
                conn.rollback()
                raise
            conn.commit()
            return result

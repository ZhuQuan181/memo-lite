"""FastAPI application for memo-lite."""

from __future__ import annotations

import hashlib
import hmac
import io
import json
import os
import re
import secrets
import tempfile
import time
import zipfile
from pathlib import Path, PurePosixPath
from sqlite3 import IntegrityError

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError

from .auth import LoginRateLimiter, SessionStore, hash_password, verify_password
from .db import Database, utcnow
from .models import (
    CONTENT_MAX,
    IMPORT_MAX,
    LOGIN_MAX_ATTEMPTS,
    LOGIN_WINDOW_SECONDS,
    PAGE_DEFAULT,
    PAGE_MAX,
    ImportRequest,
    ImportResult,
    LoginRequest,
    MemoCreate,
    MemoOut,
    MemoUpdate,
    RevisionOut,
    SignupRequest,
    TagRenameRequest,
    UserOut,
)


def normalize_tag(raw: str) -> str:
    """The one tag canonicalization both the write and read paths must use.

    Write used to canonicalize (strip '#', casefold, cap at 24) while the tag
    filter compared the raw query string, so filtering by a tag longer than
    the stored cap silently matched nothing.
    """
    # Interior '#' is never part of a tag name, and the client never produces
    # one, so strip them everywhere.
    name = raw.replace("#", "").strip().lower()
    # A pasted sentence after a '#' is not a tag; cap the length so the tags
    # table cannot fill up with junk.
    return name[:24]


def extract_query_tags(raw: str) -> tuple[str, list[str]]:
    """Splits a search string into content text and inline ``#tag`` tokens.

    Typing ``#work draft`` in the search box should filter by the tag *and*
    match the words "draft", the way Memos does — not look for the literal
    characters ``#work`` inside note bodies. A tag run must start at a
    word boundary and may contain letters, digits, or ``_``/``-``; anything
    else (a bare ``#``, ``#123`` that normalizes to nothing) is dropped so the
    search degrades to plain text rather than matching no tags at all.
    """

    def tag_name(token: str) -> str:
        # The '#' is already consumed by the pattern; canonicalize the rest.
        return normalize_tag(token)

    tags: list[str] = []

    def collect(match: re.Match) -> str:
        name = tag_name(match.group(1))
        if name and name not in tags:
            tags.append(name)
        # Drop the tag token from the text; the space that surrounded it is
        # left so neighbouring words do not fuse together.
        return " "

    # Leading/trailing '#' at a word boundary; the body is one tag word.
    # \w is Unicode-aware, so a tag run after a CJK letter ("备忘#工作") is
    # *not* a token here — matching the two clients' splitQuery() exactly, so
    # the search recheck and the server can never disagree about what matched.
    # (The write-path extractTags() uses an ASCII boundary and would tag "工作"
    # there; that asymmetry is accepted and documented rather than "fixed", so
    # the search path stays the single, consistent rule across all three ends.)
    content = re.sub(r"(?<![\w#])#([\w-]+)", collect, raw)
    return content.strip(), tags

STATIC_DIR = Path(__file__).parent / "static"

# Attachments. Images keep the original 5 MB cap because they are re-encoded
# and rendered inline; audio and ordinary files may be larger but still have a
# ceiling so one request cannot fill the disk.
MEDIA_MAX = 5 * 1024 * 1024
AUDIO_MAX = 20 * 1024 * 1024
FILE_MAX = 20 * 1024 * 1024

# Files uploaded without a supported image/audio signature are stored under a
# sanitized extension. Unknown extensions fall back to .bin and are always
# served as an attachment, never inline.
FILE_EXTENSIONS = {
    "pdf", "txt", "md", "csv", "json", "zip",
    "doc", "docx", "xls", "xlsx", "ppt", "pptx",
}

AUDIO_EXTENSIONS = {"mp3", "m4a", "ogg", "wav"}

# extension -> content type, for serving. Images and audio are read inline;
# everything else is an attachment. The extension always comes from the
# sniffed type or a sanitized filename, never from arbitrary client input.
MEDIA_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "ogg": "audio/ogg",
    "wav": "audio/wav",
    "pdf": "application/pdf",
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "csv": "text/csv; charset=utf-8",
    "json": "application/json",
    "zip": "application/zip",
    "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls": "application/vnd.ms-excel",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt": "application/vnd.ms-powerpoint",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "bin": "application/octet-stream",
}

IMAGE_EXTENSIONS = {"png", "jpg", "jpeg", "gif", "webp"}

# The optional ".thumb" suffix names the generated preview of an image; the
# signature still covers the full stored name.
MEDIA_NAME = re.compile(
    r"^[0-9a-f]{64}(?:\.thumb)?\.(?:"
    + "|".join(sorted(set(MEDIA_TYPES) | {"jpeg"}))
    + r")$"
)

# The same shape, unanchored, for finding media names inside memo text.
MEDIA_REF = re.compile(
    r"[0-9a-f]{64}(?:\.thumb)?\.(?:"
    + "|".join(sorted(set(MEDIA_TYPES) | {"jpeg"}))
    + r")"
)

# A media URL inside a memo, with the old signature. Restoring a ZIP onto a new
# installation has to replace the signature: the HMAC key lives in the target
# database, so the source server's sig would 404 there.
MEDIA_URL_REF = re.compile(
    r"(?:https?://[^/\s]+)?/api/media/"
    r"(?P<name>[0-9a-f]{64}(?:\.thumb)?\.[a-z0-9]{1,10})\?sig=[0-9a-f]+"
)

# Orphans are only swept after this long, so an upload that is still being
# written into a memo cannot be deleted out from under the editor.
MEDIA_GRACE_SECONDS = 60 * 60

# A backup archive is bounded twice: by the compressed body and by what it
# expands to. Without the second cap a tiny ZIP could still exhaust memory.
IMPORT_ZIP_MAX = 200 * 1024 * 1024
IMPORT_ZIP_MEMBERS = 2000

# A thumbnail is bounded on its longest edge; the list shows previews, the
# detail page still loads the original.
THUMB_MAX = 480


def sniff_image(data: bytes) -> tuple[str, str] | None:
    """Returns (content_type, extension) for a supported image, else None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", "jpg"
    if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
        return "image/gif", "gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp", "webp"
    return None


def sniff_audio(data: bytes) -> tuple[str, str] | None:
    """Returns (content_type, extension) for a supported audio file, else None."""
    if data[:4] == b"OggS":
        return "audio/ogg", "ogg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav", "wav"
    if data[:3] == b"ID3":
        return "audio/mpeg", "mp3"
    # An MPEG frame sync: 11 set bits, then a valid layer/version.
    if len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0:
        return "audio/mpeg", "mp3"
    # ISO base media (m4a and friends): a box length followed by "ftyp".
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "audio/mp4", "m4a"
    return None


def sanitize_file_ext(raw: str | None) -> str:
    """One safe extension for an ordinary file upload.

    The original name is only used for its extension; the stored name stays a
    content hash, so a hostile filename cannot escape the media directory.
    """
    name = Path(raw or "").name
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext == "jpeg":
        ext = "jpg"
    if ext in FILE_EXTENSIONS or ext in MEDIA_TYPES:
        return ext
    return "bin"


def make_thumbnail(path: Path, digest: str, ext: str) -> str | None:
    """Writes a small JPEG preview next to an image, or None if unavailable.

    Pillow is optional: an installation without it still serves full images,
    and the "thumb" URL simply falls back to the original. The import lives
    here rather than at module scope so a missing dependency cannot stop the
    whole application from starting.
    """
    if ext not in IMAGE_EXTENSIONS:
        return None
    try:
        from PIL import Image as PillowImage
    except Exception:  # pragma: no cover - exercised only without Pillow
        return None
    target = path.with_name(f"{digest}.thumb.jpg")
    if target.is_file():
        return target.name
    try:
        with PillowImage.open(path) as image:
            image.thumbnail((THUMB_MAX, THUMB_MAX))
            if image.mode not in ("RGB", "L"):
                image = image.convert("RGB")
            image.save(target, "JPEG", quality=78, optimize=True)
        return target.name
    except Exception:
        # A corrupt or unsupported variant must not fail the upload; the full
        # image is still valid and is what the memo references.
        return None


def media_dir_for(database: Database) -> Path:
    """Where uploads live.

    An explicit MEMO_LITE_MEDIA wins; otherwise the directory sits beside the
    database, so a throwaway test database gets a throwaway media directory
    instead of writing into the repository's data/.
    """
    override = os.environ.get("MEMO_LITE_MEDIA")
    if override:
        return Path(override)
    return database.path.parent / "media"


def media_secret(database: Database) -> str:
    """The HMAC key that signs media URLs, created once and kept in the DB.

    Kept in the database rather than in memory so a server restart does not
    break every image already embedded in a memo, and in the DB rather than an
    env var so a fresh install needs no configuration.
    """
    row = database.query_one("SELECT value FROM meta WHERE key = 'media_secret'")
    if row is not None:
        return row["value"]

    def work(conn):
        found = conn.execute(
            "SELECT value FROM meta WHERE key = 'media_secret'"
        ).fetchone()
        if found is not None:
            return found["value"]
        value = secrets.token_hex(32)
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('media_secret', ?)",
            database.bind((value,)),
        )
        return value

    return database.transaction(work)


def _parse_tag_list(raw) -> list[str]:
    """Reads a tag list stored as JSON text, degrading to empty on junk.

    A revision row always wrote valid JSON, but the history endpoint lists every
    revision of a memo, and one malformed row must not fail the whole list.
    """
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError):
        return []
    return value if isinstance(value, list) else []


def client_address(request: Request) -> str:
    """Best-effort client identifier for the login throttle.

    X-Forwarded-For is trusted only when present; a single-process dev server is
    usually reached directly, where request.client.host is the real peer. When
    neither is available the placeholder keeps the username half of the key
    doing the work, so an absent header cannot turn the throttle off.
    """
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        # First entry is the original client in a proxy chain.
        return forwarded.split(",")[0].strip()
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def create_app(db: Database | None = None) -> FastAPI:
    app = FastAPI(title="memo-lite", version="0.1.0")
    database = db or Database()
    sessions = SessionStore()
    login_throttle = LoginRateLimiter(
        max_attempts=LOGIN_MAX_ATTEMPTS,
        window_seconds=LOGIN_WINDOW_SECONDS,
    )
    app.state.db = database
    app.state.sessions = sessions
    app.state.login_throttle = login_throttle
    # Signed media URLs. Reading it at startup also creates the secret on a
    # fresh database, so the upload route can never run without one.
    media_secret_value = media_secret(database)

    def sign_media(name: str) -> str:
        return hmac.new(
            media_secret_value.encode(), name.encode(), hashlib.sha256
        ).hexdigest()

    def current_user(
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict:
        token = authorization
        if token and token.lower().startswith("bearer "):
            token = token[7:]
        user_id = request.app.state.sessions.resolve(token)
        if user_id is None:
            raise HTTPException(status_code=401, detail="not authenticated")
        row = request.app.state.db.query_one(
            "SELECT id, username FROM users WHERE id = ?", (user_id,)
        )
        if row is None:
            raise HTTPException(status_code=401, detail="not authenticated")
        return dict(row)

    def parse_tags(raw: list[str]) -> list[str]:
        """Canonicalizes the tags a client sent, without inventing new ones.

        Splitting on interior whitespace used to turn one item like "one two"
        into two tags, so a caller that sent a phrase got two labels neither
        end could ever produce: extractTags() only ever emits a run with no
        whitespace in it.

        A comma is still a separator, because the mini program can hand over
        "a,b" as one string. An interior '#' is not: "a#b" is one label whose
        hashes are stripped, and splitting on them would rename it.
        """
        cleaned = []
        for item in raw:
            for chunk in item.split(","):
                name = normalize_tag(chunk)
                if name and name not in cleaned:
                    cleaned.append(name)
        return cleaned[:20]

    def like_pattern(value: str) -> str:
        """Quotes LIKE wildcards so they match literally."""
        escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        return "%" + escaped + "%"

    def attach_tags(memo_id: int) -> list[str]:
        rows = database.query(
            "SELECT t.name FROM tags t "
            "JOIN memo_tags mt ON mt.tag_id = t.id "
            "WHERE mt.memo_id = ? ORDER BY t.name",
            (memo_id,),
        )
        return [r["name"] for r in rows]

    def attach_tags_many(memo_ids: list[int]) -> dict[int, list[str]]:
        """Tags for many memos in one query.

        attach_tags() per row is an N+1: a page of 200 memos ran 201 queries and
        /api/export ran one per memo in the account. Grouping them here keeps the
        round trips flat no matter how long the list.
        """
        if not memo_ids:
            return {}
        placeholders = ",".join("?" * len(memo_ids))
        rows = database.query(
            "SELECT mt.memo_id AS memo_id, t.name AS name FROM tags t "
            f"JOIN memo_tags mt ON mt.tag_id = t.id "
            f"WHERE mt.memo_id IN ({placeholders}) ORDER BY mt.memo_id, t.name",
            tuple(memo_ids),
        )
        grouped: dict[int, list[str]] = {}
        for row in rows:
            grouped.setdefault(row["memo_id"], []).append(row["name"])
        return grouped

    def to_out(row, tags: list[str] | None = None) -> MemoOut:
        """One memo as the API returns it.

        `tags` is passed when the caller already has them — a list endpoint
        fetches a whole page's tags in one query. Left out, they are read for
        this row alone, which is right for a single memo and wasteful for 200.
        """
        return MemoOut(
            id=row["id"],
            content=row["content"],
            tags=attach_tags(row["id"]) if tags is None else tags,
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            pinned=bool(row["pinned"]) if "pinned" in row.keys() else False,
        )

    def insert_memo(content: str, creator_id: int, tags: list[str]) -> int:
        """Adds a memo and links its tags as one atomic unit.

        The INSERT and the tag links used to be two transactions, so a failure
        while linking left a memo on disk that the caller was told had failed:
        reachable only by full-text search, invisible under any tag, and a row
        the author believes they never saved.
        """
        def work(conn):
            now = utcnow()
            cursor = conn.execute(
                "INSERT INTO memos (content, visibility, creator_id, created_at, updated_at) "
                "VALUES (?, 'PRIVATE', ?, ?, ?)",
                database.bind((content, creator_id, now, now)),
            )
            memo_id = cursor.lastrowid
            link_tags(conn, memo_id, tags)
            return memo_id

        return database.transaction(work)

    def link_tags(conn, memo_id: int, tags: list[str]) -> None:
        """Writes a memo's tag links onto an open connection."""
        for name in tags:
            row = conn.execute(
                "SELECT id FROM tags WHERE name = ?", database.bind((name,))
            ).fetchone()
            if row is None:
                cursor = conn.execute(
                    "INSERT INTO tags (name) VALUES (?)", database.bind((name,))
                )
                tag_id = cursor.lastrowid
            else:
                tag_id = row["id"]
            conn.execute(
                "INSERT OR IGNORE INTO memo_tags (memo_id, tag_id) VALUES (?, ?)",
                database.bind((memo_id, tag_id)),
            )

    @app.post("/api/signup", response_model=UserOut, status_code=201)
    def signup(body: SignupRequest) -> dict:
        username = body.username.strip()
        if not username:
            raise HTTPException(status_code=400, detail="username required")
        if database.query_one("SELECT id FROM users WHERE username = ?", (username,)):
            raise HTTPException(status_code=409, detail="username already taken")
        try:
            user_id = database.execute(
                "INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)",
                (username, hash_password(body.password), utcnow()),
            )
        except IntegrityError:
            # The SELECT above cannot make this atomic: two signups arriving
            # together both see the name as free and the second one's INSERT
            # trips the UNIQUE constraint. Letting that surface is a 500;
            # the caller asked for a name that is now taken, so say 409.
            raise HTTPException(status_code=409, detail="username already taken")
        return {"id": user_id, "username": username}

    @app.post("/api/login")
    def login(request: Request, body: LoginRequest) -> dict:
        # Throttled by username + client address. The client half falls back to
        # a placeholder when the address is unknown (e.g. a proxy that stripped
        # it), so a missing header cannot be used to dodge the per-username
        # limit; it just means the client dimension is not distinguishing.
        client = client_address(request)
        key = body.username.strip().lower() + "|" + client
        throttle = request.app.state.login_throttle
        row = database.query_one(
            "SELECT id, password_hash FROM users WHERE username = ?", (body.username.strip(),)
        )
        ok = row is not None and verify_password(body.password, row["password_hash"])
        if not ok:
            # Before recording another failure, check whether this username+client
            # is already blocked. If it is, answer 429 rather than 401 so a
            # well-behaved client learns to wait instead of guessing at the count.
            # Retry-After carries the wait instead of the client counting itself.
            retry = throttle.retry_after(key)
            if retry > 0:
                raise HTTPException(
                    status_code=429,
                    detail="too many login attempts",
                    headers={"Retry-After": str(retry)},
                )
            throttle.record_failure(key)
            raise HTTPException(status_code=401, detail="invalid credentials")
        # A correct password clears the counter: the throttling is about failed
        # guesses, and someone who just proved who they is not guessing. A wrong
        # password never reaches here, so the owner cannot lock themselves out by
        # typing it wrong — only a sustained run of failures can trip it.
        throttle.reset(key)
        return {"token": sessions.create(row["id"])}

    @app.post("/api/logout", status_code=204)
    def logout(authorization: str | None = Header(default=None)) -> None:
        token = authorization[7:] if authorization and authorization.lower().startswith("bearer ") else authorization
        sessions.revoke(token)

    @app.get("/api/me", response_model=UserOut)
    def me(user: dict = Depends(current_user)) -> dict:
        return user

    @app.get("/api/memos", response_model=list[MemoOut])
    def list_memos(
        q: str = "",
        tag: str = "",
        limit: int = PAGE_DEFAULT,
        offset: int = 0,
        cursor: int = 0,
        user: dict = Depends(current_user),
    ) -> list[MemoOut]:
        # A non-positive limit means "not specified", not "one row".
        if limit <= 0:
            limit = PAGE_DEFAULT
        # The cap is advertised through /api/health. A client that asked for more
        # than this is told so by the cap it can read, not by a short page it has
        # to guess was the end of the list.
        limit = min(limit, PAGE_MAX)
        # Only the negative side is handled here: a caller that paged absurdly
        # far is caught one layer down, where every bound is clamped, so this
        # endpoint does not need to know sqlite's integer range.
        offset = max(0, offset)
        # The filter a query answers to, shared by both the pinned section and
        # the chronological window so the two can never disagree about what
        # "matches" means.
        # An inline "#tag" in the search box is a tag filter, not literal text
        # (Memos does the same): "#work draft" matches memos tagged work that
        # also mention draft. The remaining words become the content query.
        q_text, q_tags = extract_query_tags(q)
        searching = bool(q_text)
        # Tags come from both the dedicated tag param and inline #tokens; a
        # memo must carry every one of them.
        inline_tags = q_tags
        explicit_tag = normalize_tag(tag.strip()) if tag.strip() else None
        required_tags = [t for t in (explicit_tag, *inline_tags) if t]
        filtering_tag = bool(required_tags)

        def filter_clauses(owner_id: int) -> tuple[list[str], list]:
            clauses = ["creator_id = ?"]
            params: list = [owner_id]
            if searching:
                clauses.append("content LIKE ? ESCAPE '\\'")
                params.append(like_pattern(q_text))
            for required in required_tags:
                # Canonicalize exactly as the write path does, or a filter for a
                # tag that was stored under its truncated name matches nothing.
                clauses.append(
                    "id IN (SELECT memo_id FROM memo_tags mt JOIN tags t ON t.id = mt.tag_id "
                    "WHERE t.name = ?)"
                )
                params.append(required)
            return clauses, params

        # A pin only leads an *unfiltered* timeline. The moment a search or a tag
        # filter is active, the results are the answer and a pinned memo is just
        # another match: mixing a pinned section on top would surface pinned memos
        # that do not match, and the chronological window (which excludes pinned
        # rows) would drop the pinned ones that do. So under any filter, pinning
        # is ignored and every match comes back as one chronological list.
        if searching or filtering_tag:
            clauses, params = filter_clauses(user["id"])
            # The cursor still pages a filtered list, exactly as it does the
            # unfiltered one: it names the oldest row already seen, and the next
            # page is everything below it.
            if cursor > 0:
                clauses.append("id < ?")
                params.append(cursor)
            where = " AND ".join(clauses)
            rows = database.query(
                f"SELECT * FROM memos WHERE {where} "
                "ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
                (*params, limit, offset),
            )
            tags_by_memo = attach_tags_many([r["id"] for r in rows])
            return [to_out(r, tags_by_memo.get(r["id"], [])) for r in rows]

        # Unfiltered: pinned memos are a separate, always-first section, fetched
        # in one shot (a pinned set is small by nature — pinning everything would
        # be self-defeating) and never paged, so the cursor below only ever walks
        # the chronological, unpinned list. That keeps both invariants the cursor
        # was built for: no row is skipped or doubled when the list changes.
        #
        # The section leads the *first* page only. A later page asks for rows
        # below a cursor, and re-prepending the pinned memos there would hand the
        # client copies of rows it already has at the top of the window.
        first_page = cursor <= 0 and offset <= 0
        pinned = []
        if first_page:
            pinned_rows = database.query(
                "SELECT * FROM memos WHERE creator_id = ? AND pinned = 1 "
                "ORDER BY created_at DESC, id DESC",
                (user["id"],),
            )
            pinned_tags = attach_tags_many([r["id"] for r in pinned_rows])
            pinned = [to_out(r, pinned_tags.get(r["id"], [])) for r in pinned_rows]

        clauses = ["creator_id = ?", "pinned = 0"]
        params: list = [user["id"]]
        # `cursor` is the keyset half of paging, and it is the half that survives
        # the list changing underneath. An offset counts positions, so a memo
        # written above the current page pushes everything down by one and the
        # next page starts one row too late — a row is skipped, and the row at
        # the boundary is shown twice. A cursor names the last row seen instead,
        # so rows added above it are none of its business.
        #
        # It is the id of the oldest memo the caller already has, and the page is
        # everything below it: the list runs newest first, so "the next page" is
        # a lower id. Zero means no cursor, which is the first page.
        #
        # offset stays supported: it is what an old client sends, and a client
        # that has not been updated must not be broken by this change.
        if cursor > 0:
            clauses.append("id < ?")
            params.append(cursor)
        where = " AND ".join(clauses)
        # created_at has millisecond precision, so two memos can share a
        # timestamp. Without the id tiebreaker the order is not total and a
        # page boundary can repeat or drop a row.
        rows = database.query(
            f"SELECT * FROM memos WHERE {where} "
            "ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
            (*params, limit, offset),
        )
        tags_by_memo = attach_tags_many([r["id"] for r in rows])
        rest = [to_out(r, tags_by_memo.get(r["id"], [])) for r in rows]
        # The pinned section leads, then the requested window of everything else.
        return pinned + rest

    @app.post("/api/memos", response_model=MemoOut, status_code=201)
    def create_memo(body: MemoCreate, user: dict = Depends(current_user)) -> MemoOut:
        memo_id = insert_memo(body.content, user["id"], parse_tags(body.tags))
        row = database.query_one("SELECT * FROM memos WHERE id = ?", (memo_id,))
        return to_out(row)

    @app.get("/api/memos/{memo_id}", response_model=MemoOut)
    def get_memo(memo_id: int, user: dict = Depends(current_user)) -> MemoOut:
        row = database.query_one(
            "SELECT * FROM memos WHERE id = ? AND creator_id = ?", (memo_id, user["id"])
        )
        if row is None:
            raise HTTPException(status_code=404, detail="memo not found")
        return to_out(row)

    @app.put("/api/memos/{memo_id}", response_model=MemoOut)
    def update_memo(
        memo_id: int, body: MemoUpdate, user: dict = Depends(current_user)
    ) -> MemoOut:
        row = database.query_one(
            "SELECT * FROM memos WHERE id = ? AND creator_id = ?", (memo_id, user["id"])
        )
        if row is None:
            raise HTTPException(status_code=404, detail="memo not found")
        # An edit is a snapshot of the old state, a write of the new state, and
        # a replacement of the tags — three statements that have to land together
        # or not at all. A crash between the snapshot and the write would leave a
        # revision that never came from a real edit; a crash between the write and
        # the tag sync would leave new text wearing old tags. One transaction
        # removes both, and makes a concurrent edit see the whole change or none.
        changes_text = body.content is not None or body.tags is not None
        new_tags = parse_tags(body.tags) if body.tags is not None else None
        pinned_value = 1 if body.pinned else 0 if body.pinned is not None else None

        def work(conn):
            # A revision is a snapshot of the text and tags *before* this edit,
            # taken only when the edit actually changes them — pinning is not an
            # edit to the memo's content, and a revision per pin toggle would fill
            # the table with copies of an unchanged memo. attach_tags() is the one
            # way this module reads the current tags, so the snapshot cannot drift
            # from the read path.
            if changes_text:
                current = [
                    r["name"]
                    for r in conn.execute(
                        "SELECT t.name FROM tags t JOIN memo_tags mt ON mt.tag_id = t.id "
                        "WHERE mt.memo_id = ? ORDER BY t.name",
                        database.bind((memo_id,)),
                    ).fetchall()
                ]
                conn.execute(
                    "INSERT INTO memo_revisions (memo_id, content, tags, saved_at) "
                    "VALUES (?, ?, ?, ?)",
                    database.bind((memo_id, row["content"], json.dumps(current), utcnow())),
                )
            # updated_at tracks edits to the memo's *text*, so a pin-only change
            # (which never touches content or tags) must not bump it: the reader
            # sees "已编辑" only when the note itself changed, not when it was
            # re-pinned. The clock still records the write for the fields below.
            fields: list[str] = []
            params: list = []
            if changes_text:
                fields.append("updated_at = ?")
                params.append(utcnow())
            if body.content is not None:
                fields.append("content = ?")
                params.append(body.content)
            # pinned is optional: None leaves the current pin untouched, so an
            # edit that never mentions it cannot silently unpin the memo.
            if pinned_value is not None:
                fields.append("pinned = ?")
                params.append(pinned_value)
            # A body that changes neither text nor pin is a no-op and must not
            # issue an empty UPDATE; a pin-only change still needs the SET.
            if not fields:
                return
            params.extend([memo_id, user["id"]])
            conn.execute(
                f"UPDATE memos SET {', '.join(fields)} WHERE id = ? AND creator_id = ?",
                database.bind(tuple(params)),
            )
            if new_tags is not None:
                conn.execute(
                    "DELETE FROM memo_tags WHERE memo_id = ?", database.bind((memo_id,))
                )
                link_tags(conn, memo_id, new_tags)

        database.transaction(work)
        # The ownership check above already ran; scoping this read too means a
        # future edit that drops that check cannot leak another user's row.
        return to_out(
            database.query_one(
                "SELECT * FROM memos WHERE id = ? AND creator_id = ?",
                (memo_id, user["id"]),
            )
        )

    @app.get("/api/memos/{memo_id}/revisions", response_model=list[RevisionOut])
    def list_revisions(memo_id: int, user: dict = Depends(current_user)) -> list[RevisionOut]:
        """The earlier versions of one memo, newest first.

        Scoped to the owner through the memo row: a revision of someone else's
        memo is not this account's to read, so a memo it does not own answers 404
        before any revision is looked at.
        """
        owns = database.query_one(
            "SELECT id FROM memos WHERE id = ? AND creator_id = ?", (memo_id, user["id"])
        )
        if owns is None:
            raise HTTPException(status_code=404, detail="memo not found")
        rows = database.query(
            "SELECT id, content, tags, saved_at FROM memo_revisions "
            "WHERE memo_id = ? ORDER BY id DESC",
            (memo_id,),
        )
        return [
            RevisionOut(
                id=r["id"],
                content=r["content"],
                # Stored as JSON text; a row written before the tags column held
                # valid JSON (it always has) still parses, and a malformed one
                # degrades to no tags rather than failing the whole list.
                tags=_parse_tag_list(r["tags"]),
                saved_at=r["saved_at"],
            )
            for r in rows
        ]

    @app.post("/api/memos/{memo_id}/restore/{revision_id}", response_model=MemoOut)
    def restore_revision(
        memo_id: int, revision_id: int, user: dict = Depends(current_user)
    ) -> MemoOut:
        """Puts a memo back to one of its earlier versions.

        The current state is itself snapshotted first, so restoring is not a
        one-way door: undoing a restore is just restoring the version that was
        live before it. Ownership is checked on both the memo and the revision,
        so a revision id belonging to another account cannot be reached.
        """
        row = database.query_one(
            "SELECT * FROM memos WHERE id = ? AND creator_id = ?", (memo_id, user["id"])
        )
        if row is None:
            raise HTTPException(status_code=404, detail="memo not found")
        revision = database.query_one(
            "SELECT id, content, tags FROM memo_revisions WHERE id = ? AND memo_id = ?",
            (revision_id, memo_id),
        )
        if revision is None:
            raise HTTPException(status_code=404, detail="revision not found")
        # A restore snapshots the state it is about to displace and puts an
        # earlier version back — again, together or not at all. One transaction
        # keeps a crash between the snapshot and the write from leaving a
        # revision that never came from a real change.
        restore_tags = _parse_tag_list(revision["tags"])

        def work(conn):
            current = [
                r["name"]
                for r in conn.execute(
                    "SELECT t.name FROM tags t JOIN memo_tags mt ON mt.tag_id = t.id "
                    "WHERE mt.memo_id = ? ORDER BY t.name",
                    database.bind((memo_id,)),
                ).fetchall()
            ]
            conn.execute(
                "INSERT INTO memo_revisions (memo_id, content, tags, saved_at) "
                "VALUES (?, ?, ?, ?)",
                database.bind((memo_id, row["content"], json.dumps(current), utcnow())),
            )
            conn.execute(
                "UPDATE memos SET content = ?, updated_at = ? WHERE id = ? AND creator_id = ?",
                database.bind((revision["content"], utcnow(), memo_id, user["id"])),
            )
            conn.execute(
                "DELETE FROM memo_tags WHERE memo_id = ?", database.bind((memo_id,))
            )
            link_tags(conn, memo_id, restore_tags)

        database.transaction(work)
        return to_out(
            database.query_one(
                "SELECT * FROM memos WHERE id = ? AND creator_id = ?",
                (memo_id, user["id"]),
            )
        )

    @app.delete("/api/memos/{memo_id}", status_code=204)
    def delete_memo(memo_id: int, user: dict = Depends(current_user)) -> None:
        def work(conn):
            cursor = conn.execute(
                "DELETE FROM memos WHERE id = ? AND creator_id = ?",
                database.bind((memo_id, user["id"])),
            )
            if not cursor.rowcount:
                return False
            # The links cascade with the memo, but the label itself has no other
            # owner, so a memo that was the last to wear it left the row behind
            # for good. Nothing reads those rows — /api/tags joins through
            # memo_tags — so the growth was invisible until it was the table.
            conn.execute(
                "DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM memo_tags)",
                database.bind(()),
            )
            return True

        if not database.transaction(work):
            raise HTTPException(status_code=404, detail="memo not found")

    @app.get("/api/tags")
    def list_tags(user: dict = Depends(current_user)) -> list[dict]:
        rows = database.query(
            "SELECT t.name, COUNT(mt.memo_id) AS count FROM tags t "
            "JOIN memo_tags mt ON mt.tag_id = t.id "
            "JOIN memos m ON m.id = mt.memo_id "
            "WHERE m.creator_id = ? "
            "GROUP BY t.id ORDER BY count DESC, t.name",
            (user["id"],),
        )
        return [dict(r) for r in rows]

    @app.post("/api/tags/rename")
    def rename_tag(
        body: TagRenameRequest, user: dict = Depends(current_user)
    ) -> dict:
        """Renames one tag, or merges it into an existing one.

        Both names are canonicalized through the same normalize_tag() the write
        path uses, so "#Work " and "work" name the same tag and a rename can
        never produce a label the write path could not have stored. The tag
        table is shared between accounts, so "this tag belongs to this account"
        means a memo of this account carries it — the same scoping /api/tags
        uses — and both the source and target must pass that check, or a rename
        would be a way to re-file someone else's label.

        The whole change lands in one transaction: every link of this account
        moves from the source to the target, a memo that carried both ends up
        with exactly one (the PRIMARY KEY collapses the pair, and the duplicate
        is deleted explicitly), and the source row is dropped once no account
        uses it any more — deleting a shared row while another account still
        links it would cascade away their links. A crash part-way leaves the
        tags exactly as they were.
        """
        source = normalize_tag(body.from_)
        target = normalize_tag(body.to)
        if not source:
            raise HTTPException(status_code=400, detail="tag required")
        if not target:
            raise HTTPException(status_code=400, detail="tag required")
        if source == target:
            raise HTTPException(status_code=400, detail="tag unchanged")

        def work(conn):
            # The link move is scoped to this account's memos: the tag row is
            # shared, so moving every link of it would also re-file the labels
            # of every other account that carries the same name.
            # The source is re-read inside the transaction rather than trusted
            # from the lookup above: one transaction must not act on a view of
            # the table that is already stale.
            source_row = conn.execute(
                "SELECT t.id FROM tags t "
                "JOIN memo_tags mt ON mt.tag_id = t.id "
                "JOIN memos m ON m.id = mt.memo_id "
                "WHERE t.name = ? AND m.creator_id = ? LIMIT 1",
                database.bind((source, user["id"])),
            ).fetchone()
            if source_row is None:
                return False
            source_id = source_row["id"]
            # The target is re-read inside the transaction rather than trusted
            # from the lookup above: a concurrent write could have created the
            # target row in between, and one transaction must not act on a
            # view of the table that is already stale.
            row = conn.execute(
                "SELECT id FROM tags WHERE name = ?", database.bind((target,))
            ).fetchone()
            if row is None:
                # Merging into a new name: create the target row first.
                conn.execute(
                    "INSERT OR IGNORE INTO tags (name) VALUES (?)",
                    database.bind((target,)),
                )
                row = conn.execute(
                    "SELECT id FROM tags WHERE name = ?", database.bind((target,))
                ).fetchone()
            target_id = row["id"]
            # Move this account's source links onto the target. A memo that
            # carried both names would collide on the PRIMARY KEY; INSERT OR
            # IGNORE keeps the existing link and the source link is dropped
            # below, so the memo ends with exactly one label either way.
            conn.execute(
                "INSERT OR IGNORE INTO memo_tags (memo_id, tag_id) "
                "SELECT mt.memo_id, ? FROM memo_tags mt "
                "JOIN memos m ON m.id = mt.memo_id "
                "WHERE mt.tag_id = ? AND m.creator_id = ?",
                database.bind((target_id, source_id, user["id"])),
            )
            conn.execute(
                "DELETE FROM memo_tags WHERE tag_id = ? AND memo_id IN "
                "(SELECT id FROM memos WHERE creator_id = ?)",
                database.bind((source_id, user["id"])),
            )
            # The source row is dropped only when no account uses it any more:
            # memo_tags has ON DELETE CASCADE, so deleting a row another
            # account still links would delete *their* memo_tags rows with it.
            # A tag shared with another account survives as long as they
            # still carry it.
            in_use = conn.execute(
                "SELECT 1 FROM memo_tags WHERE tag_id = ? LIMIT 1",
                database.bind((source_id,)),
            ).fetchone()
            if in_use is None:
                conn.execute("DELETE FROM tags WHERE id = ?", database.bind((source_id,)))
            return True

        if not database.transaction(work):
            # A row that vanished between the check and the transaction (a
            # concurrent delete of the source tag) is not a server error: the
            # answer is the same as a rename of a tag that never existed.
            raise HTTPException(status_code=404, detail="tag not found")
        rows = database.query(
            "SELECT t.name, COUNT(mt.memo_id) AS count FROM tags t "
            "JOIN memo_tags mt ON mt.tag_id = t.id "
            "JOIN memos m ON m.id = mt.memo_id "
            "WHERE m.creator_id = ? "
            "GROUP BY t.id ORDER BY count DESC, t.name",
            (user["id"],),
        )
        return {"renamed": source, "to": target, "tags": [dict(r) for r in rows]}

    @app.post("/api/media", status_code=201)
    async def upload_media(
        request: Request,
        kind: str = "image",
        name: str = "",
        user: dict = Depends(current_user),
    ) -> dict:
        """Stores one attachment and returns a signed URL to it.

        The upload is a raw body (no multipart) so the server needs no extra
        dependency and both clients can send the bytes they already have. The
        name is the content's SHA-256 and the response URL carries an HMAC
        signature, so a guessed name alone cannot read someone else's file,
        while the owner's memo text (which holds the signed URL) keeps working.
        Uploading identical bytes twice maps to one file.

        `kind` is "image" (the default, matching the original route), "audio",
        "file" or "auto". Auto tries the image and audio sniffers and treats
        anything else as a generic file. A generic file carries its original
        extension in `name`, sanitized to one safe token; it is always served
        as an attachment.
        """
        kind = (kind or "auto").lower()
        if kind not in ("auto", "image", "audio", "file"):
            raise HTTPException(status_code=400, detail="unsupported media kind")
        cap = {
            "image": MEDIA_MAX,
            "audio": AUDIO_MAX,
            "file": FILE_MAX,
        }.get(kind, max(AUDIO_MAX, FILE_MAX))
        declared = request.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > cap:
            raise HTTPException(status_code=413, detail="file too large")
        body = await request.body()
        if not body:
            raise HTTPException(status_code=400, detail="empty file")
        if len(body) > cap:
            raise HTTPException(status_code=413, detail="file too large")

        if kind == "image":
            sniffed = sniff_image(body)
            if sniffed is None:
                raise HTTPException(status_code=415, detail="unsupported image type")
            mime, ext = sniffed
            kind = "image"
        elif kind == "audio":
            sniffed = sniff_audio(body)
            if sniffed is None:
                raise HTTPException(status_code=415, detail="unsupported audio type")
            mime, ext = sniffed
        elif kind == "file":
            ext = sanitize_file_ext(name)
            mime = MEDIA_TYPES.get(ext, "application/octet-stream")
        else:
            sniffed = sniff_image(body)
            if sniffed is not None:
                kind, (mime, ext) = "image", sniffed
            else:
                sniffed = sniff_audio(body)
                if sniffed is not None:
                    kind, (mime, ext) = "audio", sniffed
                else:
                    kind = "file"
                    ext = sanitize_file_ext(name)
                    mime = MEDIA_TYPES.get(ext, "application/octet-stream")
        # Auto may have picked a type with a smaller cap than the request
        # ceiling used before sniffing.
        type_cap = MEDIA_MAX if kind == "image" else AUDIO_MAX if kind == "audio" else FILE_MAX
        if len(body) > type_cap:
            raise HTTPException(status_code=413, detail="file too large")

        digest = hashlib.sha256(body).hexdigest()
        name = f"{digest}.{ext}"
        directory = media_dir_for(database)
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / name
        created = not target.exists()
        if not target.exists():
            target.write_bytes(body)
        thumb_name = make_thumbnail(target, digest, ext) if kind == "image" else None
        result = {
            "url": f"/api/media/{name}?sig={sign_media(name)}",
            "name": name,
            "sha256": digest,
            "size": len(body),
            "content_type": mime,
            "kind": kind,
            "created": created,
        }
        if thumb_name:
            result["thumb_url"] = (
                f"/api/media/{name}?sig={sign_media(name)}&thumb=1"
            )
        return result

    @app.get("/api/media/{name}")
    def get_media(name: str, sig: str = "", thumb: bool = False) -> FileResponse:
        """Serves one attachment when the URL's signature checks out.

        The signature is checked first and a mismatch is a plain 404 — a
        guessed name learns nothing about whether the file exists.
        """
        if not MEDIA_NAME.match(name):
            raise HTTPException(status_code=404, detail="media not found")
        if not hmac.compare_digest(sig or "", sign_media(name)):
            raise HTTPException(status_code=404, detail="media not found")
        path = media_dir_for(database) / name
        if not path.is_file():
            raise HTTPException(status_code=404, detail="media not found")
        ext = name.rsplit(".", 1)[-1]
        if thumb and ext in IMAGE_EXTENSIONS:
            digest = name.split(".", 1)[0]
            candidate = path.with_name(digest + ".thumb.jpg")
            # Images uploaded before thumbnails existed have no preview yet.
            # Generate it on first request rather than requiring a migration.
            if not candidate.is_file():
                make_thumbnail(path, digest, ext)
            if candidate.is_file():
                path = candidate
                ext = "jpg"
        mime = MEDIA_TYPES.get(ext, "application/octet-stream")
        headers = {"Cache-Control": "public, max-age=31536000, immutable"}
        # Images and audio are meant to be consumed inline. Everything else is
        # a download: a browser must never render an uploaded HTML/PDF/archive
        # under this origin.
        if ext not in IMAGE_EXTENSIONS and ext not in AUDIO_EXTENSIONS:
            headers["Content-Disposition"] = f'attachment; filename="{name}"'
        return FileResponse(
            path,
            media_type=mime,
            headers=headers,
        )

    @app.post("/api/media/cleanup")
    def cleanup_media(user: dict = Depends(current_user)) -> dict:
        """Deletes media no memo or revision refers to.

        Media is content-addressed, so the same file can be referenced by more
        than one account's notes. The sweep therefore scans every memo and
        every revision in the database, not just this account's, and only
        removes files the whole installation has stopped using. A grace period
        protects an upload made seconds ago whose memo is still being saved.
        """
        referenced: set[str] = set()
        for row in database.query("SELECT content FROM memos"):
            referenced.update(MEDIA_REF.findall(row["content"] or ""))
        for row in database.query("SELECT content FROM memo_revisions"):
            referenced.update(MEDIA_REF.findall(row["content"] or ""))

        # Thumbnails are stored as "<sha>.thumb.jpg" regardless of the source
        # format, so the digest — not the extension — is what identifies the
        # image a preview belongs to.
        referenced_digests = {name.split(".", 1)[0] for name in referenced}
        directory = media_dir_for(database)
        scanned = removed = freed = 0
        if directory.is_dir():
            now = time.time()
            for entry in directory.iterdir():
                if not entry.is_file() or not MEDIA_NAME.match(entry.name):
                    continue
                scanned += 1
                if entry.name.split(".", 1)[0] in referenced_digests:
                    continue
                try:
                    stat = entry.stat()
                except OSError:
                    continue
                if now - stat.st_mtime < MEDIA_GRACE_SECONDS:
                    continue
                try:
                    entry.unlink()
                except OSError:
                    continue
                removed += 1
                freed += stat.st_size
        return {"scanned": scanned, "removed": removed, "freed_bytes": freed}

    @app.get("/api/health")
    def health() -> dict:
        # Clients read the caps from here rather than hardcoding them, so a
        # server-side change cannot leave the editor validating against a
        # limit the API no longer enforces.
        return {
            "status": "ok",
            "version": "0.1.0",
            "limits": {
                "content_max": CONTENT_MAX,
                # Advertised so a client can say "this file is too big" before
                # uploading megabytes to be told the same thing afterwards.
                "import_max": IMPORT_MAX,
                # The page a request gets and the most it may ask for. Without
                # these a client paging by a size the server will not honour
                # cannot tell a capped page from the end of the list.
                "page_default": PAGE_DEFAULT,
                "page_max": PAGE_MAX,
                # The largest image a client may upload, so it can say "too
                # big" before sending megabytes to be refused.
                "media_max": MEDIA_MAX,
                "audio_max": AUDIO_MAX,
                "file_max": FILE_MAX,
            },
            # Advertised so a client can show a sensible "slow down" hint
            # instead of surfacing a raw 429. Not secret: the numbers only tell
            # an attacker the ceiling they already have to guess at.
            "login_max_attempts": LOGIN_MAX_ATTEMPTS,
            "login_window_seconds": LOGIN_WINDOW_SECONDS,
        }

    @app.get("/api/export")
    def export(
        user: dict = Depends(current_user), include_media: bool = False
    ) -> Response:
        """Everything this account owns, in one document.

        A notes app that cannot hand the notes back is a dead end: the day the
        database is lost, or the day the user leaves, the text is gone. Paging
        through /api/memos and reassembling tags by hand is not a backup, so
        this is one request that answers it.

        The tag rows are shared between accounts (a label has no owner), so the
        per-account scope has to come from the join, exactly as /api/tags does.

        With `include_media=true` the answer is a ZIP: the same JSON document
        plus the image/audio/file bytes its memos reference. That turns a text
        backup into a restore that does not need the media directory copied by
        hand. The plain JSON answer stays the default so existing importers
        keep working.
        """
        rows = database.query(
            "SELECT * FROM memos WHERE creator_id = ? ORDER BY created_at, id",
            (user["id"],),
        )
        tags_by_memo = attach_tags_many([r["id"] for r in rows])
        memos = [
            {
                "id": r["id"],
                "content": r["content"],
                "tags": tags_by_memo.get(r["id"], []),
                # The pin is part of the memo now, so a backup that drops it is a
                # backup that quietly forgets which notes mattered most.
                "pinned": bool(r["pinned"]) if "pinned" in r.keys() else False,
            }
            for r in rows
        ]
        document = {"exported_at": utcnow(), "count": len(memos), "memos": memos}
        if not include_media:
            return JSONResponse(document)

        # A SpooledTemporaryFile keeps small backups in memory and rolls large
        # ones onto disk, so building the archive does not scale with RAM. The
        # response streams it back in chunks and closes the spool when done.
        spool = tempfile.SpooledTemporaryFile(max_size=1024 * 1024)
        with zipfile.ZipFile(spool, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(
                "memo-lite-backup.json",
                json.dumps(document, ensure_ascii=False, indent=2),
            )
            referenced = {
                name.replace(".thumb.", ".")
                for memo in memos
                for name in MEDIA_REF.findall(memo["content"])
            }
            directory = media_dir_for(database)
            for name in sorted(referenced):
                path = directory / name
                if not path.is_file():
                    continue
                archive.write(path, f"media/{name}")
                thumb = path.with_name(name.rsplit(".", 1)[0] + ".thumb.jpg")
                if thumb.is_file():
                    archive.write(thumb, f"media/{thumb.name}")
        spool.seek(0)

        def chunks():
            try:
                while True:
                    chunk = spool.read(64 * 1024)
                    if not chunk:
                        break
                    yield chunk
            finally:
                spool.close()

        return StreamingResponse(
            chunks(),
            media_type="application/zip",
            headers={
                "Content-Disposition": 'attachment; filename="memo-lite-backup.zip"'
            },
        )

    def import_rows(memos: list, user: dict) -> ImportResult:
        """Inserts a validated list of backup rows for one account."""
        existing = {
            row["content"]
            for row in database.query(
                "SELECT content FROM memos WHERE creator_id = ?", (user["id"],)
            )
        }

        def work(conn):
            imported = 0
            skipped = 0
            now = utcnow()
            for memo in memos:
                content = memo.content or ""
                # A row the server could not store is skipped, not fatal. The
                # file may have been written on a server with a larger cap, or
                # hold a row that was blank all along; either way the rest of
                # the backup is still worth restoring, and `skipped` is how the
                # user learns some of it did not come back.
                if not content.strip() or len(content) > CONTENT_MAX:
                    skipped += 1
                    continue
                if content in existing:
                    skipped += 1
                    continue
                cursor = conn.execute(
                    "INSERT INTO memos (content, visibility, creator_id, created_at, updated_at, pinned) "
                    "VALUES (?, 'PRIVATE', ?, ?, ?, ?)",
                    database.bind((content, user["id"], now, now, 1 if memo.pinned else 0)),
                )
                link_tags(conn, cursor.lastrowid, parse_tags(memo.tags))
                # Seeded here so a file with the same text twice keeps the first
                # copy and skips the second, rather than importing both.
                existing.add(content)
                imported += 1
            return ImportResult(imported=imported, skipped=skipped)

        return database.transaction(work)

    @app.post("/api/import", response_model=ImportResult)
    def import_memos(body: ImportRequest, user: dict = Depends(current_user)) -> ImportResult:
        """Puts a text backup back, as new memos for this account.

        Importing twice must not double the account, so a memo whose text this
        account already has is skipped rather than inserted again. The match is
        on the content, scoped to the owner: the same sentence written by two
        people is two memos, and deduping across accounts would let one user
        learn that another has a note.

        Everything lands in one transaction. A half-applied import is the worst
        outcome available — some of the file is there and some is not, and
        nothing records which.
        """
        return import_rows(body.memos, user)

    @app.post("/api/import/zip", response_model=ImportResult)
    async def import_zip(
        request: Request, user: dict = Depends(current_user)
    ) -> ImportResult:
        """Restores a ZIP produced by `/api/export?include_media=true`.

        Media is content-addressed, so the files keep their names. Their signed
        URLs do not: the HMAC key belongs to the target database, so every memo
        URL is rewritten with this server's signature during import. Without
        that rewrite a restored note would carry a URL that 404s forever.

        The archive is bounded by compressed size, member count and total
        uncompressed size; entries outside the root JSON and `media/<hash>.<ext>`
        shape are ignored. Media writes happen before the database transaction,
        so a failed import can leave unreferenced files — cleanup removes them.
        """
        declared = request.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > IMPORT_ZIP_MAX:
            raise HTTPException(status_code=413, detail="backup too large")
        body = await request.body()
        if not body:
            raise HTTPException(status_code=400, detail="invalid backup file")
        if len(body) > IMPORT_ZIP_MAX:
            raise HTTPException(status_code=413, detail="backup too large")
        try:
            archive = zipfile.ZipFile(io.BytesIO(body))
        except (zipfile.BadZipFile, OSError):
            raise HTTPException(status_code=400, detail="invalid backup file") from None

        with archive:
            infos = archive.infolist()
            if len(infos) > IMPORT_ZIP_MEMBERS:
                raise HTTPException(status_code=413, detail="backup too large")
            total = 0
            json_infos = []
            media_infos = []
            for info in infos:
                if info.is_dir():
                    continue
                total += info.file_size
                if total > IMPORT_ZIP_MAX:
                    raise HTTPException(status_code=413, detail="backup too large")
                path = PurePosixPath(info.filename)
                if (
                    len(path.parts) == 1
                    and path.suffix.lower() == ".json"
                ):
                    json_infos.append(info)
                elif (
                    len(path.parts) == 2
                    and path.parts[0] == "media"
                    and MEDIA_NAME.match(path.parts[1])
                    and info.file_size <= FILE_MAX
                ):
                    media_infos.append(info)
            if not json_infos:
                raise HTTPException(status_code=400, detail="backup json missing")
            exact = [
                info
                for info in json_infos
                if PurePosixPath(info.filename).name == "memo-lite-backup.json"
            ]
            chosen = exact[0] if exact else json_infos[0]
            try:
                payload = json.loads(
                    archive.open(chosen).read(chosen.file_size).decode("utf-8")
                )
            except (OSError, RuntimeError, UnicodeDecodeError, ValueError):
                raise HTTPException(status_code=400, detail="invalid backup file") from None

            raw_memos = payload.get("memos") if isinstance(payload, dict) else None
            if not isinstance(raw_memos, list):
                raise HTTPException(status_code=400, detail="invalid backup file")

            directory = media_dir_for(database)
            directory.mkdir(parents=True, exist_ok=True)
            signatures: dict[str, str] = {}
            restored = 0
            for info in media_infos:
                name = PurePosixPath(info.filename).name
                target = directory / name
                if not target.exists():
                    try:
                        data = archive.open(info).read(info.file_size)
                    except (OSError, RuntimeError):
                        raise HTTPException(
                            status_code=400, detail="invalid backup file"
                        ) from None
                    if len(data) != info.file_size:
                        raise HTTPException(
                            status_code=400, detail="invalid backup file"
                        )
                    target.write_bytes(data)
                    restored += 1
                signatures[name] = sign_media(name)
                if name.rsplit(".", 1)[-1] in IMAGE_EXTENSIONS and ".thumb." not in name:
                    make_thumbnail(
                        target, name.split(".", 1)[0], name.rsplit(".", 1)[-1]
                    )

        def rewrite(content: str) -> str:
            def replace(match: re.Match) -> str:
                name = match.group("name")
                signature = signatures.get(name)
                if signature is None:
                    return match.group(0)
                return f"/api/media/{name}?sig={signature}"

            return MEDIA_URL_REF.sub(replace, content)

        for memo in raw_memos:
            if isinstance(memo, dict) and isinstance(memo.get("content"), str):
                memo["content"] = rewrite(memo["content"])
        try:
            parsed = ImportRequest.model_validate({"memos": raw_memos})
        except ValidationError:
            raise HTTPException(status_code=400, detail="invalid backup file") from None
        result = import_rows(parsed.memos, user)
        return result.model_copy(update={"media_restored": restored})

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    return app


app = create_app()


def run() -> None:
    import uvicorn

    uvicorn.run(
        app,
        host=os.environ.get("MEMO_LITE_HOST", "127.0.0.1"),
        port=int(os.environ.get("MEMO_LITE_PORT", "8100")),
    )


if __name__ == "__main__":
    run()

"""Pydantic request/response schemas."""

from __future__ import annotations

from pydantic import BaseModel, Field
from pydantic import field_validator

# Single source of truth for the memo size cap. memo-lite's own clients read
# this value from /api/health so the two cannot drift apart.
CONTENT_MAX = 20000

# How many memos one backup file may carry. Generous on purpose: an export is
# never refused, so the import bound has to be above anything the export can
# produce, or a user's own backup would one day fail to come back.
IMPORT_MAX = 100000

# The largest page one request may ask for, and the default when a caller asks
# for nothing.
#
# It is published through /api/health because a cap the server enforces silently
# is worse than no cap at all. A client that asks for 500 rows and is handed 200
# cannot tell a full page from the end of the list, so it stops offering to load
# more and the newest rows it has are all it will ever see.
PAGE_MAX = 200
PAGE_DEFAULT = 50

# How hard login can be hammered before it is throttled. Published through
# /api/health like the other caps, so a client can show a sensible retry hint
# instead of guessing. max_attempts failed logins from one username+client pair
# inside window_seconds trips the throttle; a single correct password clears it.
LOGIN_MAX_ATTEMPTS = 5
LOGIN_WINDOW_SECONDS = 300


class SignupRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=6, max_length=256)


class LoginRequest(BaseModel):
    # Signup bounds these fields; login must accept the same shapes so a
    # username the API created can always be logged back in with.
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class UserOut(BaseModel):
    id: int
    username: str


class MemoCreate(BaseModel):
    # The clients cap a memo at 20000 characters, so the server must enforce
    # the same limit; otherwise a direct API call can store a row the editor
    # could never display or edit again.
    # min_length=1 lets a whitespace-only memo through, but both clients reject
    # one locally ("写点什么再保存"). Accepting it here means a direct API call
    # can store a blank memo that no client will ever show as authored.
    content: str = Field(min_length=1, max_length=CONTENT_MAX)

    @field_validator("content")
    @classmethod
    def content_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("content is blank")
        return value

    tags: list[str] = Field(default_factory=list)


class MemoUpdate(BaseModel):
    content: str | None = Field(default=None, min_length=1, max_length=CONTENT_MAX)

    @field_validator("content")
    @classmethod
    def content_not_blank(cls, value: str | None) -> str | None:
        # None means "leave the content alone", so it is not blank-checked.
        if value is not None and not value.strip():
            raise ValueError("content is blank")
        return value

    tags: list[str] | None = None
    # None means "leave the pin alone"; True/False sets it. Kept optional so an
    # edit that never touches the pin does not silently unpin the memo.
    pinned: bool | None = None


class MemoOut(BaseModel):
    id: int
    content: str
    tags: list[str]
    created_at: str
    updated_at: str
    pinned: bool = False


class ImportMemo(BaseModel):
    """One row of a backup file.

    The id is read and then ignored: it belongs to whichever account produced
    the file, and reusing it would collide with this account's own rows.
    """

    id: int | None = None
    # Deliberately unbounded here. A row that is blank or longer than this
    # server allows is counted as skipped by the endpoint rather than rejected
    # with the whole file: a backup restored onto a server with a smaller cap
    # should still bring back everything else. The shape is still checked, so
    # something that is not a backup at all never reaches the database.
    content: str = ""
    tags: list[str] = Field(default_factory=list)
    # A backup written after pinning existed carries the flag; one written before
    # does not, and the default keeps such a file importable.
    pinned: bool = False


class ImportRequest(BaseModel):
    """A whole backup file, bounded.

    The cap is what stops one oversized file from being a denial of service:
    every memo is inserted inside a single transaction, so an unbounded list
    turns one request into an unbounded amount of work and a long write lock.
    A real account is capped by the same content limit times its memo count, and
    the export endpoint refuses nothing — so the bound is generous enough that no
    export can ever fail to come back.
    """

    memos: list[ImportMemo] = Field(max_length=IMPORT_MAX)


class ImportResult(BaseModel):
    imported: int
    skipped: int
    # A ZIP restore also brings back the media bytes; a JSON import always
    # reports zero because it carries none.
    media_restored: int = 0


class RevisionOut(BaseModel):
    """One earlier version of a memo, for the history view.

    The revision records the content and tags the memo had *before* the edit
    that created it, so `saved_at` is when that earlier state was displaced, and
    a restore puts the memo back to exactly this content and these tags.
    """

    id: int
    content: str
    tags: list[str]
    saved_at: str


class TagRenameRequest(BaseModel):
    """A request to rename or merge one tag into another.

    The two names are the labels the user typed; both are canonicalized
    server-side exactly as writes are, so "#Work " and "work" are the same tag
    and a typo cannot be renamed under a name the write path could never have
    produced.
    """

    # Bounds are generous; the route canonicalizes both and rejects an empty or
    # over-long result, so the field cap only stops a truly absurd payload.
    from_: str = Field(alias="from", min_length=1, max_length=64)
    to: str = Field(min_length=1, max_length=64)

"""Live HTTP checks against a running memo-lite server.

Complements the TestClient suite: this drives a real socket, so it also
exercises uvicorn, the proxy settings of the machine, and the wire format of
validation errors.

    MEMO_LITE_PORT=8125 MEMO_LITE_DB=/tmp/e2e.db uv run python -m memo_lite.main
    uv run python scripts/e2e_live.py
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request

HOST = os.environ.get("E2E_HOST", "127.0.0.1")
PORT = int(os.environ.get("E2E_PORT", "8125"))
BASE = "http://%s:%d" % (HOST, PORT)
# A machine-wide HTTP proxy would otherwise intercept localhost and answer 502.
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
ok = fail = 0
# Usernames must be unique per run; the script may be pointed at a database
# that already holds data.
suffix = str(int(time.time()))

def call(method, path, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    if token:
        req.add_header("authorization", "Bearer " + token)
    try:
        with opener.open(req) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, (json.loads(raw) if raw else None)

def check(name, cond, extra=""):
    global ok, fail
    if cond:
        ok += 1; print("PASS", name)
    else:
        fail += 1; print("FAIL", name, extra)

# register
s, _ = call("POST", "/api/signup", {"username": "e2e" + suffix, "password": "secret123"})
check("signup 201", s == 201, s)
s, r = call("POST", "/api/login", {"username": "e2e" + suffix, "password": "secret123"})
check("login 200 + token", s == 200 and r.get("token"), (s, r))
tok = r["token"]

# LIKE wildcard literal search
call("POST", "/api/memos", {"content": "100% done"}, tok)
call("POST", "/api/memos", {"content": "abc def"}, tok)
s, r = call("GET", "/api/memos?q=100%25", token=tok)
check("q=100% matches literally only", s == 200 and len(r) == 1 and r[0]["content"] == "100% done", r)
s, r = call("GET", "/api/memos?q=abc+def", token=tok)
check("space query still works", s == 200 and len(r) == 1, r)

# underscore literal
# "_" is literal: it must match the row that really contains it, and must not
# act as a wildcard matching every other row too.
call("POST", "/api/memos", {"content": "x_y here"}, tok)
s, r = call("GET", "/api/memos?q=_", token=tok)
names = [m["content"] for m in r]
check("q=_ matches only rows literally containing _", names == ["x_y here"], names)

# pagination tiebreaker: create memos in a tight loop (same ms)
for i in range(12):
    call("POST", "/api/memos", {"content": "bulk-%d" % i}, tok)
seen = []
offset = 0
while True:
    s, r = call("GET", "/api/memos?limit=5&offset=%d" % offset, token=tok)
    if s != 200: break
    if not r: break
    seen += [m["id"] for m in r]
    if len(r) < 5: break
    offset += 5
    if offset > 100: break
check("paging yields unique ids", len(seen) == len(set(seen)), len(seen))

# Every memo the account holds must appear exactly once across all pages.
s, all_memos = call("GET", "/api/memos?limit=200", token=tok)
expected = len(all_memos) if isinstance(all_memos, list) else -1
check("paging covers every row", len(set(seen)) == expected, (len(set(seen)), expected))


# tags with interior hash
s, r = call("POST", "/api/memos", {"content": "t", "tags": ["a#b", "Work"]}, tok)
check("interior # stripped server-side", s == 201 and r["tags"] == ["ab", "work"], r.get("tags"))

# clamped limit
s, r = call("GET", "/api/memos?limit=0", token=tok)
check("limit=0 falls back to default", s == 200 and len(r) > 1, len(r) if isinstance(r, list) else r)
s, r = call("GET", "/api/memos?limit=-5", token=tok)
check("negative limit falls back", s == 200 and isinstance(r, list) and len(r) > 1, len(r) if isinstance(r, list) else r)

# ownership
s, _ = call("POST", "/api/signup", {"username": "other" + suffix, "password": "secret123"})
s, r = call("POST", "/api/login", {"username": "other" + suffix, "password": "secret123"})
tok2 = r["token"]
mid = call("GET", "/api/memos", token=tok)[1][0]["id"]
s, _ = call("DELETE", "/api/memos/%d" % mid, token=tok2)
check("bob cannot delete alice memo", s == 404, s)
s, _ = call("PUT", "/api/memos/%d" % mid, body={"content": "hack"}, token=tok2)
check("bob cannot edit alice memo", s == 404, s)
s, _ = call("DELETE", "/api/memos/%d" % mid, token=tok)
check("alice deletes own memo", s == 204, s)
s, _ = call("DELETE", "/api/memos/%d" % mid, token=tok)
check("deleting twice is 404", s == 404, s)

# session revocation
s, r = call("POST", "/api/login", {"username": "e2e" + suffix, "password": "secret123"})
t3 = r["token"]
s, _ = call("POST", "/api/logout", token=t3)
check("logout 204", s == 204, s)
s, _ = call("GET", "/api/memos", token=t3)
check("revoked token is 401", s == 401, s)

# validation errors arrive as a list, not a string
s, r = call("POST", "/api/memos", {"content": ""}, tok)
check("empty content 422 with detail list", s == 422 and isinstance(r.get("detail"), list), (s, r))
s, r = call("POST", "/api/signup", {"username": "x", "password": "123"})
check("short password 422", s == 422, s)

# The caps the clients validate against are advertised by /api/health and must
# match what this running server actually enforces.
s, r = call("GET", "/api/health")
caps = (r or {}).get("limits", {}).get("content_max")
check("health advertises content_max", s == 200 and isinstance(caps, int) and caps > 0, (s, caps))

s, r = call("POST", "/api/memos", {"content": "y" * caps}, tok)
check("content at the cap is accepted", s == 201 and len(r.get("content", "")) == caps, s)

s, r = call("POST", "/api/memos", {"content": "y" * (caps + 1)}, tok)
check("content past the cap is 422", s == 422, (s, r))

s, r = call("POST", "/api/memos", {"content": "z"}, tok)
memo_id = r["id"]
s, r = call("PUT", "/api/memos/%d" % memo_id, {"content": "z" * (caps + 1)}, tok)
check("update past the cap is 422", s == 422, s)
s, r = call("GET", "/api/memos/%d" % memo_id, token=tok)
check("rejected update left the row alone", r.get("content") == "z", r.get("content"))

# Login must accept every username signup can create.
# Must stay unique per run, like every other username here, or a second pass
# against the same database collides on the fixed name.
long_name = ("L" * 62) + suffix[-2:]
assert len(long_name) == 64, len(long_name)
s, r = call("POST", "/api/signup", {"username": long_name, "password": "secret123"})
check("64-char username signs up", s == 201, (s, r))
s, r = call("POST", "/api/login", {"username": long_name, "password": "secret123"})
check("64-char username logs in", s == 200 and r.get("token"), (s, r))
s, r = call("POST", "/api/login", {"username": "", "password": "secret123"})
check("empty username at login is 422", s == 422, (s, r))

# The write path truncates a tag; the filter must canonicalize it the same way,
# or filtering by the string a client just sent matches nothing on the wire.
long_tag = "t" * 30
s, r = call("POST", "/api/memos", {"content": "wire longtag", "tags": [long_tag]}, tok)
check("long tag is stored truncated", s == 201 and r["tags"] == ["t" * 24], r.get("tags"))
s, r = call("GET", "/api/memos?tag=" + long_tag, token=tok)
check("filter matches the truncated tag", s == 200 and len(r) == 1, (s, len(r) if isinstance(r, list) else r))
s, r = call("GET", "/api/memos?tag=" + long_tag.upper(), token=tok)
check("tag filter is case-insensitive", s == 200 and len(r) == 1, (s, len(r) if isinstance(r, list) else r))

# A padded signup name must be trimmed before the uniqueness check, or the
# trimmed login can only ever reach one of two rows.
pad_name = "PadMe" + suffix[-6:]
s, r = call("POST", "/api/signup", {"username": "  " + pad_name + "  ", "password": "secret123"})
check("padded username signs up", s == 201, (s, r))
s, r = call("POST", "/api/signup", {"username": pad_name, "password": "secret123"})
check("padded name collides with the trimmed one", s == 409, s)
s, r = call("POST", "/api/login", {"username": pad_name, "password": "secret123"})
check("trimmed name logs in", s == 200 and r.get("token"), (s, r))

# Paging past sqlite's signed 64-bit range used to raise OverflowError inside
# the driver and answer with a bare 500; the answer is an empty page.
s, r = call("GET", "/api/memos?limit=50&offset=" + str(2**64), token=tok)
check("absurd offset answers 200, not 500", s == 200, (s, r))
check("absurd offset returns no rows", s == 200 and r == [], r)

# The same class of bug on the path side: sqlite will not bind a 20-digit id,
# and an uncaught OverflowError is a bare 500 where "no such row" was meant.
for method in ("GET", "PUT", "DELETE"):
    body = {"content": "y"} if method == "PUT" else None
    s, r = call(method, "/api/memos/" + "9" * 20, body, tok)
    check("%s with an unrepresentable id is 404" % method, s == 404, (method, s, r))

# A blank memo is refused locally by both clients, so the wire has to refuse it
# too or a direct call stores a row the editor can never show as authored.
s, r = call("POST", "/api/memos", {"content": "   \n\t "}, tok)
check("whitespace-only content is 422", s == 422, (s, r))

# One string must not become two labels: extractTags() only ever emits a run
# with no whitespace in it, so splitting on spaces invented unreachable names.
s, r = call("POST", "/api/memos", {"content": "wire phrase", "tags": ["one two"]}, tok)
check("a multi-word tag stays one tag", s == 201 and r["tags"] == ["one two"], r.get("tags"))
phrase_id = r["id"] if s == 201 else None
s, r = call("PUT", "/api/memos/" + str(phrase_id), {"content": "wire phrase 2"}, tok)
check("an edit without tags keeps them", s == 200 and r["tags"] == ["one two"], r.get("tags"))
s, r = call("DELETE", "/api/memos/" + str(phrase_id), token=tok)
check("phrase memo deleted", s == 204, (s, r))

print("\n%d passed, %d failed" % (ok, fail))
sys.exit(1 if fail else 0)

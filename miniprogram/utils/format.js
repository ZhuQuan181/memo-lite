/** Pure helpers shared by the timeline and editor. */

/** A tag longer than this is a mistake, not a label. */
const TAG_MAX = 24;

function extractTags(content) {
  const found = [];
  // "C#" is a language name, "#F#" is wrapped in hashes: neither is a tag.
  // A tag must not be preceded by an ASCII word char and must not end at '#'.
  const pattern = /(^|[^A-Za-z0-9_])#([^#\s]+)/g;
  let match = pattern.exec(content);
  while (match !== null) {
    const end = match.index + match[0].length;
    if (content[end] !== "#") {
      // Cap the length: a pasted URL or sentence after a '#' is not a tag.
      const tag = match[2].slice(0, TAG_MAX).toLowerCase();
      if (tag && found.indexOf(tag) === -1) found.push(tag);
    }
    match = pattern.exec(content);
  }
  return found.slice(0, 20);
}

function pad(n) {
  return n < 10 ? "0" + n : String(n);
}

/**
 * Splits a search string into content text and inline `#tag` tokens, exactly as
 * the server does, so the timeline's in-place edit recheck can ask the same
 * question the list did. Without this, an edit under a "#work draft" filter
 * would test the raw string against the memo body — which never contains the
 * literal "#work" — and drop a memo that still matches.
 *
 * Returns { text, tags } where tags are canonicalized names.
 */
function splitQuery(raw) {
  const value = typeof raw === "string" ? raw : "";
  const tags = [];
  // Mirrors the server's regex and the write-path extractTags(): a '#' at a
  // word boundary (not preceded by a letter/digit/_/#) starts a tag of
  // letters/digits/_/- . \p{L}\p{N} is Unicode-aware, so "#工作" is one tag —
  // the ASCII \w would leave it unsplit and drop a matching memo on recheck.
  // Leaving the preceding char keeps neighbouring words from fusing.
  const text = value.replace(
    /(^|[^\p{L}\p{N}_#])#([\p{L}\p{N}_-]+)/gu,
    (_m, pre, token) => {
      const name = token.toLowerCase().slice(0, TAG_MAX);
      if (name && tags.indexOf(name) === -1) tags.push(name);
      return pre + " ";
    }
  );
  return { text: text.trim(), tags };
}

/**
 * Groups memos by calendar day, newest first, in local time.
 * Returns [{ key, label, memos }] where label is 今天 / 昨天 / 12月05日.
 */
function groupByDay(memos, now) {
  const reference = now ? new Date(now) : new Date();
  const today = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate());
  const groups = [];
  const index = new Map();

  if (!Array.isArray(memos)) return groups;

  for (const memo of memos) {
    if (!memo) continue;
    const created = parseDate(memo.created_at);
    if (!created) continue;
    // The key identifies a day in the reader's calendar, so it is built from
    // the local fields. toISOString() would name the same midnight by its UTC
    // date, which is the previous day for anything before 08:00 in Beijing —
    // splitting one local day into two buckets and labelling today as yesterday.
    const key = [
      created.getFullYear(),
      pad(created.getMonth() + 1),
      pad(created.getDate()),
    ].join("-");
    let bucket = index.get(key);
    if (!bucket) {
      // Both ends are local midnights, so the difference is a whole number of
      // days even across a DST change; the round absorbs the odd hour.
      const dayDiff = Math.round(
        (today - new Date(created.getFullYear(), created.getMonth(), created.getDate())) /
          86400000
      );
      let label;
      if (dayDiff === 0) label = "今天";
      else if (dayDiff === 1) label = "昨天";
      else if (dayDiff > 1 && dayDiff < 7) label = dayDiff + " 天前";
      // A knowledge base keeps notes for years, so an older day has to name its
      // year: "3月15日" for a 2025 note would be indistinguishable from this
      // year's. This year stays compact; earlier years lead with the year.
      else if (created.getFullYear() === today.getFullYear())
        label = (created.getMonth() + 1) + "月" + pad(created.getDate()) + "日";
      else
        label =
          created.getFullYear() +
          "年" +
          (created.getMonth() + 1) +
          "月" +
          pad(created.getDate()) +
          "日";
      bucket = { key, label, memos: [] };
      index.set(key, bucket);
      groups.push(bucket);
    }
    bucket.memos.push(memo);
  }

  return groups;
}

/**
 * Parses a timestamp, rejecting dates that JS silently overflows.
 * new Date("2026-02-30") rolls over to March 2, which would file a February
 * memo under the wrong day.
 *
 * The overflow check has to compare like with like. An explicit offset ("Z" or
 * "+08:00") fixes the instant, so its calendar parts are read back in UTC; a
 * bare "2026-12-08T09:00:00" is local, so they are read back locally. Comparing
 * a UTC-stamped day against the local date rejected every valid timestamp that
 * fell on a different calendar day once converted — which in Beijing is most of
 * the day, and made those memos disappear from the timeline entirely.
 */
function parseDate(value) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})/.exec(value);
  if (!iso) return date;

  const [, y, m, d, hh, mm] = iso;
  const offset = /([+-])(\d{2}):(\d{2})$/.exec(value);
  if (/Z$/i.test(value)) {
    // "…Z" is UTC; the regex above already captured the fields.
    if (
      Number(y) !== date.getUTCFullYear() ||
      Number(m) - 1 !== date.getUTCMonth() ||
      Number(d) !== date.getUTCDate()
    ) {
      return null;
    }
    return date;
  }
  if (offset) {
    // An explicit non-UTC offset shifts the instant, so the fields as written
    // are not the fields the instant lands on. Trust the parsed instant.
    return date;
  }
  if (
    Number(y) !== date.getFullYear() ||
    Number(m) - 1 !== date.getMonth() ||
    Number(d) !== date.getDate() ||
    Number(hh) !== date.getHours() ||
    Number(mm) !== date.getMinutes()
  ) {
    return null;
  }
  return date;
}

/** "09:24" style clock for a memo timestamp. */
function clockTime(value) {
  const date = parseDate(value);
  if (!date) return "";
  return pad(date.getHours()) + ":" + pad(date.getMinutes());
}

/**
 * Inserts a "#tag" into `content` at `cursor`, without duplicating one that is
 * already there.
 *
 * The tag bar offers the account's existing tags so a note can be filed under a
 * label it already uses, instead of retyping "#work" and risking a near-miss
 * that fragments the tag. Inserting is idempotent: tapping a tag the text
 * already carries leaves it untouched rather than doubling the token, so a
 * double-tap is harmless. The tag is spliced at the caret, and a space is put
 * before it only when the text does not already end on whitespace, so the new
 * token lands at a word boundary and is recognised by extractTags().
 *
 * `cursor` is clamped into the string; a missing or out-of-range value appends.
 */
function insertTag(content, tag, cursor) {
  const text = typeof content === "string" ? content : "";
  const name = typeof tag === "string" ? tag.trim().replace(/^#*/, "").toLowerCase() : "";
  if (!name) return { content: text, cursor: text.length };
  const token = "#" + name.slice(0, TAG_MAX);
  // Already present as a whole tag: leave the text exactly as it is.
  const existing = /(^|[^\w#])#([^\s#]+)/g;
  let match;
  while ((match = existing.exec(text)) !== null) {
    if (match[2].toLowerCase().slice(0, TAG_MAX) === name) {
      return { content: text, cursor: text.length };
    }
  }
  let at = Number.isFinite(cursor) ? Math.max(0, Math.min(cursor, text.length)) : text.length;
  const prefix = at > 0 && !/\s$/.test(text.slice(0, at)) ? " " : "";
  const next = text.slice(0, at) + prefix + token + text.slice(at);
  return { content: next, cursor: at + prefix.length + token.length };
}

/**
 * Replaces Markdown image syntax with a short placeholder.
 *
 * The timeline card is a plain-text preview, so a raw "![图片](/api/media/...)"
 * would be noise there; the detail page renders the image itself. The text is
 * otherwise left exactly as written.
 */
function stripImages(content) {
  const text = typeof content === "string" ? content : "";
  return text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, "🖼 图片");
}

/** URL suffix checks for the media attachments that are not pictures. */
const AUDIO_URL = /\.(mp3|m4a|ogg|wav)(?:[?#]|$)/i;
const IMAGE_URL = /\.(png|jpe?g|gif|webp)(?:[?#]|$)/i;
const ATTACHMENT_URL =
  /\.(pdf|txt|md|csv|json|zip|docx?|xlsx?|pptx?|mp3|m4a|ogg|wav)(?:[?#]|$)/i;

function mediaLabel(label, url) {
  const cleaned = String(label || "")
    .replace(/^(?:📎|🎵)\s*/, "")
    .trim();
  if (cleaned) return cleaned;
  const path = String(url || "").split(/[?#]/)[0];
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name || "附件";
}

/**
 * Lists the file/audio attachments a memo body links to.
 *
 * The detail page cannot rely on rich-text links being tappable, so it shows
 * these as its own controls. Image markers are skipped — the renderer already
 * draws those. Only the app's own media route and absolute http(s) URLs count,
 * so a note cannot talk the page into opening anything else.
 */
function extractAttachments(content) {
  const text = typeof content === "string" ? content : "";
  const pattern = /\[([^\]\n]*)\]\(([^)\s]+)\)/g;
  const found = [];
  let match = pattern.exec(text);
  while (match !== null) {
    const url = match[2];
    const allowed =
      /^\/api\/media\//i.test(url) ||
      (/^https?:\/\//i.test(url) && ATTACHMENT_URL.test(url));
    if (allowed && !IMAGE_URL.test(url) && found.length < 20) {
      const already = found.some((item) => item.url === url);
      if (!already) {
        found.push({
          name: mediaLabel(match[1], url),
          url,
          kind: AUDIO_URL.test(url) ? "audio" : "file",
        });
      }
    }
    match = pattern.exec(text);
  }
  return found;
}

/**
 * Replaces attachment links with a compact "📎 name" marker for the timeline
 * preview. The detail page shows the real controls; a card only needs a hint
 * that the note carries a file.
 */
function stripAttachments(content) {
  const text = typeof content === "string" ? content : "";
  return text.replace(/\[([^\]\n]*)\]\(([^)\s]+)\)/g, (whole, label, url) => {
    const isMedia = /^\/api\/media\//i.test(url);
    const isAttachment = /^https?:\/\//i.test(url) && ATTACHMENT_URL.test(url);
    if (!isMedia && !isAttachment) return whole;
    if (IMAGE_URL.test(url)) return whole;
    return "📎 " + mediaLabel(label, url);
  });
}

/**
 * Inserts a block (such as an image) at `cursor`, putting it on its own lines.
 *
 * The image marker is a block, not an inline token: splicing it between two
 * words without newlines would leave it mid-paragraph, which both Markdown
 * renderers would still parse but a reader would see as one run-on line.
 */
function insertBlock(content, block, cursor) {
  const text = typeof content === "string" ? content : "";
  const value = typeof block === "string" ? block : "";
  if (!value) return { content: text, cursor: text.length };
  const at = Number.isFinite(cursor)
    ? Math.max(0, Math.min(cursor, text.length))
    : text.length;
  const before = text.slice(0, at);
  const after = text.slice(at);
  const lead = before && !/\n$/.test(before) ? "\n" : "";
  const trail = after && !/^\n/.test(after) ? "\n" : "";
  return {
    content: before + lead + value + trail + after,
    cursor: (before + lead + value + trail).length,
  };
}

/**
 * A human-readable timestamp for a saved moment, mirroring the web's
 * formatTime(): "刚刚" / "N 分钟前" / "N 小时前" for recent edits, then a date
 * that names the year only when it is not this year — a knowledge base keeps
 * history for years, so "03/15" for a 2025 edit would be indistinguishable
 * from this year's. The history panel showed the raw ISO string otherwise.
 *
 * `now` is injectable for tests; it defaults to the current instant.
 */
function formatTime(value, now) {
  const date = parseDate(value);
  if (!date) return typeof value === "string" ? value : "";
  const reference = now ? new Date(now) : new Date();
  const diff = (reference.getTime() - date.getTime()) / 1000;
  if (diff >= 0 && diff < 60) return "刚刚";
  if (diff >= 0 && diff < 3600) return Math.floor(diff / 60) + " 分钟前";
  if (diff >= 0 && diff < 86400) return Math.floor(diff / 3600) + " 小时前";
  const sameYear = date.getFullYear() === reference.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const time = pad(date.getHours()) + ":" + pad(date.getMinutes());
  const datePart = sameYear ? month + "/" + day : date.getFullYear() + "/" + month + "/" + day;
  return datePart + " " + time;
}

/**
 * A memo longer than this is shown collapsed in the timeline: a single long
 * note can run to the 20000-character cap, and rendering it whole makes the
 * card tall enough to slow a scroll through pages of notes. The threshold is
 * generous — a short note is never truncated — so it only ever bites on the
 * handful of genuinely long memos.
 */
const COLLAPSE_MAX = 200;

/**
 * Shortens a long memo for display, cutting on a line or word boundary so the
 * preview does not end mid-sentence or mid-word when it can be avoided. Returns
 * { text, truncated }: `text` is what to render, and `truncated` says whether a
 * "展开" control is needed. A memo at or under the cap is returned untouched.
 */
function collapseText(value, max) {
  const text = typeof value === "string" ? value : "";
  const limit = Number.isFinite(max) ? max : COLLAPSE_MAX;
  if (text.length <= limit) return { text, truncated: false };
  // Prefer to break on a newline so a multi-line note keeps its shape; fall
  // back to a space, then to a hard cut, so any text collapses cleanly.
  let cut = text.slice(0, limit);
  const newline = cut.lastIndexOf("\n");
  if (newline > limit * 0.6) cut = cut.slice(0, newline);
  else {
    const space = cut.lastIndexOf(" ");
    if (space > limit * 0.6) cut = cut.slice(0, space);
  }
  return { text: cut.replace(/\s+$/, "") + "…", truncated: true };
}

module.exports = {
  extractTags,
  splitQuery,
  groupByDay,
  clockTime,
  parseDate,
  insertTag,
  stripImages,
  stripAttachments,
  extractAttachments,
  insertBlock,
  formatTime,
  TAG_MAX,
  COLLAPSE_MAX,
  collapseText,
};

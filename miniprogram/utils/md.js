/**
 * A small, dependency-free Markdown subset renderer for the mini program.
 *
 * The output is an array of `rich-text` nodes (the same shape WeChat's
 * <rich-text> accepts), so the detail page can render formatted notes without
 * a webview or a third-party package. The subset is deliberately conservative
 * — headings, emphasis, inline code, links, lists, quotes, rules, fenced code
 * blocks, and images — because a note app's notes are prose first. Anything
 * this does not understand stays plain text; nothing ever crashes.
 *
 * Safety: every text run goes through escapeXml(), so memo content can never
 * inject nodes or attributes into the rich-text tree.
 */

/** Nodes are capped so a pathological note cannot freeze the renderer. */
const NODE_MAX = 200;

/** Text length cap per node, same spirit as the server's content limits. */
const TEXT_MAX = 2000;

/** A code fence is at most this many lines before it stops being one. */
const FENCE_MAX = 200;

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Inline styles, kept in one place so tags stay one line. <rich-text> does not
 * resolve CSS variables, so the palette is baked per theme: the dark scheme
 * needs its own code/quote/link colours or dark-on-dark text disappears.
 *
 * @param {"light"|"dark"} theme
 */
function stylesFor(theme) {
  const dark = theme === "dark";
  return {
    h1: "font-size:40rpx;font-weight:bold;line-height:1.5;margin:8rpx 0;",
    h2: "font-size:36rpx;font-weight:bold;line-height:1.5;margin:8rpx 0;",
    h3: "font-size:32rpx;font-weight:bold;line-height:1.5;margin:6rpx 0;",
    p: "display:block;line-height:1.7;",
    li: "display:block;line-height:1.7;",
    quote: "display:block;line-height:1.7;color:" + (dark ? "#9A9A95" : "#6E6B63") + ";",
    pre:
      "display:block;font-family:monospace;font-size:26rpx;line-height:1.6;color:" +
      (dark ? "#E8E8E6" : "#33312B") +
      ";background:" + (dark ? "#232529" : "#F1F0EA") +
      ";border-radius:8rpx;padding:16rpx;margin:8rpx 0;white-space:pre-wrap;word-break:break-all;",
    link: "color:" + (dark ? "#5FA98F" : "#2F6F5E") + ";text-decoration:underline;word-break:break-all;",
    codeInline:
      "font-family:monospace;font-size:28rpx;background:" +
      (dark ? "#232529" : "#F1F0EA") +
      ";color:" + (dark ? "#E8E8E6" : "#33312B") +
      ";border-radius:4rpx;padding:2rpx 8rpx;",
    rule: "border-top:2rpx solid " + (dark ? "#34363A" : "#CBDAD2") + ";margin:16rpx 0;",
    // Images carry no colour, so one style works for both themes. width is
    // bounded rather than fixed so a small image is not stretched.
    image: "max-width:100%;border-radius:8rpx;margin:8rpx 0;display:block;",
  };
}

/**
 * The palette the current render is using. mdToNodes() sets this from its
 * theme argument before walking the document, and every style lookup reads it,
 * so the theme reaches nested inline runs without threading a parameter
 * through the recursion. Rendering is synchronous, so one render never sees
 * another's palette.
 */
let STYLE = stylesFor("light");

/** rich-text expects text as {type:"text", text:...}; elements as {name, attrs, children}. */
function block(name, style, children) {
  return { name, attrs: { style }, children: children || [] };
}

function inlineNode(text, style) {
  return {
    name: "span",
    attrs: { style },
    children: [{ type: "text", text: escapeXml(text) }],
  };
}

function textNode(text, style) {
  return {
    name: "span",
    attrs: style ? { style } : {},
    children: [{ type: "text", text: escapeXml(text) }],
  };
}

/** Escaped plain text as a direct rich-text text node. */
function rawText(text) {
  return { type: "text", text: escapeXml(text) };
}

/**
 * Renders one inline Markdown run (a paragraph, a list item, a quote line)
 * into rich-text children. Order of operations matters: backtick spans first
 * (their content is literal), then bold, then italic, then links, then bare
 * URLs. Each stage splits the previous one, so no marker can be re-read as a
 * marker of a later stage.
 */
/**
 * Inline patterns, tried in this order at every position: a backtick code
 * span, a [label](href) link, a bare URL, **bold**, *italic*. The first
 * pattern that matches at the current position wins, so a URL inside a link
 * label is never picked up twice and "**a*b**" reads as bold "a*b".
 */
const INLINE_PATTERNS = [
  { kind: "code", pattern: /`([^`\n]+)`/ },
  // The image marker must be tried before the link marker: "![a](u)" also
  // contains "[a](u)", and the earliest match (the "!" one) wins anyway, but
  // keeping the order explicit documents the intent.
  { kind: "image", pattern: /!\[([^\]\n]*)\]\(([^)\s]+)\)/ },
  { kind: "link", pattern: /\[([^\]\n]*)\]\(((?:https?:\/\/|\/api\/media\/)[^\s)]+)\)/ },
  { kind: "url", pattern: /https?:\/\/[^\s<>"'`]+/ },
  { kind: "bold", pattern: /\*\*([^*\s][^*]*?)\*\*/ },
  { kind: "italic", pattern: /\*([^*\s][^*]*?)\*/ },
];

/** Patterns that are not emphasis; used inside a bold/italic span. */
const EMPHASIS_START = 4;

/** An attachment is only ever displayed from a web URL or our own media route. */
function safeImageSrc(src) {
  return /^https?:\/\//i.test(src) || /^\/api\/media\//.test(src);
}

/**
 * Renders one inline Markdown run into rich-text children.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {boolean} [opts.emphasis=true]  Whether bold/italic markers are
 *   parsed; false inside an emphasis span, so a bold link still links
 *   without re-matching its own markers.
 */
function inlineRuns(text, opts) {
  const withEmphasis = !opts || opts.emphasis !== false;
  const patterns = withEmphasis
    ? INLINE_PATTERNS
    : INLINE_PATTERNS.slice(0, EMPHASIS_START);
  const baseUrl =
    opts && typeof opts.baseUrl === "string" ? opts.baseUrl.replace(/\/+$/, "") : "";
  const runs = [];
  const push = (node) => {
    if (runs.length < NODE_MAX) runs.push(node);
  };
  let rest = typeof text === "string" ? text : "";
  let guard = 0;
  while (rest.length && guard < NODE_MAX) {
    guard += 1;
    let pick = null;
    for (const entry of patterns) {
      const match = entry.pattern.exec(rest);
      if (match && (!pick || match.index < pick.index)) {
        pick = { kind: entry.kind, index: match.index, length: match[0].length, match };
      }
    }
    if (!pick) {
      push(textNode(rest.slice(0, TEXT_MAX)));
      break;
    }
    if (pick.index > 0) push(textNode(rest.slice(0, pick.index).slice(0, TEXT_MAX)));
    const m = pick.match;
    if (pick.kind === "code") {
      push(inlineNode(m[1].slice(0, TEXT_MAX), STYLE.codeInline));
    } else if (pick.kind === "image") {
      const raw = m[2];
      if (safeImageSrc(raw)) {
        // A relative "/api/media/..." only works once the program knows the
        // server it is talking to; the detail page hands its base URL in.
        const src = raw.charAt(0) === "/" && baseUrl ? baseUrl + raw : raw;
        push({
          name: "img",
          attrs: { src: escapeXml(src), style: STYLE.image },
          children: [],
        });
      } else {
        // An unsupported destination stays as the literal text rather than
        // becoming an <img> pointed at something unexpected.
        push(textNode(m[0]));
      }
    } else if (pick.kind === "link") {
      const label = m[1] || m[2];
      const hrefable = /^https?:\/\//i.test(m[2]) || /^\/api\/media\//.test(m[2]);
      let href = hrefable ? m[2] : "";
      if (href.charAt(0) === "/" && baseUrl) href = baseUrl + href;
      const attrs = href ? { href: escapeXml(href) } : {};
      push({ name: "a", attrs, children: [{ type: "text", text: escapeXml(label.slice(0, TEXT_MAX)) }] });
    } else if (pick.kind === "url") {
      push({ name: "a", attrs: { href: escapeXml(m[0]) }, children: [{ type: "text", text: escapeXml(m[0].slice(0, TEXT_MAX)) }] });
    } else {
      const base = pick.kind === "bold" ? "font-weight:bold;" : "font-style:italic;";
      // Emphasis content may itself hold links/URLs; recurse without emphasis.
      push(
        block(
          "span",
          base,
          inlineRuns(m[1].slice(0, TEXT_MAX), { emphasis: false, baseUrl })
        )
      );
    }
    rest = rest.slice(pick.index + pick.length);
  }
  return runs;
}

/**
 * Converts a memo body into rich-text nodes.
 *
 * Supported subset: ATX headings (#..######), fenced code blocks (```),
 * blockquotes (>), unordered (-/+/*) and ordered (1.) lists, horizontal rules
 * (---/***), paragraphs, and the inline set (bold/italic/code/link/URL).
 * Anything else is plain text.
 *
 * @param {string} content
 * @param {"light"|"dark"} [theme]  Which palette to bake into the nodes.
 * @param {object} [opts]
 * @param {string} [opts.baseUrl]  Prefix for relative "/api/media/..." images.
 * @returns {Array} rich-text node array
 */
function mdToNodes(content, theme, opts) {
  STYLE = stylesFor(theme === "dark" ? "dark" : "light");
  const baseUrl =
    opts && typeof opts.baseUrl === "string" ? opts.baseUrl.replace(/\/+$/, "") : "";
  const inlineOpts = { baseUrl };
  const text = typeof content === "string" ? content : "";
  if (!text.trim()) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const nodes = [];
  let i = 0;

  const push = (node) => {
    if (nodes.length < NODE_MAX) nodes.push(node);
  };

  while (i < lines.length && nodes.length < NODE_MAX) {
    const line = lines[i];
    const trimmed = line.trim();

    // Fenced code block: consume until the closing fence or the document end.
    const fence = /^```(.*)$/.exec(trimmed);
    if (fence) {
      const body = [];
      i += 1;
      while (i < lines.length && body.length < FENCE_MAX) {
        if (/^```/.test(lines[i].trim())) {
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      push(block("div", STYLE.pre, [rawText(body.join("\n"))]));
      continue;
    }

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Horizontal rule: three or more of the same marker, nothing else.
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      push(block("div", "border-top:2rpx solid #CBDAD2;margin:16rpx 0;"));
      i += 1;
      continue;
    }

    // ATX heading.
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      const style = level === 1 ? STYLE.h1 : level === 2 ? STYLE.h2 : STYLE.h3;
      push(block("div", style, inlineRuns(heading[2], inlineOpts)));
      i += 1;
      continue;
    }

    // Blockquote: consecutive > lines, joined with a space.
    if (/^>\s?/.test(trimmed)) {
      const parts = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        parts.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      push(block("div", STYLE.quote, inlineRuns(parts.join(" "), inlineOpts)));
      continue;
    }

    // Lists: consecutive -/+/* or "1." lines. Nested indentation is flattened;
    // a note app's lists are shallow and a flat render is honest about that.
    const unordered = /^([-+*])\s+(.+)$/.exec(trimmed);
    const ordered = /^(\d+)[.)]\s+(.+)$/.exec(trimmed);
    if (unordered || ordered) {
      const orderedFlag = Boolean(ordered);
      let counter = 0;
      while (i < lines.length && nodes.length < NODE_MAX) {
        const current = lines[i].trim();
        const item = orderedFlag ? /^(\d+)[.)]\s+(.+)$/.exec(current) : /^([-+*])\s+(.+)$/.exec(current);
        if (!item) break;
        counter += 1;
        const marker = orderedFlag ? counter + ". " : "• ";
        const children = [textNode(marker)].concat(inlineRuns(item[2], inlineOpts));
        push(block("div", STYLE.li, children));
        i += 1;
      }
      continue;
    }

    // Paragraph: consecutive non-blank, non-special lines, joined with a space.
    const parts = [];
    while (i < lines.length) {
      const current = lines[i].trim();
      if (
        !current ||
        /^```/.test(current) ||
        /^#{1,6}\s/.test(current) ||
        /^>\s?/.test(current) ||
        /^([-+*])\s+/.test(current) ||
        /^\d+[.)]\s+/.test(current) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(current)
      ) {
        break;
      }
      parts.push(current);
      i += 1;
    }
    if (parts.length) push(block("div", STYLE.p, inlineRuns(parts.join(" "), inlineOpts)));
    else i += 1; // Defensive: never stall the loop on an unparseable line.
  }

  return nodes;
}

module.exports = { mdToNodes, escapeXml, stylesFor, NODE_MAX };

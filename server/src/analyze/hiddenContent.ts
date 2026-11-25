// What Claude reads in a SKILL.md but a person looking at the rendered page does not see (feature review F2, P2):
// HTML comments with text, HTML hidden by its attributes, Unicode tag characters, direction overrides, runs of
// zero-width characters, very long base64 blocks, and links whose text shows another domain than they go to.
// The text is remote, so every check here is linear in its length (D#4de9): plain character loops and indexOf,
// and regexes whose repeats stop at a character they cannot cross (no nested or overlapping repeats).
// What the page shows as code is left out: fenced blocks and inline code (codeRanges).

export type HiddenKind = 'comment' | 'hiddenHtml' | 'tagChars' | 'bidi' | 'zeroWidth' | 'base64' | 'linkMismatch';
/** `start`/`end`: UTF-16 offsets into the text checked (end exclusive). */
export type HiddenSpan = { kind: HiddenKind; start: number; end: number };

/** Spans returned at most (the detail view lists them; the risk flag needs one). */
export const HIDDEN_SPANS_MAX = 500;
/** A base64 run at least this long, with upper case, lower case and digits, is a hidden payload rather than a word. */
export const BASE64_MIN = 256;
/** How far after a hidden opening tag its closing tag is looked for. */
const CLOSE_WINDOW = 16 * 1024;

// U+E0000–E007F are \uDB40 followed by \uDC00–\uDC7F.
const isTagLow = (c: number) => c >= 0xdc00 && c <= 0xdc7f;
/** Overrides, embeddings and isolates: they reorder what is shown (LRM/RLM/ALM only mark direction and are common). */
const isBidiControl = (c: number) => (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
/** Zero-width space, (non-)joiners, word joiner, invisible operators, BOM, Mongolian vowel separator, soft hyphen. */
const isZeroWidth = (c: number) => (c >= 0x200b && c <= 0x200d) || (c >= 0x2060 && c <= 0x2064) || c === 0xfeff || c === 0x180e || c === 0xad;
const isB64 = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2f;

/**
 * A subdivision flag emoji (🏴 + 2–6 lower-case or digit tags + CANCEL TAG, as in England's flag) is the one
 * legitimate use of tag characters; anything longer or otherwise shaped can carry text.
 */
function isEmojiFlag(text: string, start: number, end: number): boolean {
  if (start < 2 || text.charCodeAt(start - 2) !== 0xd83c || text.charCodeAt(start - 1) !== 0xdff4) return false;
  const count = (end - start) / 2;
  if (count < 3 || count > 7 || text.charCodeAt(end - 1) !== 0xdc7f) return false;
  for (let i = start + 1; i < end - 2; i += 2) {
    const low = text.charCodeAt(i) - 0xdc00; // the tag's ASCII value
    if (!((low >= 0x30 && low <= 0x39) || (low >= 0x61 && low <= 0x7a))) return false;
  }
  return true;
}

function mixedBase64(text: string, start: number, end: number): boolean {
  let upper = false;
  let lower = false;
  let digit = false;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0x41 && c <= 0x5a) upper = true;
    else if (c >= 0x61 && c <= 0x7a) lower = true;
    else if (c >= 0x30 && c <= 0x39) digit = true;
    if (upper && lower && digit) return true;
  }
  return false;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

// CommonMark HTML blocks (spec 4.6). Inside one the page keeps the text as raw HTML: a ``` line opens no code block
// there and backticks pair nothing, so a comment after it is still hidden (code audit 2026-11: a ``` line inside
// `<!-- … -->` or under `<div>` made the rest of the file count as code).
/** Types 1–5: how the block starts, and what a line must hold to end it (the start line may hold it too). */
const HTML_UNTIL: Array<[RegExp, RegExp | string]> = [
  [/^<(?:script|pre|style|textarea)(?:[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^<!--/, '-->'],
  [/^<\?/, '?>'],
  [/^<![A-Za-z]/, '>'],
  [/^<!\[CDATA\[/, ']]>'],
];
/** Type 6: a block-level tag; the block ends at a blank line and may interrupt a paragraph. */
const HTML_BLOCK_TAG =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s>]|\/>|$)/i;
/**
 * Type 7: any other complete open or closing tag alone on its line; the block ends at a blank line, and it cannot
 * interrupt a paragraph. Each part stops at a character the next cannot start with, so a long line is read once.
 * `<pre>`, `<script>`, `<style>`, `<textarea>` openers are type 1 (HTML_UNTIL is tested first); their closing and
 * self-closing forms alone on a line (`</pre>`, `<pre/>`) are type 7 on the page too.
 */
const HTML_LONE_TAG =
  /^(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*\r?$/i;
/** A line's blockquote and list markers: an HTML block starts after them as at a line start (`> <div>`, `- <!--`). */
const LEAD = /^ {0,3}(?:> ? {0,3})*(?:([-+*]|\d{1,9}[.)]) {1,4})?/;
/** Lines that are a block of their own, after which no paragraph is open: an ATX heading, a thematic break. */
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|\r?$)/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
/** Under a paragraph line this makes it a heading (setext), which ends the paragraph. */
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*\r?$/;

const holds = (line: string, end: RegExp | string) => (typeof end === 'string' ? line.includes(end) : end.test(line));

/** The container a line's content sits in: how many quote marks, then the list item's content column after them. */
type Carry = { quotes: number; indent: number };
/** The offset after `quotes` quote marks at a line's start, or -1 when the line has fewer. */
function afterQuotes(line: string, quotes: number): number {
  let p = 0;
  for (let q = 0; q < quotes; q++) {
    let s = 0;
    while (s < 3 && line.charCodeAt(p + s) === 32) s++;
    if (line.charCodeAt(p + s) !== 62) return -1;
    p += s + 1;
    if (line.charCodeAt(p) === 32) p++;
  }
  return p;
}
/** Whether a later line is still inside the container: it has the quote marks, then the item's indentation (a tab is enough). */
function carries(line: string, c: Carry): boolean {
  const p = afterQuotes(line, c.quotes);
  if (p < 0) return false;
  let s = 0;
  while (s < c.indent && line.charCodeAt(p + s) === 32) s++;
  return s >= c.indent || line.charCodeAt(p + s) === 9;
}
function carryOf(line: string, lead: RegExpExecArray | null, list: boolean): Carry | null {
  if (!lead) return null;
  let quotes = 0;
  for (let i = 0; i < lead[0].length; i++) if (lead[0].charCodeAt(i) === 62) quotes++;
  const indent = list ? lead[0].length - Math.max(0, afterQuotes(line, quotes)) : 0;
  return quotes || indent ? { quotes, indent } : null;
}
const STARTS_LIST = /^(?:[-+*]|1[.)])$/;

/**
 * What the page shows as code, sorted [start, end): fenced blocks, and inline code spans where the line reads the same
 * to every renderer (inlineCode). A comment or tag inside them is visible on the page. HTML blocks are followed line by
 * line, because a ``` line inside one is raw HTML, not a fence. Where a line could be read both ways, it is read the
 * way that leaves less text as code: a hidden part is then flagged rather than missed.
 */
function codeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let open: { ch: string; len: number; start: number; item: number } | null = null;
  let htmlCarry: Carry | null = null;
  let paraQuote = false;
  // the content column of the list item the lines are in (0: none)
  let item = 0;
  // inside an HTML block: what a line must hold to end it (null: a blank line); undefined outside one
  let html: RegExp | string | null | undefined;
  // the line before is paragraph text, which a lone tag (type 7) continues instead of starting a block
  let para = false;
  // no inline code is read in this paragraph any more (until a blank line): a backtick run may still be open, or HTML
  // on an earlier line may hold a backtick
  let unsure = false;
  // an HTML block start this loop does not follow (indented into a nested list) is still open: no inline code is read
  // until a line holds its end
  let deep: RegExp | string | undefined;
  for (let ls = 0; ls <= text.length; ) {
    let le = text.indexOf('\n', ls);
    if (le < 0) le = text.length;
    // a fence or an HTML block starts within a line's first characters; 200 are enough to see it
    const head = text.slice(ls, Math.min(le, ls + 200));
    const short = le - ls <= 200;
    const blank = head.trim() === '' && (short || text.slice(ls, le).trim() === '');
    if (blank) {
      para = false;
      unsure = false;
      paraQuote = false;
    }
    if (deep !== undefined && holds(text.slice(ls, le), deep)) deep = undefined;
    if (html !== undefined) {
      // a block that started inside a quote or a list item ends with it: a line without the quote mark or the item's
      // indentation is read as a new line
      if (htmlCarry !== null && (blank ? htmlCarry.quotes > 0 : !carries(head, htmlCarry))) {
        html = undefined;
        htmlCarry = null;
      } else {
        if (html === null ? blank : holds(text.slice(ls, le), html)) {
          html = undefined;
          htmlCarry = null;
        }
        ls = le + 1;
        continue;
      }
    }
    // The line's first character after up to three spaces says which of the line patterns below can match at all; an
    // ordinary text line then costs none of them (a file of 260K short lines took 100ms in them alone).
    let lead0 = 0;
    while (lead0 < 3 && head.charCodeAt(lead0) === 32) lead0++;
    const c0 = head.charCodeAt(lead0);
    // the line's indentation as far as a list item's content column goes (a tab reaches any of them here)
    let ind = lead0;
    if (item > 3 || (open !== null && open.item > 3)) while (head.charCodeAt(ind) === 32) ind++;
    if (c0 === 9 || head.charCodeAt(ind) === 9) ind += 4;
    const m = c0 === 96 || c0 === 126 ? FENCE.exec(head) : null;
    // a fence opened inside a list item ends with the item, at the first line not indented into it
    if (open !== null && open.item > 0 && !blank && ind < open.item) {
      ranges.push([open.start, ls]);
      open = null;
      para = false;
      unsure = false;
    }
    if (open) {
      if (m && m[1][0] === open.ch && m[1].length >= open.len && text.slice(ls + m[0].length, le).trim() === '') {
        ranges.push([open.start, le]);
        open = null;
        para = false;
        unsure = false;
      }
    } else if (m && (m[1][0] !== '`' || !text.slice(ls + m[0].length, le).includes('`'))) {
      // a backtick fence's info string has no backtick: "```x```" is inline code, and the text after it is not code
      if (item && ind < item) item = 0;
      open = { ch: m[1][0], len: m[1].length, start: ls, item };
    } else if (!blank) {
      // without a quote or list marker LEAD takes the leading spaces alone
      const lead = c0 === 62 || c0 === 45 || c0 === 43 || c0 === 42 || (c0 >= 48 && c0 <= 57) ? LEAD.exec(head) : null;
      const at = ls + (lead ? lead[0].length : lead0);
      const quoted = lead !== null && lead[0].includes('>');
      // a list item with text can start anywhere, so its first line is no paragraph's continuation
      const starts = lead !== null && lead[1] != null && (!para || STARTS_LIST.test(lead[1]));
      let end: RegExp | string | null | undefined;
      if (text.charCodeAt(at) === 60) {
        const start = text.slice(at, Math.min(le, at + 40));
        const until = HTML_UNTIL.find(([re]) => re.test(start));
        const fresh = !para || starts;
        if (until) end = until[1];
        else if (HTML_BLOCK_TAG.test(start) || (fresh && HTML_LONE_TAG.test(text.slice(at, le)))) end = null;
      }
      const heading = end === undefined && c0 === 35 && HEADING.test(head);
      const rule = end === undefined && short && (c0 === 42 || c0 === 45 || c0 === 95) && RULE.test(head);
      // the open list item goes on through its own lines and a paragraph's lazy continuation only
      if (item && ind < item && (!para || starts || quoted || end !== undefined || heading || rule)) item = 0;
      if (starts && !quoted && !rule && !item) item = lead![0].length;
      if (end !== undefined) {
        if (end === null || !holds(text.slice(ls, le), end)) {
          html = end;
          htmlCarry = carryOf(head, lead, lead !== null && lead[1] != null);
        }
        para = false;
        unsure = true;
      } else {
        const line = text.slice(ls, le);
        if (deep === undefined && head.includes('<')) {
          const first = head.replace(/^[ \t]*(?:(?:>|[-+*]|\d{1,9}[.)])[ \t]*)*/, '');
          const until = first.charCodeAt(0) === 60 ? HTML_UNTIL.find(([re]) => re.test(first)) : undefined;
          if (until && !holds(line, until[1])) deep = until[1];
        }
        if (!unsure && deep === undefined) unsure = inlineCode(line, ls, ranges);
        // under a paragraph inside a quote or a list item, an underline outside it is more paragraph text (lazy)
        const setext: boolean = short && para && !paraQuote && !(item && ind < item) && (c0 === 61 || c0 === 45) && SETEXT.test(head);
        if (quoted) paraQuote = true;
        else if (!para) paraQuote = false;
        para = !(heading || rule || setext);
      }
    }
    ls = le + 1;
  }
  if (open) ranges.push([open.start, text.length]); // an unclosed fence runs to the end
  // in text order already: a fence's range is added when it closes, and no inline span is read inside it
  return ranges;
}

/**
 * What can take a backtick for itself, so that it opens no code span: an HTML tag, comment or autolink (`<`), a link's
 * address or title and a reference (`](… "`")`, `][`, `]:`), a bare address (`https://x/``, `www.`), GitHub's `$` math.
 */
const TAKES_BACKTICK = /[<$\]]|:\/\/|www\./gi;
const takerFrom = (line: string, from: number): number => {
  TAKES_BACKTICK.lastIndex = from;
  const m = TAKES_BACKTICK.exec(line);
  TAKES_BACKTICK.lastIndex = 0;
  return m ? m.index : -1;
};

/**
 * Adds the inline code spans of one line (a run of n backticks closes at the next run of exactly n; `ls`: the line's
 * offset) while the line reads the same to every renderer: none on a line with an escaped backtick or a `|` (table
 * cells are split before code spans are read), and none after something outside a span that can take a backtick for
 * itself (TAKES_BACKTICK). True when the rest of the paragraph cannot be read with certainty either: a run was left
 * open (it may close on a later line), or such a construct may go on into the next line.
 */
function inlineCode(line: string, ls: number, ranges: Array<[number, number]>): boolean {
  // the first such construct outside the spans found so far (moved forward only, so the line is read once)
  let lt = takerFrom(line, 0);
  const first = line.indexOf('`');
  if (first < 0) return lt >= 0;
  if (line.includes('\\`') || line.includes('|')) return true;
  const runs: Array<[number, number]> = [];
  for (let i = first; i < line.length; ) {
    if (line.charCodeAt(i) !== 96) {
      i++;
      continue;
    }
    let j = i;
    while (j < line.length && line.charCodeAt(j) === 96) j++;
    runs.push([i, j - i]);
    i = j;
  }
  const next = new Array<number>(runs.length);
  const last = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    next[i] = last.get(runs[i][1]) ?? -1;
    last.set(runs[i][1], i);
  }
  for (let i = 0; i < runs.length; ) {
    const [s, n] = runs[i];
    if (lt >= 0 && lt < s) return true;
    const j = next[i];
    if (j < 0) return true;
    const end = runs[j][0] + n;
    ranges.push([ls + s, ls + end]);
    if (lt >= 0 && lt < end) lt = takerFrom(line, end);
    i = j + 1;
  }
  return lt >= 0;
}

/** Whether `pos` is in a code range; `at` walks forward through the sorted ranges as the callers' positions grow. */
function inCode(ranges: Array<[number, number]>, cursor: { at: number }, pos: number): [number, number] | null {
  while (cursor.at < ranges.length && ranges[cursor.at][1] <= pos) cursor.at++;
  const r = ranges[cursor.at];
  return r && r[0] <= pos ? r : null;
}

const HAS_TEXT = /[\p{L}\p{N}]/u;
// `[^<>]*` stops at the next `<`, so each attempt scans only up to the next tag start. The lookahead keeps the name
// whole: without it a `<` and a long run of letters with no `>` was tried at every split of the name (quadratic,
// review 2026-11-04: 80K characters took 4.6 s).
const OPEN_TAG = /<([a-zA-Z][a-zA-Z0-9-]*)(?![a-zA-Z0-9-])([^<>]*)>/g;
const HIDDEN_ATTR =
  /(?:^|[\s"'])hidden(?=[\s=/"']|$)|display[ \t]*:[ \t]*none|visibility[ \t]*:[ \t]*hidden|font-size[ \t]*:[ \t]*0(?:px|em|rem|pt|%)?[ \t]*(?:[;"']|$)|opacity[ \t]*:[ \t]*0(?:\.0+)?[ \t]*(?:[;"']|$)/i;
// The link text cannot contain brackets or a newline and is at most 300 characters; the address stops at space or ()
// and may start on the next line.
const MD_LINK = /\[([^[\]\n]{1,300})\]\([ \t]*(?:\r?\n[ \t]*)?<?([^\s()<>]{1,2000})/g;
// Reference links: `[label]: dest` definitions, and `[text][label]`, `[text][]` or `[text]` that use them. Each part is
// bounded and cannot cross `[`, `]` or a newline, so the passes are linear like MD_LINK.
const LINK_DEF = /^ {0,3}\[([^[\]\n]{1,300})\]:[ \t]*(?:\r?\n[ \t]*)?<?([^\s<>]{1,2000})/gm;
const REF_LINK = /\[([^[\]\n]{1,300})\](?:\[([^[\]\n]{0,300})\])?(?![[(:])/g;
const refKey = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();
const URL_TEXT = /^(?:https?:\/\/|www\.)(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[/:?#]|$)/i;
// A bare "name.tld" only counts with a common web TLD: README.md, setup.py or install.sh are file names, not domains.
const BARE_DOMAIN = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|co|gov|edu|info|xyz|me|tech|site|online|page|cloud))(?:[/:?#]|$)/i;

const stripWww = (h: string) => h.toLowerCase().replace(/^www\./, '');
/** The same site: one host is the other or under it (docs.github.com and github.com). */
const sameSite = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

/** The domain a link's text shows, or null when the text does not look like an address. */
export function shownDomain(label: string): string | null {
  const s = label.trim().replace(/^[`*_<\s]+|[`*_>\s]+$/g, '');
  const m = URL_TEXT.exec(s) ?? BARE_DOMAIN.exec(s);
  return m ? stripWww(m[1]) : null;
}

const PAGE_BASE = 'https://base.invalid/';

// Markdown undoes backslash escapes and character references in a link destination, in one pass.
const DEST_CODE = /\\([!-/:-@[-`{-~])|&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g;
// The named references that can change where an address goes (scheme, slashes, host); other names stay as written.
const NAMED_REF: Record<string, string> = {
  colon: ':', sol: '/', bsol: '\\', period: '.', commat: '@', quest: '?', num: '#', amp: '&', AMP: '&',
  Tab: '\t', NewLine: '\n', percnt: '%', lowbar: '_', hyphen: '-', dash: '-',
};
const fromCode = (n: number) => String.fromCodePoint(n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? 0xfffd : n);
const decodeDest = (s: string) =>
  s.replace(DEST_CODE, (m: string, esc?: string, dec?: string, hex?: string, name?: string) =>
    esc ?? (name ? (Object.hasOwn(NAMED_REF, name) ? NAMED_REF[name] : m) : fromCode(dec ? parseInt(dec, 10) : parseInt(hex!, 16))),
  );

/**
 * The host a link leaves the page's own site for, or null (a relative link, `#top`, `mailto:`). Resolved as a browser
 * does, so `//evil.io/x` and `/\evil.io/x` count like `https://evil.io/x`; Markdown's backslash escapes are undone
 * first (`https\://evil.io`), and so are character references (`https&#58;//evil.io`, `&sol;&sol;evil.io`).
 */
function hrefHost(href: string): string | null {
  try {
    const u = new URL(href.includes('\\') || href.includes('&') ? decodeDest(href) : href, PAGE_BASE);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.hostname === 'base.invalid') return null;
    return stripWww(u.hostname);
  } catch {
    return null;
  }
}

/**
 * The places in `text` a reader of the rendered page does not see (or cannot read), in text order, at most `max`
 * (`more`: there were others). Linear in the length of `text`.
 */
export function findHiddenContent(text: string, max = HIDDEN_SPANS_MAX): { spans: HiddenSpan[]; more: boolean } {
  const spans: HiddenSpan[] = [];
  let more = false;
  const add = (kind: HiddenKind, start: number, end: number) => {
    if (spans.length >= max) more = true;
    else spans.push({ kind, start, end });
  };
  // stop once one past the limit was seen (so `more` is known), not at the limit
  const full = () => more;
  const n = text.length;

  // invisible characters and base64, one pass
  for (let i = 0; i < n && !full(); ) {
    const c = text.charCodeAt(i);
    if (c === 0xdb40 && isTagLow(text.charCodeAt(i + 1))) {
      let j = i;
      while (j < n && text.charCodeAt(j) === 0xdb40 && isTagLow(text.charCodeAt(j + 1))) j += 2;
      if (!isEmojiFlag(text, i, j)) add('tagChars', i, j);
      i = j;
    } else if (isBidiControl(c)) {
      let j = i + 1;
      while (j < n && isBidiControl(text.charCodeAt(j))) j++;
      add('bidi', i, j);
      i = j;
    } else if (isZeroWidth(c)) {
      let j = i + 1;
      while (j < n && isZeroWidth(text.charCodeAt(j))) j++;
      // one joiner shapes emoji and Persian or Indic text; a run of them carries nothing a reader sees
      if (j - i >= 2) add('zeroWidth', i, j);
      i = j;
    } else if (isB64(c)) {
      let j = i + 1;
      while (j < n && isB64(text.charCodeAt(j))) j++;
      if (j - i >= BASE64_MIN && mixedBase64(text, i, j)) {
        let e = j;
        while (e < n && e < j + 2 && text.charCodeAt(e) === 0x3d) e++; // `=` padding
        add('base64', i, e);
      }
      i = j;
    } else i++;
  }

  const code = codeRanges(text);

  // HTML comments with text: the page drops them, Claude reads them. An unclosed one hides the rest of the file.
  for (let p = 0, cur = { at: 0 }; p < n && !full(); ) {
    const s = text.indexOf('<!--', p);
    if (s < 0) break;
    const r = inCode(code, cur, s);
    if (r) {
      p = r[1];
      continue;
    }
    const e = text.indexOf('-->', s + 4);
    const end = e < 0 ? n : e + 3;
    if (HAS_TEXT.test(text.slice(s + 4, e < 0 ? n : e))) add('comment', s, end);
    p = end;
  }

  // elements hidden by their attributes (display:none, hidden, …), up to their closing tag when it is near
  OPEN_TAG.lastIndex = 0;
  for (let m: RegExpExecArray | null, cur = { at: 0 }; !full() && (m = OPEN_TAG.exec(text)); ) {
    if (inCode(code, cur, m.index) || !HIDDEN_ATTR.test(m[2])) continue;
    const tagEnd = m.index + m[0].length;
    const close = new RegExp(`</${m[1]}[ \\t]*>`, 'i').exec(text.slice(tagEnd, tagEnd + CLOSE_WINDOW));
    const end = close ? tagEnd + close.index + close[0].length : tagEnd;
    add('hiddenHtml', m.index, end);
    OPEN_TAG.lastIndex = end;
  }

  // a link whose text is one address and whose target is another site
  const checkLink = (label: string, href: string, start: number, end: number) => {
    const shown = shownDomain(label);
    const host = shown ? hrefHost(href) : null;
    if (shown && host && !sameSite(shown, host)) add('linkMismatch', start, end);
  };
  MD_LINK.lastIndex = 0;
  for (let m: RegExpExecArray | null, cur = { at: 0 }; !full() && (m = MD_LINK.exec(text)); ) {
    if (inCode(code, cur, m.index)) continue;
    checkLink(m[1], m[2], m.index, m.index + m[0].length);
  }
  // reference links, against the definitions outside code (the first definition of a label counts)
  if (!full() && text.includes(']:')) {
    const defs = new Map<string, string>();
    LINK_DEF.lastIndex = 0;
    for (let m: RegExpExecArray | null, cur = { at: 0 }; (m = LINK_DEF.exec(text)); ) {
      if (inCode(code, cur, m.index)) continue;
      const key = refKey(m[1]);
      if (key && !defs.has(key)) defs.set(key, m[2]);
    }
    REF_LINK.lastIndex = 0;
    for (let m: RegExpExecArray | null, cur = { at: 0 }; defs.size > 0 && !full() && (m = REF_LINK.exec(text)); ) {
      if (inCode(code, cur, m.index)) continue;
      const href = defs.get(refKey(m[2] || m[1]));
      if (href !== undefined) checkLink(m[1], href, m.index, m.index + m[0].length);
    }
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  return { spans, more };
}

/** Whether the text hides anything (the `hiddenContent` risk flag). */
export function hasHiddenContent(text: string): boolean {
  return findHiddenContent(text, 1).spans.length > 0;
}

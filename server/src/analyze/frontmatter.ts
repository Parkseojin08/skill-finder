import { parse } from 'yaml';
import { sanitizeLine, sanitizeName, sanitizeText } from '../util/sanitize.ts';

export type ParsedSkillMd = {
  hasFrontmatter: boolean;
  frontmatter: Record<string, unknown>;
  body: string;
  yamlError: string | null;
  /**
   * The frontmatter was not parsed as YAML (only name/description read): it was over FRONTMATTER_MAX_CHARS, it uses
   * YAML aliases (`&a` … `*a`), which are not resolved, or it has an allowed-tools or hooks key and could not be read
   * even the way Claude Code retries it. Its allowed-tools and hooks are then unknown (`unscanned`).
   */
  frontmatterTooLarge?: boolean;
};

/**
 * YAML is parsed on the main thread; deeply nested frontmatter takes ~0.2s each, so a repo full of them
 * could block the server for minutes. Real frontmatter is far smaller (largest stored: 13.7K chars).
 */
export const FRONTMATTER_MAX_CHARS = 16 * 1024;

const OPEN_WS = /\s*/y;
const CLOSE_REST = /[ \t]*(?:\r?\n|$)/y;

/**
 * Where the frontmatter is, split as Claude Code splits it (`/^---\s*\n([\s\S]*?)---\s*\n?/`): the very first line is
 * `---`, and the block ends at the first `---` after it, wherever that is (`----`, `--- end`, `z: a---`). Found with
 * index scans, not that regex, which is quadratic on `---` and many newlines with no closer. Offsets into `text` (a
 * leading BOM is skipped): the block is [blockStart, close), the body starts at bodyStart (after the rest of the closing
 * line when that is blank, as before). `clean`: the closing `---` is alone on its own line. null: no frontmatter.
 */
export function frontmatterBounds(text: string): { blockStart: number; close: number; bodyStart: number; clean: boolean } | null {
  const at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (!text.startsWith('---', at)) return null;
  OPEN_WS.lastIndex = at + 3;
  OPEN_WS.test(text);
  const nl = text.lastIndexOf('\n', OPEN_WS.lastIndex - 1);
  if (nl < at + 3) return null;
  const close = text.indexOf('---', nl + 1);
  if (close < 0) return null;
  CLOSE_REST.lastIndex = close + 3;
  const rest = CLOSE_REST.test(text);
  const bodyStart = rest ? CLOSE_REST.lastIndex : close + 3;
  return { blockStart: nl + 1, close, bodyStart, clean: rest && text.charCodeAt(close - 1) === 10 };
}

const UNCLEAN_CLOSE = '닫는 ---가 한 줄로 따로 있지 않습니다(Claude Code는 처음 나오는 ---에서 frontmatter를 끝냅니다)';

function regexField(block: string, key: string): string | undefined {
  const m = block.match(new RegExp(`^${key}:[ \\t]*(.+)$`, 'm'));
  if (!m) return undefined;
  return m[1].trim().replace(/^(['"])(.*)\1$/, '$2');
}

/** An anchor (`&name` where a value starts), so an alias in the block may be a real one and not an unquoted `*.md`. */
const YAML_ANCHOR = /(?:^|[\s[{,])&[^\s,[\]{}]/;

/** Claude Code's retry after a YAML error: these characters in an unquoted value, or `: `, make it quote the value. */
const NEEDS_QUOTE = /[{}[\]*&#!|>%@`]|: /;
const TOP_KEY_VALUE = /^([a-zA-Z_-]+):\s+(\S.*)$/;
/** The retry also takes duplicate keys (the last wins), as Claude Code's parser does. */
const LENIENT = { prettyErrors: false, maxAliasCount: 0, uniqueKeys: false } as const;

/**
 * The block as Claude Code rewrites it when its first parse fails: a top-level `key: value` line whose unquoted value
 * holds a YAML special character is quoted (a value already quoted, or a `[…]` that parses as a list, is left), and
 * leading tabs become two spaces each.
 */
function quoteLooseValues(block: string): string {
  let changed = false;
  const lines = block.split('\n').map((full) => {
    const cr = full.endsWith('\r') ? '\r' : '';
    const line = cr ? full.slice(0, -1) : full;
    const m = TOP_KEY_VALUE.exec(line);
    if (!m) return full;
    const v = m[2];
    if (!NEEDS_QUOTE.test(v)) return full;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return full;
    // the probe parse is bounded: a long list is quoted without one
    if (v.startsWith('[') && v.endsWith(']') && v.length <= 2000) {
      try {
        if (Array.isArray(parse(v, LENIENT))) return full;
      } catch {
        // not a list: quoted below
      }
    }
    changed = true;
    return `${m[1]}: "${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"${cr}`;
  });
  const out = changed ? lines.join('\n') : block;
  return out.includes('\t') ? out.replace(/^\t+/gm, (t) => '  '.repeat(t.length)) : out;
}

const isMapping = (v: unknown): v is Record<string, unknown> => v != null && typeof v === 'object' && !Array.isArray(v);
/** A key whose value decides what runs: if the block cannot be read, the skill is not fully checked. */
const RUN_KEY = /^["']?(?:allowed-tools|hooks)["']?[ \t]*:/m;

export function parseSkillMd(raw: string): ParsedSkillMd {
  const text = raw.replace(/^﻿/, '');
  const bounds = frontmatterBounds(text);
  if (!bounds) return { hasFrontmatter: false, frontmatter: {}, body: text, yamlError: null };
  const block = text.slice(bounds.blockStart, bounds.close).replace(/\r?\n$/, '');
  const body = text.slice(bounds.bodyStart);
  const closeError = bounds.clean ? null : UNCLEAN_CLOSE;
  if (block.length > FRONTMATTER_MAX_CHARS) {
    const fallback: Record<string, unknown> = {};
    const name = regexField(block, 'name');
    const description = regexField(block, 'description');
    if (name) fallback.name = name;
    if (description) fallback.description = description;
    const yamlError = `frontmatter가 ${FRONTMATTER_MAX_CHARS / 1024}KB를 넘어 해석하지 않았습니다`;
    return { hasFrontmatter: true, frontmatter: fallback, body, yamlError, frontmatterTooLarge: true };
  }
  try {
    // Aliases are not resolved (maxAliasCount: 0 throws at the first one): a 16KB block of `&a` and 99 `*a` grew to
    // 1.5MB of stored frontmatter, read again for every search result (code audit 2026-11). Real frontmatter has none.
    // Duplicate keys stay an error here (the quality badge reports them); only the retry below takes them.
    const data = parse(block, { prettyErrors: false, maxAliasCount: 0 });
    if (data == null) return { hasFrontmatter: true, frontmatter: {}, body, yamlError: closeError };
    if (typeof data !== 'object' || Array.isArray(data)) {
      return { hasFrontmatter: true, frontmatter: {}, body, yamlError: 'frontmatter가 매핑이 아닙니다' };
    }
    return { hasFrontmatter: true, frontmatter: data as Record<string, unknown>, body, yamlError: closeError };
  } catch (err) {
    const fallback: Record<string, unknown> = {};
    const name = regexField(block, 'name');
    const description = regexField(block, 'description');
    if (name) fallback.name = name;
    if (description) fallback.description = description;
    const unresolved = { hasFrontmatter: true, frontmatter: fallback, body, yamlError: 'frontmatter의 YAML 별칭(&이름, *이름)은 해석하지 않았습니다', frontmatterTooLarge: true };
    // With an anchor in the block the alias may stand for anything (`allowed-tools: *t`), so the skill counts as not
    // fully checked. Claude Code's first parse resolves it, so it does not retry either (a retry would read `*t` as text).
    if (err instanceof ReferenceError && YAML_ANCHOR.test(block)) return unresolved;
    // Without an anchor it is an unquoted `*.md`, which was a YAML error before too.
    const yamlError =
      err instanceof ReferenceError ? 'YAML 별칭(*이름)은 해석하지 않습니다. *로 시작하는 값은 따옴표로 감싸야 합니다' : String((err as Error).message ?? err).split('\n')[0];
    // Claude Code retries a block that does not parse (quoted values, tabs, duplicate keys taken) and uses what it gets,
    // so its allowed-tools and hooks apply. Read it the same way; the strict error stays for the badge and lint.
    const again = quoteLooseValues(block);
    if (again !== block || (err as { code?: string }).code === 'DUPLICATE_KEY') {
      try {
        const data: unknown = parse(again, LENIENT);
        if (isMapping(data)) return { hasFrontmatter: true, frontmatter: data, body, yamlError };
      } catch (retryErr) {
        if (retryErr instanceof ReferenceError && YAML_ANCHOR.test(again)) return unresolved;
      }
    }
    // What it hides is not known when it has a key that decides what runs (parsers differ on broken YAML).
    return { hasFrontmatter: true, frontmatter: fallback, body, yamlError, ...(RUN_KEY.test(block) ? { frontmatterTooLarge: true } : {}) };
  }
}

/** Splits `allowed-tools` given as a YAML list or a comma/space separated string, respecting parentheses. */
export function parseAllowedTools(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ',' || /\s/.test(ch))) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export type SkillMeta = {
  name: string;
  description: string;
  whenToUse: string | null;
  nameFromFrontmatter: string | null;
  descriptionFromFrontmatter: string | null;
  allowedTools: string[];
  hasHooks: boolean;
  frontmatter: Record<string, unknown>;
  body: string;
  bodyLines: number;
  hasFrontmatter: boolean;
  yamlError: string | null;
  frontmatterTooLarge: boolean;
};

const asString = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

function firstBodyLine(body: string): string {
  for (const line of body.split('\n')) {
    const t = line.replace(/^#+\s*/, '').trim();
    if (t) return t;
  }
  return '';
}

const PICKED_FIELDS = [
  'name',
  'description',
  'when_to_use',
  'allowed-tools',
  'disable-model-invocation',
  'user-invocable',
  'hooks',
  'paths',
  'model',
  'context',
  'license',
  'compatibility',
  'metadata',
];

/** Applies Claude Code's defaults: name falls back to the folder, description to the first body line. */
export function extractSkillMeta(raw: string, folderName: string): SkillMeta {
  const parsed = parseSkillMd(sanitizeText(raw));
  const fm = parsed.frontmatter;
  const nameFm = asString(fm.name);
  const descFm = asString(fm.description);
  const picked: Record<string, unknown> = {};
  for (const k of PICKED_FIELDS) if (fm[k] !== undefined) picked[k] = fm[k];
  const body = parsed.body;
  return {
    name: sanitizeName(nameFm ?? folderName),
    description: sanitizeLine(descFm ?? firstBodyLine(body)),
    whenToUse: asString(fm.when_to_use) ? sanitizeLine(fm.when_to_use as string) : null,
    nameFromFrontmatter: nameFm ? sanitizeName(nameFm) : null,
    descriptionFromFrontmatter: descFm ? sanitizeLine(descFm) : null,
    allowedTools: parseAllowedTools(fm['allowed-tools']),
    hasHooks: fm.hooks != null && fm.hooks !== false,
    frontmatter: picked,
    body,
    bodyLines: body.length === 0 ? 0 : body.replace(/\n$/, '').split('\n').length,
    hasFrontmatter: parsed.hasFrontmatter,
    yamlError: parsed.yamlError,
    frontmatterTooLarge: parsed.frontmatterTooLarge === true,
  };
}

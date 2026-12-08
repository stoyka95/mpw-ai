import sanitizeHtml from 'sanitize-html';
import { registrableDomain } from './assess.js';

/**
 * Turns untrusted email content into plain text that is safer to show to a model:
 * invisible characters, hidden HTML, comments and active content are removed, links are shown
 * as `text <domain>` and images as `[image: alt]`. Nothing is ever fetched.
 */

export interface LinkInfo {
  text: string;
  href: string;
  hrefDomain: string | null;
  textDomain: string | null;
  mismatch: boolean;
}

export interface SanitizeResult {
  text: string;
  hiddenBlocksRemoved: number;
  invisibleCharsRemoved: number;
  links: LinkInfo[];
  imagesRemoved: number;
  commentsRemoved: number;
  /** Part of the input (HTML beyond MAX_HTML_CHARS, or CSS beyond MAX_STYLE_CHARS) was not analysed. */
  inputTruncated?: boolean;
  /** The cheap linear renderer was used (too many tags / too deep nesting); links are only listed, not compared. */
  simplifiedRender?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Invisible characters
// ---------------------------------------------------------------------------------------------

// U+200B-200F zero-width/direction marks, U+2060-206F word joiner, invisible operators and deprecated
// formatting, U+FEFF BOM, U+202A-202E and U+2066-2069 bidi controls, U+E0000-E007F tag characters
// ("ASCII smuggling"), U+E0100-E01EF variation selectors supplement, a few filler characters
// (U+034F, U+061C, U+115F, U+1160, U+17B4, U+17B5, U+180B-180E, U+3164, U+FFA0, U+FFF9-FFFB)
// and C0/C1 control characters other than tab, LF and CR.
/* eslint-disable no-control-regex, no-misleading-character-class -- matching control/format characters is the point */
const INVISIBLE_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u3164\uFFA0\uFFF9-\uFFFB\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
/* eslint-enable no-control-regex, no-misleading-character-class */

/** Removes invisible / direction-control / tag characters. `removed` is the number of code points dropped. */
export function stripInvisible(text: string): { text: string; removed: number } {
  let removed = 0;
  const out = text.replace(INVISIBLE_RE, () => {
    removed++;
    return '';
  });
  return { text: out, removed };
}

// ---------------------------------------------------------------------------------------------
// Hidden-element detection
// ---------------------------------------------------------------------------------------------

const HIDDEN_MARK = 'data-mpw-hidden';
/** HTML beyond this is cut before it reaches sanitize-html (CPU DoS guard). */
export const MAX_HTML_CHARS = 500_000;
/** Total CSS (comments and runs of whitespace removed) examined in all <style> blocks. */
export const MAX_STYLE_CHARS = 50_000;
/** More tags than this (or nesting deeper than MAX_NESTING) -> cheap linear renderer instead of sanitize-html. */
export const MAX_TAGS = 20_000;
export const MAX_NESTING = 500;

const ZERO_LENGTH = /^[+-]?(?:0+(?:\.0+)?|\.0+)(?:px|pt|em|rem|ex|ch|%|cm|mm|in|pc|vw|vh)?$/;
const OFFSCREEN = /^-\s*(\d{4,})(?:\.\d+)?(?:px|pt|em|rem|%)?$/;

const NAMED_COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  navy: '#000080',
  orange: '#ffa500',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  whitesmoke: '#f5f5f5',
  snow: '#fffafa',
  ivory: '#fffff0',
  transparent: 'transparent',
};

function hex2(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, '0');
}

function hslToHex(hDeg: number, sPct: number, lPct: number): string {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(100, sPct)) / 100;
  const l = Math.max(0, Math.min(100, lPct)) / 100;
  if (s === 0) {
    const g = hex2(l * 255);
    return `#${g}${g}${g}`;
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number): number => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return `#${hex2(hue2rgb(h + 1 / 3) * 255)}${hex2(hue2rgb(h) * 255)}${hex2(hue2rgb(h - 1 / 3) * 255)}`;
}

const RGB_FUNC_RE =
  /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)$/;
const HSL_FUNC_RE =
  /^hsla?\(\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))(?:deg)?\s*[, ]\s*((?:\d+(?:\.\d+)?|\.\d+))%\s*[, ]\s*((?:\d+(?:\.\d+)?|\.\d+))%(?:\s*[,/]\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)$/;

/** Normalises a CSS colour to `#rrggbb` (or `transparent`); unknown values are returned lowercased. */
function normColor(raw: string): string {
  const spaced = raw
    .toLowerCase()
    .replace(/!important/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const compact = spaced.replace(/\s+/g, '');
  const named = NAMED_COLORS[compact];
  if (named) return named;
  let m = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/.exec(compact);
  if (m) {
    if (m[4] === '0') return 'transparent';
    return `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`;
  }
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(compact);
  if (m) {
    if (m[2] === '00') return 'transparent';
    return `#${m[1]}`;
  }
  m = RGB_FUNC_RE.exec(spaced);
  if (m) {
    const alpha = m[4];
    if (alpha !== undefined && parseFloat(alpha) === 0) return 'transparent';
    return `#${hex2(Number(m[1]))}${hex2(Number(m[2]))}${hex2(Number(m[3]))}`;
  }
  m = HSL_FUNC_RE.exec(spaced);
  if (m) {
    const alpha = m[4];
    if (alpha !== undefined && parseFloat(alpha) === 0) return 'transparent';
    return hslToHex(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  return compact;
}

const COLOR_TOKEN = /^(?:#[0-9a-f]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|[a-z]+)$/i;
const NON_COLOR_WORDS = new Set([
  'none',
  'inherit',
  'initial',
  'unset',
  'no-repeat',
  'repeat',
  'repeat-x',
  'repeat-y',
  'center',
  'top',
  'bottom',
  'left',
  'right',
  'cover',
  'contain',
  'fixed',
  'scroll',
  'auto',
]);

/** Picks the colour token out of a `background` shorthand value, or null. */
function backgroundColorOf(value: string): string | null {
  const tokens = value.match(/(?:[^\s(]+\([^)]*\)|\S+)/g) ?? [];
  for (const t of tokens) {
    if (t.toLowerCase().startsWith('url(')) continue;
    if (NON_COLOR_WORDS.has(t.toLowerCase())) continue;
    if (COLOR_TOKEN.test(t) && /^(?:#|rgb|hsl)/i.test(t)) return normColor(t);
    if (NAMED_COLORS[t.toLowerCase()]) return normColor(t);
  }
  return null;
}

interface StyleDecl {
  [prop: string]: string;
}

function parseDeclarations(css: string): StyleDecl {
  const out: StyleDecl = {};
  for (const part of stripCssComments(css).split(';')) {
    const i = part.indexOf(':');
    if (i < 1) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    const value = part
      .slice(i + 1)
      .replace(/!important/gi, '')
      .trim()
      .toLowerCase();
    if (prop) out[prop] = value;
  }
  return out;
}

/**
 * Decides from CSS declarations whether the element's text is invisible to a human reader.
 * `whiteRule`: also treat white text on an element without background as hidden (inline styles only).
 */
function declarationsHide(d: StyleDecl, whiteRule: boolean, bgAttr?: string): boolean {
  if (d['display'] === 'none') return true;
  const vis = d['visibility'];
  if (vis === 'hidden' || vis === 'collapse') return true;
  const fs = d['font-size'];
  if (fs !== undefined && ZERO_LENGTH.test(fs)) return true;
  const op = d['opacity'];
  if (op !== undefined && /^[\d.]+%?$/.test(op) && parseFloat(op) / (op.endsWith('%') ? 100 : 1) <= 0.01) {
    return true;
  }
  if (d['mso-hide'] === 'all') return true;
  if (d['line-height'] !== undefined && ZERO_LENGTH.test(d['line-height']) && d['overflow'] === 'hidden') {
    return true;
  }
  const overflowHidden = d['overflow'] === 'hidden' || d['overflow-y'] === 'hidden';
  if (overflowHidden) {
    const mh = d['max-height'] ?? d['height'];
    if (mh !== undefined && ZERO_LENGTH.test(mh)) return true;
    const mw = d['max-width'] ?? d['width'];
    if (mw !== undefined && ZERO_LENGTH.test(mw)) return true;
  }
  const indent = d['text-indent'];
  if (indent !== undefined && OFFSCREEN.test(indent)) return true;
  if (d['position'] === 'absolute' || d['position'] === 'fixed') {
    for (const side of ['left', 'top']) {
      const v = d[side];
      if (v !== undefined && OFFSCREEN.test(v)) return true;
    }
  }

  const colorRaw = d['color'];
  if (colorRaw !== undefined) {
    const color = normColor(colorRaw);
    if (color === 'transparent') return true;
    const bgRaw =
      d['background-color'] !== undefined
        ? normColor(d['background-color'])
        : d['background'] !== undefined
          ? backgroundColorOf(d['background'])
          : bgAttr !== undefined
            ? normColor(bgAttr)
            : null;
    if (bgRaw !== null && bgRaw !== 'transparent' && bgRaw === color) return true;
    if (whiteRule && color === '#ffffff') {
      const hasBackground =
        (bgRaw !== null && bgRaw !== 'transparent') ||
        (d['background'] !== undefined && /url\(|gradient/i.test(d['background'])) ||
        d['background-image'] !== undefined;
      if (!hasBackground) return true;
    }
  }
  return false;
}

/** Removes `/* ... *\/` comments in linear time; an unterminated comment swallows the rest (as in CSS). */
function stripCssComments(css: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const open = css.indexOf('/*', pos);
    if (open < 0) return out + css.slice(pos);
    out += css.slice(pos, open);
    const close = css.indexOf('*/', open + 2);
    if (close < 0) return out;
    out += ' ';
    pos = close + 2;
  }
}

/** Strips CSS comments and at-rule blocks (`@media {...}`), which are not unconditional. Linear time. */
function stripAtRules(css: string): string {
  const src = stripCssComments(css);
  const parts: string[] = [];
  let i = 0;
  while (i < src.length) {
    const at = src.indexOf('@', i);
    if (at < 0) {
      parts.push(src.slice(i));
      break;
    }
    parts.push(src.slice(i, at));
    // Skip the at-rule: up to ';' or a balanced {...} block.
    let j = at;
    while (j < src.length && src[j] !== '{' && src[j] !== ';') j++;
    if (src[j] === '{') {
      let depth = 0;
      for (; j < src.length; j++) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}') {
          depth--;
          if (depth === 0) {
            j++;
            break;
          }
        }
      }
    } else {
      j++;
    }
    i = j;
  }
  return parts.join('');
}

interface HiddenRules {
  classes: Set<string>;
  ids: Set<string>;
  /** The CSS budget was exhausted: later rules were not looked at. */
  truncated: boolean;
}

/** ASCII-only lowercase (keeps string length, unlike toLowerCase for some Unicode letters). */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** Registers the selectors of every rule in `css` whose declarations hide content. Linear scan, no regex backtracking. */
function collectRulesFrom(css: string, rules: HiddenRules): void {
  let selStart = 0;
  let pos = 0;
  let closeIdx = -2;
  while (pos < css.length) {
    const open = css.indexOf('{', pos);
    if (open < 0) return;
    if (closeIdx < open) {
      closeIdx = css.indexOf('}', open + 1);
      if (closeIdx < 0) return;
    }
    const nextOpen = css.indexOf('{', open + 1);
    if (nextOpen !== -1 && nextOpen < closeIdx) {
      // Nested braces (not a plain rule): the inner block starts a new selector.
      selStart = open + 1;
      pos = open + 1;
      continue;
    }
    const selector = css.slice(selStart, open);
    const body = css.slice(open + 1, closeIdx);
    selStart = closeIdx + 1;
    pos = closeIdx + 1;
    if (selector.trim() === '' || !declarationsHide(parseDeclarations(body), false)) continue;
    for (const sel of selector.split(',')) {
      const s = sel.trim();
      const c = /^(?:[a-z][a-z0-9]*)?\.([\w-]+)$/i.exec(s);
      if (c?.[1]) rules.classes.add(c[1].toLowerCase());
      const id = /^(?:[a-z][a-z0-9]*)?#([\w-]+)$/i.exec(s);
      if (id?.[1]) rules.ids.add(id[1].toLowerCase());
    }
  }
}

/**
 * Collects simple `.class` / `#id` selectors from `<style>` blocks whose rules hide content.
 * Linear `indexOf` scan (no regular expression over attacker-sized input); at most MAX_STYLE_CHARS of CSS
 * are examined in total (after removing comments and collapsing whitespace, so padding does not eat the budget).
 */
/** Finds `</name` followed by `>`, `/`, whitespace, or EOF so `</scriptx>` does not close `<script>`. */
function findRawTextClose(lower: string, name: string, from: number): number {
  const needle = `</${name}`;
  let idx = from;
  for (;;) {
    const close = lower.indexOf(needle, idx);
    if (close < 0) return -1;
    const after = lower.charAt(close + needle.length);
    if (after === '' || after === '>' || after === '/' || /\s/.test(after)) return close;
    idx = close + needle.length;
  }
}

function collectHiddenRules(html: string, lower: string): HiddenRules {
  const rules: HiddenRules = { classes: new Set(), ids: new Set(), truncated: false };
  let budget = MAX_STYLE_CHARS;
  let pos = 0;
  for (;;) {
    const open = lower.indexOf('<style', pos);
    if (open < 0) break;
    const after = lower.charAt(open + 6);
    if (after !== '>' && after !== '/' && !/\s/.test(after)) {
      pos = open + 6;
      continue;
    }
    const tagEnd = lower.indexOf('>', open + 6);
    if (tagEnd < 0) break;
    const close = findRawTextClose(lower, 'style', tagEnd + 1);
    const contentEnd = close < 0 ? html.length : close;
    pos = close < 0 ? html.length : close + 7;
    if (budget <= 0) {
      rules.truncated = true;
      break;
    }
    const content = html.slice(tagEnd + 1, contentEnd);
    // Cheap pre-cap (comments/whitespace are removed below, so allow some slack) keeps the work bounded.
    const bounded = content.length > budget * 20 ? content.slice(0, budget * 20) : content;
    if (bounded.length < content.length) rules.truncated = true;
    let css = stripAtRules(bounded).replace(/\s+/g, ' ');
    if (css.length > budget) {
      css = css.slice(0, budget);
      rules.truncated = true;
    }
    budget -= css.length;
    collectRulesFrom(css, rules);
  }
  return rules;
}

function isHiddenElement(attribs: Record<string, string>, rules: HiddenRules): boolean {
  const get = (name: string): string | undefined => {
    for (const k of Object.keys(attribs)) if (k.toLowerCase() === name) return attribs[k];
    return undefined;
  };
  if (get('hidden') !== undefined) return true;
  if ((get('aria-hidden') ?? '').trim().toLowerCase() === 'true') return true;
  const classAttr = get('class');
  if (classAttr) {
    for (const c of classAttr.split(/\s+/)) if (c && rules.classes.has(c.toLowerCase())) return true;
  }
  const id = get('id');
  if (id && rules.ids.has(id.trim().toLowerCase())) return true;

  const decl = parseDeclarations(get('style') ?? '');
  const fontColor = get('color'); // <font color="...">
  if (fontColor !== undefined && decl['color'] === undefined) decl['color'] = fontColor.trim().toLowerCase();
  if (declarationsHide(decl, true, get('bgcolor'))) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

const FILE_EXTENSIONS = new Set([
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'zip',
  'txt',
  'csv',
  'html',
  'htm',
  'exe',
  'js',
  'css',
  'json',
  'xml',
  'mp3',
  'mp4',
  'rar',
  'gz',
  'tar',
  'md',
]);

interface HrefInfo {
  domain: string | null;
  /** What to print in angle brackets after the link text, or null for nothing. */
  label: string | null;
}

function cleanHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, '');
}

function describeHref(href: string): HrefInfo {
  const trimmed = href.trim();
  if (/^mailto:/i.test(trimmed)) {
    const addr = trimmed.slice(7).split('?')[0] ?? '';
    const at = addr.lastIndexOf('@');
    const domain = at >= 0 ? cleanHost(addr.slice(at + 1)) : '';
    return domain ? { domain, label: `mailto:${domain}` } : { domain: null, label: 'mailto' };
  }
  if (/^tel:/i.test(trimmed)) return { domain: null, label: 'tel' };
  if (/^#/.test(trimmed)) return { domain: null, label: null };
  try {
    const url = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    if (url.hostname) {
      const domain = cleanHost(url.hostname);
      return { domain, label: domain };
    }
    return { domain: null, label: url.protocol.replace(/:$/, '') || null };
  } catch {
    return { domain: null, label: null };
  }
}

const URL_IN_TEXT = /\b(?:(?:https?|ftp):\/\/|www\.)[^\s<>"']+/i;
const DOMAIN_IN_TEXT = /(?<![\w@.-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(?![\w-])/i;

/** Domain the visible link text pretends to point at, or null if the text does not look like a URL/domain. */
function textDomainOf(text: string): string | null {
  const urlMatch = URL_IN_TEXT.exec(text);
  if (urlMatch) {
    const candidate = urlMatch[0].replace(/[.,;:!?)\]}]+$/, '');
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
      if (u.hostname) return cleanHost(u.hostname);
    } catch {
      /* fall through */
    }
  }
  // A bare domain only counts when it is (nearly) the whole text, so "report.pdf" or prose do not trigger.
  const compact = text.trim();
  const bare = /^(?:[\w.+-]+@)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(?:[/?#]\S*)?$/i.exec(
    compact,
  );
  if (bare?.[1]) {
    const host = cleanHost(bare[1]);
    const tld = host.split('.').pop() ?? '';
    if (!FILE_EXTENSIONS.has(tld)) return host;
  }
  if (/@/.test(compact) && /^\S+@\S+$/.test(compact)) {
    const m = DOMAIN_IN_TEXT.exec(compact.slice(compact.indexOf('@') + 1));
    if (m?.[1]) return cleanHost(m[1]);
  }
  return null;
}

function makeLinkInfo(text: string, href: string): { info: LinkInfo; label: string | null } {
  const h = describeHref(href);
  const textDomain = textDomainOf(text);
  const mismatch =
    textDomain !== null && h.domain !== null && registrableDomain(textDomain) !== registrableDomain(h.domain);
  return {
    info: {
      text: text.slice(0, 300),
      href: href.slice(0, 500),
      hrefDomain: h.domain,
      textDomain,
      mismatch,
    },
    label: h.label,
  };
}

// ---------------------------------------------------------------------------------------------
// HTML -> text
// ---------------------------------------------------------------------------------------------

const ALLOWED_TAGS = [
  'html',
  'body',
  'address',
  'article',
  'aside',
  'blockquote',
  'caption',
  'center',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'legend',
  'li',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'big',
  'br',
  'cite',
  'code',
  'data',
  'dfn',
  'em',
  'font',
  'i',
  'img',
  'kbd',
  'label',
  'mark',
  'nobr',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'sup',
  'time',
  'tt',
  'u',
  'var',
  'wbr',
  'button',
];

// Content of these elements is never text for the reader. Kept disallowed so sanitize-html drops it.
const NON_TEXT_TAGS = [
  'script',
  'style',
  'head',
  'title',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'textarea',
  'option',
  'select',
  'xmp',
  'noembed',
  'noframes',
  'applet',
  'canvas',
];

const ALLOWED_SET = new Set(ALLOWED_TAGS);
const NON_TEXT_SET = new Set(NON_TEXT_TAGS);

const PARA_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'table',
  'ul',
  'ol',
  'dl',
]);
const BLOCK_TAGS = new Set([
  'div',
  'tr',
  'section',
  'article',
  'header',
  'footer',
  'nav',
  'aside',
  'address',
  'center',
  'form',
  'fieldset',
  'dt',
  'dd',
  'main',
  'figure',
  'figcaption',
  'details',
  'summary',
  'caption',
  'hgroup',
  'legend',
  'menu',
  'body',
  'html',
]);

function decodeBasicEntities(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|apos|#39|#x27);/gi, (m) => {
    switch (m.toLowerCase()) {
      case '&amp;':
        return '&';
      case '&lt;':
        return '<';
      case '&gt;':
        return '>';
      case '&quot;':
        return '"';
      default:
        return "'";
    }
  });
}

const WS_RE = /[ \t\r\n\f\v\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/g;

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][-\w:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    if (m[1]) out[m[1].toLowerCase()] = decodeBasicEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** Collapses blank lines (max 2) and trims every line. */
function tidyLines(text: string, collapseSpaces: boolean): string {
  const lines = text.split('\n').map((l) => (collapseSpaces ? l.replace(/[ \t]+/g, ' ') : l).trimEnd());
  const joined = collapseSpaces ? lines.map((l) => l.trimStart()).join('\n') : lines.join('\n');
  return joined.replace(/\n{4,}/g, '\n\n\n').trim();
}

interface RenderState {
  chunks: string[];
  nl: number;
  links: LinkInfo[];
  imagesRemoved: number;
  /** The previous inline item was a rendered link: keep it apart from directly following words. */
  afterLink: boolean;
}

function addText(st: RenderState, raw: string, pre: boolean): void {
  if (pre) {
    const s = raw.replace(/\xa0/g, ' ');
    if (!s) return;
    st.chunks.push(s);
    const m = /\n*$/.exec(s);
    st.nl = m && m[0].length === s.length ? st.nl + s.length : (m?.[0].length ?? 0);
    return;
  }
  let s = raw.replace(WS_RE, ' ');
  if (st.nl > 0 || st.chunks.length === 0) s = s.trimStart();
  if (!s) return;
  if (st.afterLink && /^[\p{L}\p{N}[(]/u.test(s)) s = ` ${s}`;
  st.afterLink = false;
  st.chunks.push(s);
  st.nl = 0;
}

function ensureNl(st: RenderState, n: number): void {
  if (st.chunks.length === 0) return;
  st.afterLink = false;
  if (st.nl < n) {
    st.chunks.push('\n'.repeat(n - st.nl));
    st.nl = n;
  }
}

function renderSanitized(html: string): { text: string; links: LinkInfo[]; imagesRemoved: number } {
  const st: RenderState = { chunks: [], nl: 0, links: [], imagesRemoved: 0, afterLink: false };
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s[^<>]*)?)\/?>|([^<]+)/g;
  let preDepth = 0;
  const linkStack: { start: number; href: string | null; nl: number; after: boolean }[] = [];
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(html)) !== null) {
    if (m[4] !== undefined) {
      addText(st, decodeBasicEntities(m[4]), preDepth > 0);
      continue;
    }
    const closing = m[1] === '/';
    const name = (m[2] ?? '').toLowerCase();

    if (name === 'a') {
      if (!closing) {
        const href = parseAttrs(m[3] ?? '')['href'];
        linkStack.push({ start: st.chunks.length, href: href ?? null, nl: st.nl, after: st.afterLink });
      } else {
        const open = linkStack.pop();
        if (!open) continue;
        if (open.href === null || open.href.trim() === '') continue;
        const visible = st.chunks.splice(open.start).join('').replace(WS_RE, ' ').trim();
        const { info, label } = makeLinkInfo(visible, open.href);
        st.links.push(info);
        const rendered = label ? (visible ? `${visible} <${label}>` : `<${label}>`) : visible;
        // Re-insert as a single chunk; restore the line-start state if the link rendered to nothing.
        if (rendered) {
          if (open.after) st.chunks.push(' ');
          st.chunks.push(rendered);
          st.nl = 0;
          st.afterLink = label !== null;
        } else {
          st.nl = open.nl;
        }
      }
      continue;
    }

    if (name === 'img') {
      if (!closing) {
        st.imagesRemoved++;
        const alt = (parseAttrs(m[3] ?? '')['alt'] ?? '').replace(WS_RE, ' ').trim().slice(0, 200);
        addText(st, alt ? ` [image: ${alt}] ` : ' [image] ', false);
      }
      continue;
    }

    if (name === 'br') {
      if (!closing) {
        st.chunks.push('\n');
        st.nl++;
        st.afterLink = false;
      }
      continue;
    }

    if (name === 'pre') preDepth = Math.max(0, preDepth + (closing ? -1 : 1));

    if (name === 'li') {
      if (!closing) {
        ensureNl(st, 1);
        st.chunks.push('- ');
        st.nl = 0;
      } else {
        ensureNl(st, 1);
      }
      continue;
    }
    if (name === 'td' || name === 'th') {
      if (closing) addText(st, ' ', false);
      continue;
    }
    if (name === 'hr') {
      ensureNl(st, 1);
      continue;
    }
    if (PARA_TAGS.has(name)) ensureNl(st, 2);
    else if (BLOCK_TAGS.has(name)) ensureNl(st, 1);
  }
  return { text: st.chunks.join(''), links: st.links, imagesRemoved: st.imagesRemoved };
}

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/**
 * End index (exclusive) of the tag starting at `start` (a '<'), honouring quoted attribute values.
 * Returns the position of a following '<' when the tag is never closed, -1 when the input ends inside it.
 */
function findTagEnd(s: string, start: number): number {
  let quote = '';
  for (let i = start + 1; i < s.length; i++) {
    const ch = s.charAt(i);
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    } else if (ch === '<') {
      return i;
    }
  }
  return -1;
}

/**
 * Linear scan: number of start tags and the maximum nesting depth (estimate: void elements and
 * `/>` tags do not nest, unmatched closing tags are ignored). Stops early once a limit is exceeded.
 */
function measureHtml(html: string): { tags: number; depth: number; exceeds: boolean } {
  let tags = 0;
  let depth = 0;
  let maxDepth = 0;
  let pos = 0;
  for (;;) {
    const lt = html.indexOf('<', pos);
    if (lt < 0) break;
    const c = html.charCodeAt(lt + 1);
    const isLetter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    const isClose = c === 47; // '/'
    pos = lt + 1;
    if (!isLetter && !isClose) continue;
    let j = lt + (isClose ? 2 : 1);
    while (j < html.length && /[A-Za-z0-9:-]/.test(html.charAt(j))) j++;
    const name = html.slice(lt + (isClose ? 2 : 1), j).toLowerCase();
    if (name === '') continue;
    if (isClose) {
      if (depth > 0) depth--;
      continue;
    }
    tags++;
    if (VOID_TAGS.has(name)) continue;
    const end = findTagEnd(html, lt);
    if (end > 1 && html.charAt(end - 1) === '>' && html.charAt(end - 2) === '/') continue; // self-closing
    depth++;
    if (depth > maxDepth) maxDepth = depth;
    if (tags > MAX_TAGS || maxDepth > MAX_NESTING) return { tags, depth: maxDepth, exceeds: true };
  }
  return { tags, depth: maxDepth, exceeds: tags > MAX_TAGS || maxDepth > MAX_NESTING };
}

const MAX_SIMPLE_LINKS = 200;

/**
 * Cheap linear renderer for pathological HTML (tens of thousands of tags, extreme nesting). It keeps the
 * safety properties of the normal path that matter most: script/style/... content and comments are dropped
 * (script/style count as hidden), elements hidden by attributes/inline style/`<style>` classes are skipped
 * with their content, tags are never copied through, links show their real destination (`[link: host]`).
 * Links are listed but not compared with their text (no mismatch analysis).
 */
function renderSimple(input: string, lower: string, rules: HiddenRules): SanitizeResult {
  const st: RenderState = { chunks: [], nl: 0, links: [], imagesRemoved: 0, afterLink: false };
  let hidden = 0;
  let comments = 0;
  let pre = 0;
  let skip: { name: string; depth: number } | null = null;
  let pos = 0;
  const n = input.length;

  while (pos < n) {
    const lt = input.indexOf('<', pos);
    if (lt < 0) {
      if (!skip) addText(st, decodeBasicEntities(input.slice(pos)), pre > 0);
      break;
    }
    if (lt > pos && !skip) addText(st, decodeBasicEntities(input.slice(pos, lt)), pre > 0);
    const next = input.charAt(lt + 1);

    if (input.startsWith('<!--', lt)) {
      comments++;
      const end = input.indexOf('-->', lt + 4);
      pos = end < 0 ? n : end + 3;
      continue;
    }
    if (next === '!' || next === '?') {
      const end = input.indexOf('>', lt + 2);
      pos = end < 0 ? n : end + 1;
      continue;
    }
    const isClose = next === '/';
    const nameStart = lt + (isClose ? 2 : 1);
    if (!/[A-Za-z]/.test(input.charAt(nameStart))) {
      if (!skip) addText(st, '<', pre > 0);
      pos = lt + 1;
      continue;
    }
    let j = nameStart;
    while (j < n && /[A-Za-z0-9:-]/.test(input.charAt(j))) j++;
    const name = lower.slice(nameStart, j);
    let end = findTagEnd(input, lt);
    if (end < 0) end = n; // unterminated tag: swallow the rest (browsers do the same)
    const tagText = input.slice(j, Math.max(j, end - 1));
    pos = end;

    if (skip) {
      if (name === skip.name) {
        if (isClose) skip.depth--;
        else if (!tagText.endsWith('/') && !VOID_TAGS.has(name)) skip.depth++;
        if (skip.depth <= 0) skip = null;
      } else if (!isClose && NON_TEXT_SET.has(name)) {
        // Script/style content inside a hidden element is passed over without markup parsing.
        const close = findRawTextClose(lower, name, pos);
        pos = close < 0 ? n : close;
      }
      continue;
    }

    if (!isClose && NON_TEXT_SET.has(name)) {
      if (name === 'script' || name === 'style') hidden++;
      const close = findRawTextClose(lower, name, pos);
      pos = close < 0 ? n : close;
      continue;
    }
    if (isClose && NON_TEXT_SET.has(name)) continue;

    const attribs = isClose ? {} : parseAttrs(tagText.length > 65536 ? tagText.slice(0, 65536) : tagText);
    if (!isClose && !VOID_TAGS.has(name) && isHiddenElement(attribs, rules)) {
      hidden++;
      if (!tagText.endsWith('/')) skip = { name, depth: 1 };
      continue;
    }
    if (!isClose && VOID_TAGS.has(name) && isHiddenElement(attribs, rules)) {
      hidden++;
      continue;
    }

    if (name === 'a') {
      const href = attribs['href'];
      if (!isClose && href !== undefined && href.trim() !== '' && st.links.length < MAX_SIMPLE_LINKS) {
        const h = describeHref(href);
        st.links.push({
          text: '',
          href: href.slice(0, 500),
          hrefDomain: h.domain,
          textDomain: null,
          mismatch: false,
        });
        if (h.label) addText(st, ` [link: ${h.label}] `, false);
      }
      continue;
    }
    if (name === 'img') {
      if (!isClose) {
        st.imagesRemoved++;
        const alt = (attribs['alt'] ?? '').replace(WS_RE, ' ').trim().slice(0, 200);
        addText(st, alt ? ` [image: ${alt}] ` : ' [image] ', false);
      }
      continue;
    }
    if (name === 'br') {
      if (!isClose) {
        st.chunks.push('\n');
        st.nl++;
        st.afterLink = false;
      }
      continue;
    }
    if (name === 'pre') pre = Math.max(0, pre + (isClose ? -1 : 1));
    if (name === 'li') {
      ensureNl(st, 1);
      if (!isClose) {
        st.chunks.push('- ');
        st.nl = 0;
      }
      continue;
    }
    if (name === 'td' || name === 'th') {
      if (isClose) addText(st, ' ', false);
      continue;
    }
    if (PARA_TAGS.has(name)) ensureNl(st, 2);
    else if (BLOCK_TAGS.has(name) || name === 'hr') ensureNl(st, 1);
  }

  const stripped = stripInvisible(st.chunks.join(''));
  const text = tidyLines(stripped.text, true);
  const final = stripInvisible(text);
  return {
    text: final.text,
    hiddenBlocksRemoved: hidden,
    invisibleCharsRemoved: stripped.removed + final.removed,
    links: st.links,
    imagesRemoved: st.imagesRemoved,
    commentsRemoved: comments,
    simplifiedRender: true,
  };
}

export function htmlToSafeText(html: string): SanitizeResult {
  const cut = html.length > MAX_HTML_CHARS;
  const input = cut ? html.slice(0, MAX_HTML_CHARS) : html;
  const lower = asciiLower(input);
  const rules = collectHiddenRules(input, lower);
  const inputTruncated = cut || rules.truncated;

  // Pathological markup would make sanitize-html slow (deep nesting, huge tag counts): use the linear renderer.
  if (measureHtml(input).exceeds) {
    const simple = renderSimple(input, lower, rules);
    return inputTruncated ? { ...simple, inputTruncated: true } : simple;
  }

  // Comments are removed by the parser; count them first.
  const commentsRemoved = (input.match(/<!--/g) ?? []).length;

  // Positions (in the sanitize-html output buffer) of removed hidden elements. A nested hidden element is
  // removed before its hidden ancestor, so entries after the ancestor's position are folded into it.
  const removedAt: number[] = [];

  const clean = sanitizeHtml(input, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { '*': [HIDDEN_MARK], a: ['href'], img: ['alt'] },
    allowedSchemes: ['http', 'https', 'ftp', 'mailto', 'tel'],
    nonTextTags: NON_TEXT_TAGS,
    disallowedTagsMode: 'discard',
    transformTags: {
      '*': (tagName, attribs) => {
        const name = tagName.toLowerCase();
        // Unknown elements (o:p, v:shape, custom tags) become <span> so they cannot hide text from the filter.
        const outName = ALLOWED_SET.has(name) || NON_TEXT_SET.has(name) ? name : 'span';
        const out: Record<string, string> = {};
        if (isHiddenElement(attribs, rules)) out[HIDDEN_MARK] = '1';
        if (name === 'a' && attribs['href'] !== undefined) out['href'] = attribs['href'];
        if (name === 'img' && attribs['alt'] !== undefined) out['alt'] = attribs['alt'];
        return { tagName: outName, attribs: out };
      },
    },
    exclusiveFilter: (frame) => {
      if (frame.attribs[HIDDEN_MARK] !== '1') return false;
      while (removedAt.length > 0 && (removedAt[removedAt.length - 1] ?? 0) > frame.tagPosition) {
        removedAt.pop();
      }
      removedAt.push(frame.tagPosition);
      return true;
    },
  });

  const stripped = stripInvisible(clean);
  const rendered = renderSanitized(stripped.text);
  const text = tidyLines(rendered.text, true);
  const final = stripInvisible(text);

  return {
    text: final.text,
    hiddenBlocksRemoved: removedAt.length,
    invisibleCharsRemoved: stripped.removed + final.removed,
    links: rendered.links,
    imagesRemoved: rendered.imagesRemoved,
    commentsRemoved,
    ...(inputTruncated ? { inputTruncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------------------------

const BARE_URL_RE = /\b(?:(?:https?|ftp):\/\/|www\.)[^\s<>"'`]+/gi;
const MAX_PATH_CHARS = 60;

/**
 * Bare URLs are rewritten to `[link: host/path]`: scheme, credentials, query string and fragment are
 * dropped (so the text is neither clickable nor a tracking/exfiltration carrier), the real host is
 * always visible (also for `https://paypal.com@evil.test/` tricks) and the path is cut at 60 characters.
 */
function defangUrls(text: string, links: LinkInfo[]): string {
  return text.replace(BARE_URL_RE, (match) => {
    const trailing = /[.,;:!?)\]}>]+$/.exec(match)?.[0] ?? '';
    const urlText = trailing ? match.slice(0, -trailing.length) : match;
    let u: URL;
    try {
      u = new URL(/^[a-z]+:\/\//i.test(urlText) ? urlText : `https://${urlText}`);
    } catch {
      return match.replace(/^[a-z]+:\/\//i, '');
    }
    const host = cleanHost(u.hostname);
    if (!host) return match;
    let path = u.pathname === '/' ? '' : u.pathname;
    if (path.length > MAX_PATH_CHARS) path = `${path.slice(0, MAX_PATH_CHARS)}…`;
    const userinfoDomain = u.username.includes('.') ? cleanHost(u.username) : null;
    links.push({
      text: urlText.slice(0, 300),
      href: urlText.slice(0, 500),
      hrefDomain: host,
      textDomain: userinfoDomain ?? host,
      mismatch: userinfoDomain !== null && registrableDomain(userinfoDomain) !== registrableDomain(host),
    });
    return `[link: ${host}${path}]${trailing}`;
  });
}

export function plainToSafeText(text: string): SanitizeResult {
  const normalized = text.replace(/\r\n?/g, '\n');
  const stripped = stripInvisible(normalized);
  const links: LinkInfo[] = [];
  const defanged = defangUrls(stripped.text, links);
  return {
    text: tidyLines(defanged, false),
    hiddenBlocksRemoved: 0,
    invisibleCharsRemoved: stripped.removed,
    links,
    imagesRemoved: 0,
    commentsRemoved: 0,
  };
}

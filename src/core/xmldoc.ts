/**
 * Parses C# `///` XML documentation comments into structured Markdown sections.
 */
import type { Comment } from './lexer';

export interface XmlDoc {
  summary?: string;
  value?: string;
  remarks?: string;
  returns?: string;
  params: Map<string, string>;
  typeParams: Map<string, string>;
  exceptions: { type: string; desc: string }[];
  inheritdoc: boolean;
}

function formatCref(ref: string): string {
  return ref.replace(/^[A-Z]:/, '').replace(/\{/g, '<').replace(/\}/g, '>');
}

const XML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&amp;': '&',
};

const MAX_DOC_RAW = 32_768;
const MAX_DOC_FIELD = 2048;
const MAX_DOC_PARAMS = 64;
const MAX_DOC_EXCEPTIONS = 32;

function isWsChar(src: string, idx: number): boolean {
  const c = src.charCodeAt(idx);
  if (c <= 32) return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
  return c === 0xa0 || c === 0xfeff || /\s/.test(src[idx]);
}

function hasNonWhitespace(src: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (!isWsChar(src, i)) return true;
  }
  return false;
}

const ATTR_PATTERNS: Record<'cref' | 'href' | 'langword' | 'name', RegExp> = {
  cref: /\bcref\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  href: /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  langword: /\blangword\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  name: /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
};

function extractXmlAttr(attrs: string, name: keyof typeof ATTR_PATTERNS): string | undefined {
  const m = ATTR_PATTERNS[name].exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

function truncateField(text: string): string {
  return text.length > MAX_DOC_FIELD ? `${text.slice(0, MAX_DOC_FIELD)}...` : text;
}

/** Single-pass linear rewriter for inline XML doc tags (avoids quadratic backtracking on unclosed tags). */
function rewriteInlineXml(raw: string, depth = 0): string {
  if (depth > 4 || !raw.includes('<')) return raw;
  const lower = raw.toLowerCase();
  const noClose = new Set<string>();
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const open = raw.indexOf('<', i);
    if (open < 0) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, open);
    const gt = raw.indexOf('>', open + 1);
    if (gt < 0) {
      out += raw.slice(open);
      break;
    }
    const selfClosing = gt > open + 1 && raw[gt - 1] === '/';
    const tagInner = raw.slice(open + 1, selfClosing ? gt - 1 : gt).trim();
    const lowerInner = lower.slice(open + 1, selfClosing ? gt - 1 : gt).trim();
    if (lowerInner.startsWith('/')) {
      i = gt + 1;
      continue;
    }
    let nameEnd = 0;
    while (nameEnd < lowerInner.length && !isWsChar(lowerInner, nameEnd)) nameEnd++;
    const tag = lowerInner.slice(0, nameEnd);
    const attrs = tagInner.slice(nameEnd);

    if (tag === 'para') {
      out += '\n\n';
      i = gt + 1;
      continue;
    }
    if (tag === 'see') {
      const cref = extractXmlAttr(attrs, 'cref');
      const href = extractXmlAttr(attrs, 'href');
      const langword = extractXmlAttr(attrs, 'langword');
      if (selfClosing) {
        if (cref) out += `\`${formatCref(cref)}\``;
        else if (href) out += href;
        else if (langword) out += `\`${langword}\``;
        i = gt + 1;
        continue;
      }
      const closeIdx = noClose.has('see') ? -1 : lower.indexOf('</see>', gt + 1);
      if (closeIdx >= 0) {
        const body = rewriteInlineXml(raw.slice(gt + 1, closeIdx), depth + 1).trim();
        if (cref) out += body || `\`${formatCref(cref)}\``;
        else if (href) out += `[${body || href}](${href})`;
        else if (langword) out += body || `\`${langword}\``;
        else out += body;
        i = closeIdx + 6;
        continue;
      }
      noClose.add('see');
      if (cref) out += `\`${formatCref(cref)}\``;
      else if (href) out += href;
      else if (langword) out += `\`${langword}\``;
      i = gt + 1;
      continue;
    }
    if (tag === 'paramref' || tag === 'typeparamref') {
      const name = extractXmlAttr(attrs, 'name');
      if (name) out += `\`${name}\``;
      i = gt + 1;
      continue;
    }
    if (tag === 'c' && !selfClosing) {
      const closeIdx = noClose.has('c') ? -1 : lower.indexOf('</c>', gt + 1);
      if (closeIdx >= 0) {
        out += `\`${raw.slice(gt + 1, closeIdx).trim()}\``;
        i = closeIdx + 4;
        continue;
      }
      noClose.add('c');
      i = gt + 1;
      continue;
    }
    if (tag === 'code' && !selfClosing) {
      const closeIdx = noClose.has('code') ? -1 : lower.indexOf('</code>', gt + 1);
      if (closeIdx >= 0) {
        out += `\n\`\`\`csharp\n${raw.slice(gt + 1, closeIdx).trim()}\n\`\`\`\n`;
        i = closeIdx + 7;
        continue;
      }
      noClose.add('code');
      i = gt + 1;
      continue;
    }
    // Strip any unrecognized XML tags
    i = gt + 1;
  }
  return out;
}

function cleanXmlText(raw: string): string {
  const limited = raw.length > MAX_DOC_RAW ? raw.slice(0, MAX_DOC_RAW) : raw;
  if (!limited.includes('<') && !limited.includes('&')) {
    return truncateField(limited.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim());
  }
  const rewritten = rewriteInlineXml(limited)
    .replace(/&(?:lt|gt|quot|apos|#39|amp);/gi, (ent) => XML_ENTITIES[ent.toLowerCase()] ?? ent)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return truncateField(rewritten);
}

/** Linear-time scanner for `<tag ...>...</tag>` sections in XML doc comments. */
function scanXmlElements(xml: string, lower: string, tagName: string, limit: number): { attrs: string; body: string }[] {
  const out: { attrs: string; body: string }[] = [];
  const openNeedle = `<${tagName}`;
  const closeNeedle = `</${tagName}>`;
  let pos = 0;
  while (pos < xml.length && out.length < limit) {
    const start = lower.indexOf(openNeedle, pos);
    if (start < 0) break;
    const afterName = start + openNeedle.length;
    if (afterName < xml.length && !isWsChar(xml, afterName) && xml[afterName] !== '>' && xml[afterName] !== '/') {
      pos = afterName;
      continue;
    }
    const gt = xml.indexOf('>', afterName);
    if (gt < 0) break;
    if (gt > afterName && xml[gt - 1] === '/') {
      pos = gt + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeNeedle, gt + 1);
    if (closeIdx < 0) break;
    out.push({ attrs: xml.slice(afterName, gt), body: xml.slice(gt + 1, closeIdx) });
    pos = closeIdx + closeNeedle.length;
  }
  return out;
}

export function parseXmlDoc(rawXml: string): XmlDoc {
  const input = rawXml.length > MAX_DOC_RAW ? rawXml.slice(0, MAX_DOC_RAW) : rawXml;
  const lower = input.toLowerCase();
  const params = new Map<string, string>();
  const typeParams = new Map<string, string>();
  const exceptions: { type: string; desc: string }[] = [];
  const inheritdoc = /<inheritdoc\b/i.test(input);

  const summaryEl = scanXmlElements(input, lower, 'summary', 1)[0];
  const valueEl = scanXmlElements(input, lower, 'value', 1)[0];
  const remarksEl = scanXmlElements(input, lower, 'remarks', 1)[0];
  const returnsEl = scanXmlElements(input, lower, 'returns', 1)[0];

  for (const el of scanXmlElements(input, lower, 'param', MAX_DOC_PARAMS)) {
    const name = extractXmlAttr(el.attrs, 'name');
    if (name) params.set(name, cleanXmlText(el.body));
  }
  for (const el of scanXmlElements(input, lower, 'typeparam', MAX_DOC_PARAMS)) {
    const name = extractXmlAttr(el.attrs, 'name');
    if (name) typeParams.set(name, cleanXmlText(el.body));
  }
  for (const el of scanXmlElements(input, lower, 'exception', MAX_DOC_EXCEPTIONS)) {
    const cref = extractXmlAttr(el.attrs, 'cref');
    if (cref) exceptions.push({ type: formatCref(cref), desc: cleanXmlText(el.body) });
  }

  return {
    summary: summaryEl ? cleanXmlText(summaryEl.body) : undefined,
    value: valueEl ? cleanXmlText(valueEl.body) : undefined,
    remarks: remarksEl ? cleanXmlText(remarksEl.body) : undefined,
    returns: returnsEl ? cleanXmlText(returnsEl.body) : undefined,
    params,
    typeParams,
    exceptions,
    inheritdoc,
  };
}

/** Collects contiguous `///` doc comments immediately preceding `declStart` (ignoring blank lines/attributes). */
export function docCommentBefore(comments: readonly Comment[], src: string, declStart: number): XmlDoc | undefined {
  // Binary search for last comment ending before declStart
  let lo = 0;
  let hi = comments.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (comments[mid].end <= declStart) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0 || comments[idx].kind !== 'doc') return undefined;

  // Verify only whitespace between last doc comment and declStart (zero-allocation scan)
  if (hasNonWhitespace(src, comments[idx].end, declStart)) return undefined;

  let first = idx;
  while (first > 0 && comments[first - 1].kind === 'doc') {
    const gapStart = comments[first - 1].end;
    const gapEnd = comments[first].start;
    let nlCount = 0;
    let nonWs = false;
    for (let i = gapStart; i < gapEnd; i++) {
      const ch = src.charCodeAt(i);
      if (ch === 10) {
        if (++nlCount >= 2) break;
      } else if (!isWsChar(src, i)) {
        nonWs = true;
        break;
      }
    }
    if (nlCount >= 2 || nonWs) break;
    first--;
  }

  const lines: string[] = [];
  let totalChars = 0;
  for (let cur = first; cur <= idx; cur++) {
    const line = comments[cur].text.replace(/^\/\/\/\s?/, '');
    lines.push(line);
    totalChars += line.length + 1;
    if (totalChars >= MAX_DOC_RAW) break;
  }
  if (lines.length === 0) return undefined;
  return parseXmlDoc(lines.join('\n'));
}

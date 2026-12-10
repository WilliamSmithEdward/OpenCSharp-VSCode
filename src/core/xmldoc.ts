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

function formatCref(ref: string, escapeAngles = false): string {
  const cleaned = ref.replace(/^[A-Z]:/, '');
  return escapeAngles
    ? cleaned.replace(/\{/g, '&lt;').replace(/\}/g, '&gt;')
    : cleaned.replace(/\{/g, '<').replace(/\}/g, '>');
}

const XML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&amp;': '&',
};

function stripXmlTags(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('<', i);
    if (open < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, open);
    const close = text.indexOf('>', open + 1);
    if (close < 0) {
      out += text.slice(open);
      break;
    }
    i = close + 1;
  }
  return out;
}

function cleanXmlText(raw: string): string {
  if (!raw.includes('<') && !raw.includes('&')) {
    return raw.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  const withTags = raw
    .replace(/<see\s+cref=["']([^"']+)["']\s*\/>/gi, (_, ref: string) => `\`${formatCref(ref, true)}\``)
    .replace(/<see\s+cref=["']([^"']+)["']\s*>([\s\S]*?)<\/see>/gi, (_, ref: string, txt: string) => txt.trim() || `\`${formatCref(ref, true)}\``)
    .replace(/<see\s+href=["']([^"']+)["']\s*>([\s\S]*?)<\/see>/gi, (_, url: string, txt: string) => `[${txt.trim() || url}](${url})`)
    .replace(/<see\s+href=["']([^"']+)["']\s*\/>/gi, (_, url: string) => url)
    .replace(/<see\s+langword=["']([^"']+)["']\s*\/>/gi, (_, w: string) => `\`${w}\``)
    .replace(/<(?:paramref|typeparamref)\s+name=["']([^"']+)["']\s*\/>/gi, (_, n: string) => `\`${n}\``)
    .replace(/<c>([\s\S]*?)<\/c>/gi, (_, code: string) => `\`${code.trim()}\``)
    .replace(/<code>([\s\S]*?)<\/code>/gi, (_, code: string) => `\n\`\`\`csharp\n${code.trim()}\n\`\`\`\n`)
    .replace(/<para>/gi, '\n\n')
    .replace(/<\/para>/gi, '');
  return stripXmlTags(withTags)
    .replace(/&(?:lt|gt|quot|apos|#39|amp);/gi, (ent) => XML_ENTITIES[ent.toLowerCase()] ?? ent)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseXmlDoc(rawXml: string): XmlDoc {
  const params = new Map<string, string>();
  const typeParams = new Map<string, string>();
  const exceptions: { type: string; desc: string }[] = [];
  const inheritdoc = /<inheritdoc\b/i.test(rawXml);

  const summaryMatch = /<summary>([\s\S]*?)<\/summary>/i.exec(rawXml);
  const valueMatch = /<value>([\s\S]*?)<\/value>/i.exec(rawXml);
  const remarksMatch = /<remarks>([\s\S]*?)<\/remarks>/i.exec(rawXml);
  const returnsMatch = /<returns>([\s\S]*?)<\/returns>/i.exec(rawXml);

  for (const m of rawXml.matchAll(/<param\s+name=["']([^"']+)["']>([\s\S]*?)<\/param>/gi)) {
    params.set(m[1], cleanXmlText(m[2]));
  }
  for (const m of rawXml.matchAll(/<typeparam\s+name=["']([^"']+)["']>([\s\S]*?)<\/typeparam>/gi)) {
    typeParams.set(m[1], cleanXmlText(m[2]));
  }
  for (const m of rawXml.matchAll(/<exception\s+cref=["']([^"']+)["']>([\s\S]*?)<\/exception>/gi)) {
    exceptions.push({ type: formatCref(m[1]), desc: cleanXmlText(m[2]) });
  }

  return {
    summary: summaryMatch ? cleanXmlText(summaryMatch[1]) : undefined,
    value: valueMatch ? cleanXmlText(valueMatch[1]) : undefined,
    remarks: remarksMatch ? cleanXmlText(remarksMatch[1]) : undefined,
    returns: returnsMatch ? cleanXmlText(returnsMatch[1]) : undefined,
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

  // Verify only whitespace between last doc comment and declStart
  const between = src.slice(comments[idx].end, declStart);
  if (/[^\s]/.test(between)) return undefined;

  const lines: string[] = [];
  let cur = idx;
  while (cur >= 0 && comments[cur].kind === 'doc') {
    if (cur < idx) {
      const gap = src.slice(comments[cur].end, comments[cur + 1].start);
      const firstNl = gap.indexOf('\n');
      if ((firstNl >= 0 && gap.indexOf('\n', firstNl + 1) >= 0) || /[^\s]/.test(gap)) break;
    }
    lines.push(comments[cur].text.replace(/^\/\/\/\s?/, ''));
    cur--;
  }
  if (lines.length === 0) return undefined;
  lines.reverse();
  return parseXmlDoc(lines.join('\n'));
}

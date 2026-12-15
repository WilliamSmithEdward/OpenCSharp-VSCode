/**
 * Folding ranges, Smart Select ranges, and document links for C# files.
 */
import type { Span } from './ast';
import { pathAt, walk } from './ast';
import type { Doc } from './service';

export interface FoldRange {
  startLine: number;
  endLine: number;
  kind?: 'comment' | 'imports' | 'region';
}

export interface DocLink {
  span: Span;
  targetName: string;
}

function lineStartsOf(src: string): number[] {
  const starts = [0];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function foldingRanges(doc: Doc): FoldRange[] {
  const starts = lineStartsOf(doc.src);
  const ranges: FoldRange[] = [];
  const seen = new Set<string>();
  const pushRange = (r: FoldRange): void => {
    if (r.endLine <= r.startLine) return;
    const key = `${r.startLine}:${r.endLine}`;
    if (seen.has(key)) return;
    seen.add(key);
    ranges.push(r);
  };

  // 1. Contiguous using block
  if (doc.ast.usings.length >= 2) {
    const s = lineOf(starts, doc.ast.usings[0].start);
    const e = lineOf(starts, doc.ast.usings[doc.ast.usings.length - 1].end);
    pushRange({ startLine: s, endLine: e, kind: 'imports' });
  }

  // 2. #region ... #endregion, #if ... #endif, block comments, and XML doc blocks
  const regionStack: number[] = [];
  const ifStack: number[] = [];
  let docStart = -1;
  let docEnd = -1;
  for (const c of doc.comments) {
    const sLine = lineOf(starts, c.start);
    const eLine = lineOf(starts, c.end);
    if (c.kind === 'doc') {
      if (docStart < 0) {
        docStart = sLine;
        docEnd = eLine;
      } else if (sLine <= docEnd + 1) {
        docEnd = eLine;
      } else {
        pushRange({ startLine: docStart, endLine: docEnd, kind: 'comment' });
        docStart = sLine;
        docEnd = eLine;
      }
      continue;
    }
    if (docStart >= 0) {
      pushRange({ startLine: docStart, endLine: docEnd, kind: 'comment' });
      docStart = -1;
    }
    if (c.kind === 'block' && eLine > sLine) {
      pushRange({ startLine: sLine, endLine: eLine, kind: 'comment' });
    } else if (c.kind === 'directive') {
      const trimmed = c.text.trim();
      if (/^#\s*region\b/.test(trimmed)) {
        regionStack.push(sLine);
      } else if (/^#\s*endregion\b/.test(trimmed) && regionStack.length > 0) {
        const openLine = regionStack.pop()!;
        pushRange({ startLine: openLine, endLine: sLine, kind: 'region' });
      } else if (/^#\s*if\b/.test(trimmed)) {
        ifStack.push(sLine);
      } else if (/^#\s*endif\b/.test(trimmed) && ifStack.length > 0) {
        const openLine = ifStack.pop()!;
        pushRange({ startLine: openLine, endLine: sLine, kind: 'region' });
      }
    }
  }
  if (docStart >= 0) {
    pushRange({ startLine: docStart, endLine: docEnd, kind: 'comment' });
  }

  // 3. AST declarations, blocks, switch expressions, and multiline initializers
  walk(doc.ast, (n) => {
    if (n.kind === 'Namespace' && n.usings.length >= 2) {
      const us = lineOf(starts, n.usings[0].start);
      const ue = lineOf(starts, n.usings[n.usings.length - 1].end);
      pushRange({ startLine: us, endLine: ue, kind: 'imports' });
    }
    if (
      n.kind === 'Namespace' || n.kind === 'Type' || n.kind === 'Method' || n.kind === 'Constructor'
      || n.kind === 'Property' || n.kind === 'Block' || n.kind === 'Switch' || n.kind === 'SwitchExpr'
      || n.kind === 'Collection' || (n.kind === 'New' && n.initializer && n.initializer.length > 0)
    ) {
      const s = lineOf(starts, n.start);
      const e = lineOf(starts, n.end);
      pushRange({ startLine: s, endLine: e });
    }
  });

  return ranges;
}

export function selectionRanges(doc: Doc, offset: number): Span[] {
  const path = pathAt(doc.ast, offset);
  const spans: Span[] = [];
  // Prepend innermost token span so Smart Select selects identifiers/literals before expanding to enclosing declarations
  let lo = 0;
  let hi = doc.tokens.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const t = doc.tokens[mid];
    if (offset < t.start) hi = mid - 1;
    else if (offset >= t.end) lo = mid + 1;
    else { hit = mid; break; }
  }
  const tok = hit >= 0 ? doc.tokens[hit] : (hi >= 0 && doc.tokens[hi].end === offset ? doc.tokens[hi] : undefined);
  if (tok && tok.end > tok.start && (tok.kind === 'ident' || tok.kind === 'keyword' || tok.kind === 'string' || tok.kind === 'number' || tok.kind === 'char')) {
    spans.push({ start: tok.start, end: tok.end });
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const n = path[i];
    const last = spans[spans.length - 1];
    if (!last || last.start !== n.start || last.end !== n.end) {
      if (!last || (n.start <= last.start && n.end >= last.end)) {
        spans.push({ start: n.start, end: n.end });
      }
    }
  }
  return spans;
}

export function documentLinks(doc: Doc): DocLink[] {
  const links: DocLink[] = [];
  for (const c of doc.comments) {
    if (c.kind !== 'doc') continue;
    for (const m of c.text.matchAll(/cref\s*=\s*(["'])([^"']+)\1/g)) {
      const rawVal = m[2].trim();
      let targetName = rawVal.replace(/^[A-Z]:/, '').replace(/\{[^}]*\}/g, '');
      if (targetName.endsWith(')')) {
        const open = targetName.indexOf('(');
        if (open >= 0) targetName = targetName.slice(0, open);
      }
      if (!targetName) continue;
      const quoteIdx = m[0].indexOf(m[1]);
      const valOffset = c.start + (m.index ?? 0) + quoteIdx + 1;
      links.push({
        span: { start: valOffset, end: valOffset + m[2].length },
        targetName,
      });
    }
  }
  return links;
}

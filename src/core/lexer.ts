/**
 * Full C# 8 through C# 14 lexer with zero third-party dependencies.
 * Preserves character offsets, XML doc comments, trivia comments, and preprocessor directives.
 */
export type TokenKind =
  | 'ident'
  | 'keyword'
  | 'number'
  | 'string'
  | 'char'
  | 'punct'
  | 'eof';

export interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
  /** True when the identifier was written with a leading `@` verbatim prefix. */
  verbatim?: boolean;
  /** True when the string literal is a raw string (`"""..."""`). */
  raw?: boolean;
  /** True when the string literal is an interpolated string (`$"..."`). */
  interpolated?: boolean;
}

export interface Comment {
  kind: 'line' | 'block' | 'doc' | 'directive';
  text: string;
  start: number;
  end: number;
}

export interface LexResult {
  tokens: Token[];
  comments: Comment[];
}

export const KEYWORDS = new Set<string>([
  'abstract', 'as', 'base', 'bool', 'break', 'byte', 'case', 'catch', 'char',
  'checked', 'class', 'const', 'continue', 'decimal', 'default', 'delegate',
  'do', 'double', 'else', 'enum', 'event', 'explicit', 'extern', 'false',
  'finally', 'fixed', 'float', 'for', 'foreach', 'goto', 'if', 'implicit',
  'in', 'int', 'interface', 'internal', 'is', 'lock', 'long', 'namespace',
  'new', 'null', 'object', 'operator', 'out', 'override', 'params', 'private',
  'protected', 'public', 'readonly', 'ref', 'return', 'sbyte', 'sealed',
  'short', 'sizeof', 'stackalloc', 'static', 'string', 'struct', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'uint', 'ulong', 'unchecked',
  'unsafe', 'ushort', 'using', 'virtual', 'void', 'volatile', 'while',
]);

export const CONTEXTUAL_KEYWORDS = new Set<string>([
  'add', 'allows', 'alias', 'and', 'ascending', 'args', 'async', 'await', 'by',
  'descending', 'dynamic', 'equals', 'extension', 'field', 'file', 'from', 'get',
  'global', 'group', 'init', 'into', 'join', 'let', 'managed', 'nameof', 'nint',
  'not', 'notnull', 'nuint', 'on', 'or', 'orderby', 'partial', 'record', 'remove',
  'required', 'scoped', 'select', 'set', 'unmanaged', 'value', 'var', 'when',
  'where', 'with', 'yield',
]);

export const PRIMITIVE_TYPES = new Set<string>([
  'bool', 'byte', 'sbyte', 'char', 'decimal', 'double', 'float',
  'int', 'uint', 'long', 'ulong', 'short', 'ushort', 'object', 'string',
  'void', 'dynamic', 'nint', 'nuint',
]);

export function isUnicodeWhitespace(c: number): boolean {
  return c === 0x00A0 || c === 0x0085 || c === 0x1680
    || (c >= 0x2000 && c <= 0x200A)
    || c === 0x2028 || c === 0x2029 || c === 0x202F || c === 0x205F || c === 0x3000 || c === 0xFEFF;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (c >= 128 && !isUnicodeWhitespace(c));
}

function isIdentPart(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isHex(c: number): boolean {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

const THREE_CHAR_PUNCT = new Set(['>>>', '>>=', '<<=', '??=']);
const TWO_CHAR_PUNCT = new Set([
  '=>', '??', '?.', '?[', '::', '..', '++', '--', '&&', '||', '==', '!=',
  '<=', '>=', '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '->',
]);

function stripBlockComments(s: string): string {
  if (!s.includes('/*')) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf('/*', i);
    if (open < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, open) + ' ';
    const close = s.indexOf('*/', open + 2);
    if (close < 0) break;
    i = close + 2;
  }
  return out;
}

/** Evaluates a C# preprocessor boolean expression (`NET8_0_OR_GREATER && !NETFRAMEWORK`). */
export function evalPreprocessorExpr(expr: string, defines: ReadonlySet<string>): boolean {
  const clean = stripBlockComments(expr).replace(/\/\/.*$/, '').trim();
  if (!clean) return false;
  const parts: string[] = [];
  for (const m of clean.matchAll(/&&|\|\||==|!=|[!()]|[A-Za-z_][A-Za-z0-9_]*/g)) {
    parts.push(m[0]);
  }
  let idx = 0;
  let depth = 0;
  const MAX_PP_DEPTH = 128;
  const parseOr = (): boolean => {
    let v = parseAnd();
    while (parts[idx] === '||') { idx++; v = parseAnd() || v; }
    return v;
  };
  const parseAnd = (): boolean => {
    let v = parseEq();
    while (parts[idx] === '&&') { idx++; v = parseEq() && v; }
    return v;
  };
  const parseEq = (): boolean => {
    let v = parseUnary();
    while (parts[idx] === '==' || parts[idx] === '!=') {
      const op = parts[idx++];
      const r = parseUnary();
      v = op === '==' ? v === r : v !== r;
    }
    return v;
  };
  const parseUnary = (): boolean => {
    if (depth >= MAX_PP_DEPTH) {
      idx = parts.length;
      return false;
    }
    if (parts[idx] === '!') {
      idx++;
      depth++;
      try {
        return !parseUnary();
      } finally {
        depth--;
      }
    }
    if (parts[idx] === '(') {
      idx++;
      depth++;
      try {
        const v = parseOr();
        if (parts[idx] === ')') idx++;
        return v;
      } finally {
        depth--;
      }
    }
    const sym = parts[idx++] ?? '';
    if (sym === 'true') return true;
    if (sym === 'false') return false;
    return defines.has(sym);
  };
  return parseOr();
}

export function lex(src: string, defines?: ReadonlySet<string>): LexResult {
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  const len = src.length;
  let i = 0;
  const activeDefines = new Set<string>(defines ?? []);
  // Stack of preprocessor `#if` frames: { parentActive, taken, active }
  const ppStack: { parentActive: boolean; taken: boolean; active: boolean }[] = [];
  const isActive = (): boolean => ppStack.length === 0 || ppStack[ppStack.length - 1].active;

  /** Scans a C# string literal starting at `start` (regular, verbatim, interpolated, or raw), supporting nested interpolated/raw strings inside `{...}` holes. */
  const scanStringEnd = (start: number, depth = 0): { end: number; raw: boolean; verbatim: boolean; interpolated: boolean } | undefined => {
    let p = start;
    let dollars = 0;
    let verbatim = false;
    while (p < len && src.charCodeAt(p) === 36) { dollars++; p++; }
    if (p < len && src.charCodeAt(p) === 64) { verbatim = true; p++; }
    while (p < len && src.charCodeAt(p) === 36) { dollars++; p++; }
    if (p >= len || src.charCodeAt(p) !== 34) return undefined;

    let quotes = 0;
    while (p + quotes < len && src.charCodeAt(p + quotes) === 34) quotes++;
    if (quotes >= 3 && !verbatim) {
      p += quotes;
      let inHole = false;
      let holeBraceDepth = 0;
      while (p < len) {
        const c = src.charCodeAt(p);
        if (dollars > 0 && inHole) {
          if (c === 123) {
            holeBraceDepth++;
            p++;
            continue;
          }
          if (c === 125) {
            if (holeBraceDepth > 0) {
              holeBraceDepth--;
              p++;
              continue;
            }
            let closeRun = 0;
            while (p + closeRun < len && src.charCodeAt(p + closeRun) === 125) closeRun++;
            if (closeRun >= dollars) {
              p += dollars;
              inHole = false;
            } else {
              p += closeRun;
            }
            continue;
          }
          if (c === 39) {
            p++;
            while (p < len && src.charCodeAt(p) !== 39) {
              p += src.charCodeAt(p) === 92 && p + 1 < len ? 2 : 1;
            }
            if (p < len) p++;
            continue;
          }
          if (c === 47 && p + 1 < len) {
            const c1 = src.charCodeAt(p + 1);
            if (c1 === 47) {
              p += 2;
              while (p < len && src.charCodeAt(p) !== 10 && src.charCodeAt(p) !== 13) p++;
              continue;
            }
            if (c1 === 42) {
              p += 2;
              while (p + 1 < len && !(src.charCodeAt(p) === 42 && src.charCodeAt(p + 1) === 47)) p++;
              p = p + 1 < len ? p + 2 : len;
              continue;
            }
          }
          if (depth < 16 && (c === 34 || c === 36 || (c === 64 && p + 1 < len && (src.charCodeAt(p + 1) === 34 || src.charCodeAt(p + 1) === 36)))) {
            const nested = scanStringEnd(p, depth + 1);
            if (nested) {
              p = nested.end;
              continue;
            }
            if (c === 36) {
              while (p < len && src.charCodeAt(p) === 36) p++;
              continue;
            }
          }
          p++;
          continue;
        }
        if (dollars > 0 && c === 123) {
          let openRun = 0;
          while (p + openRun < len && src.charCodeAt(p + openRun) === 123) openRun++;
          p += openRun;
          if (openRun >= dollars) {
            inHole = true;
            holeBraceDepth = 0;
          }
          continue;
        }
        if (c === 34) {
          let run = 0;
          while (p + run < len && src.charCodeAt(p + run) === 34) run++;
          p += run;
          if (run >= quotes) break;
        } else {
          p++;
        }
      }
      if (p + 1 < len && (src.charCodeAt(p) === 117 || src.charCodeAt(p) === 85) && src.charCodeAt(p + 1) === 56) {
        p += 2;
      }
      return { end: p, raw: true, verbatim: false, interpolated: dollars > 0 };
    }

    p++; // skip opening "
    let braceDepth = 0;
    while (p < len) {
      const c = src.charCodeAt(p);
      if (dollars > 0 && c === 123) {
        if (p + 1 < len && src.charCodeAt(p + 1) === 123 && braceDepth === 0) {
          p += 2;
          continue;
        }
        braceDepth++;
        p++;
        continue;
      }
      if (dollars > 0 && braceDepth > 0) {
        if (c === 125) {
          braceDepth--;
          p++;
          continue;
        }
        // Escape sequences inside interpolated string format clauses (e.g. `$"{dt:HH:mm:ss \"UTC\"z}"`)
        if (!verbatim && c === 92 && p + 1 < len) {
          p += 2;
          continue;
        }
        if (c === 39) {
          p++;
          while (p < len && src.charCodeAt(p) !== 39) {
            p += src.charCodeAt(p) === 92 && p + 1 < len ? 2 : 1;
          }
          if (p < len) p++;
          continue;
        }
        // Nested string literal inside interpolation hole (plain, verbatim, interpolated, or raw)
        if (depth < 16 && (c === 34 || c === 36 || (c === 64 && p + 1 < len && (src.charCodeAt(p + 1) === 34 || src.charCodeAt(p + 1) === 36)))) {
          const nested = scanStringEnd(p, depth + 1);
          if (nested) {
            p = nested.end;
            continue;
          }
          if (c === 36) {
            while (p < len && src.charCodeAt(p) === 36) p++;
            continue;
          }
        }
        p++;
        continue;
      }
      if (verbatim) {
        if (c === 34) {
          if (p + 1 < len && src.charCodeAt(p + 1) === 34) {
            p += 2;
            continue;
          }
          p++;
          break;
        }
        p++;
      } else {
        if (c === 92 && p + 1 < len) {
          p += 2;
          continue;
        }
        if (c === 34 || c === 10 || c === 13) {
          if (c === 34) p++;
          break;
        }
        p++;
      }
    }
    if (p + 1 < len && (src.charCodeAt(p) === 117 || src.charCodeAt(p) === 85) && src.charCodeAt(p + 1) === 56) {
      p += 2;
    }
    return { end: p, raw: false, verbatim, interpolated: dollars > 0 };
  };

  const scanUnicodeEscape = (pos: number): number => {
    if (src.charCodeAt(pos) !== 92 || pos + 5 >= len) return 0;
    const u = src.charCodeAt(pos + 1);
    const digits = u === 117 ? 4 : u === 85 ? 8 : 0; // 'u' | 'U'
    if (digits === 0 || pos + 2 + digits > len) return 0;
    for (let k = 0; k < digits; k++) {
      if (!isHex(src.charCodeAt(pos + 2 + k))) return 0;
    }
    return 2 + digits;
  };

  while (i < len) {
    const ch = src.charCodeAt(i);

    // Whitespace (C# §6.3.2 & §6.3.3: ASCII whitespace, Unicode Zs spaces, line/paragraph separators, BOM)
    if (ch === 32 || ch === 9 || ch === 13 || ch === 10 || ch === 11 || ch === 12 || (ch >= 0x85 && isUnicodeWhitespace(ch))) {
      i++;
      continue;
    }

    // Comments: //, ///, /* ... */
    if (ch === 47 && i + 1 < len) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        const start = i;
        const isDoc = i + 2 < len && src.charCodeAt(i + 2) === 47 && (i + 3 >= len || src.charCodeAt(i + 3) !== 47);
        i += 2;
        while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
        comments.push({ kind: isDoc ? 'doc' : 'line', text: src.slice(start, i), start, end: i });
        continue;
      }
      if (next === 42) {
        const start = i;
        i += 2;
        while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
        i = i + 1 < len ? i + 2 : len;
        comments.push({ kind: 'block', text: src.slice(start, i), start, end: i });
        continue;
      }
    }

    // Preprocessor directive (#region, #if, #elif, #else, #endif, #nullable, #pragma, etc.)
    if (ch === 35) {
      const start = i;
      while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
      const text = src.slice(start, i);
      comments.push({ kind: 'directive', text, start, end: i });
      if (activeDefines) {
        const trimmed = text.slice(1).trim();
        const defM = /^define\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
        const undefM = defM ? null : /^undef\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
        if (defM) {
          if (isActive()) activeDefines.add(defM[1]);
        } else if (undefM) {
          if (isActive()) activeDefines.delete(undefM[1]);
        } else if (/^if\b/.test(trimmed)) {
          const parentActive = isActive();
          const cond = parentActive && evalPreprocessorExpr(trimmed.slice(2), activeDefines);
          ppStack.push({ parentActive, taken: cond, active: cond });
        } else if (/^elif\b/.test(trimmed) && ppStack.length > 0) {
          const top = ppStack[ppStack.length - 1];
          const cond = top.parentActive && !top.taken && evalPreprocessorExpr(trimmed.slice(4), activeDefines);
          top.active = cond;
          if (cond) top.taken = true;
        } else if (/^else\b/.test(trimmed) && ppStack.length > 0) {
          const top = ppStack[ppStack.length - 1];
          top.active = top.parentActive && !top.taken;
          top.taken = true;
        } else if (/^endif\b/.test(trimmed) && ppStack.length > 0) {
          ppStack.pop();
        }
      }
      continue;
    }

    // Skip inactive preprocessor branches when `defines` is active
    if (!isActive()) {
      while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
      continue;
    }

    // String literals: regular "...", verbatim @"...", interpolated $"...", $@"...", @$"...", raw """...""", $$"""..."""
    if (ch === 34 || ch === 36 || (ch === 64 && i + 1 < len && (src.charCodeAt(i + 1) === 34 || src.charCodeAt(i + 1) === 36))) {
      const start = i;
      const scanned = scanStringEnd(start);
      if (scanned) {
        i = scanned.end;
        tokens.push({
          kind: 'string',
          text: src.slice(start, i),
          start,
          end: i,
          raw: scanned.raw || undefined,
          verbatim: scanned.verbatim || undefined,
          interpolated: scanned.interpolated,
        });
        continue;
      }
      if (ch === 36) {
        while (i < len && src.charCodeAt(i) === 36) {
          tokens.push({ kind: 'punct', text: '$', start: i, end: i + 1 });
          i++;
        }
        continue;
      }
    }

    // Verbatim identifier (@class, @event, @\u0066, etc.)
    if (ch === 64 && i + 1 < len && (isIdentStart(src.charCodeAt(i + 1)) || scanUnicodeEscape(i + 1) > 0)) {
      const start = i;
      i += 1;
      const esc0 = scanUnicodeEscape(i);
      i += esc0 > 0 ? esc0 : 1;
      while (i < len) {
        if (isIdentPart(src.charCodeAt(i))) { i++; continue; }
        const esc = scanUnicodeEscape(i);
        if (esc > 0) { i += esc; continue; }
        break;
      }
      tokens.push({ kind: 'ident', text: src.slice(start + 1, i), start, end: i, verbatim: true });
      continue;
    }

    // Character literal
    if (ch === 39) {
      const start = i++;
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c === 92 && i + 1 < len) { i += 2; continue; }
        if (c === 39 || c === 10 || c === 13) {
          if (c === 39) i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: 'char', text: src.slice(start, i), start, end: i });
      continue;
    }

    // Number literal
    if (isDigit(ch) || (ch === 46 && i + 1 < len && isDigit(src.charCodeAt(i + 1)))) {
      const start = i;
      if (ch === 48 && i + 1 < len && (src.charCodeAt(i + 1) === 120 || src.charCodeAt(i + 1) === 88)) {
        i += 2;
        while (i < len && (isHex(src.charCodeAt(i)) || src.charCodeAt(i) === 95)) i++;
      } else if (ch === 48 && i + 1 < len && (src.charCodeAt(i + 1) === 98 || src.charCodeAt(i + 1) === 66)) {
        i += 2;
        while (i < len && (src.charCodeAt(i) === 48 || src.charCodeAt(i) === 49 || src.charCodeAt(i) === 95)) i++;
      } else {
        while (i < len && (isDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)) i++;
        if (i < len && src.charCodeAt(i) === 46 && i + 1 < len && isDigit(src.charCodeAt(i + 1))) {
          i++;
          while (i < len && (isDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)) i++;
        }
        if (i < len && (src.charCodeAt(i) === 101 || src.charCodeAt(i) === 69)) {
          i++;
          if (i < len && (src.charCodeAt(i) === 43 || src.charCodeAt(i) === 45)) i++;
          while (i < len && (isDigit(src.charCodeAt(i)) || src.charCodeAt(i) === 95)) i++;
        }
      }
      // Numeric suffixes: f, d, m, u, l, ul, lu
      while (i < len) {
        const s = src.charCodeAt(i);
        if (s === 102 || s === 70 || s === 100 || s === 68 || s === 109 || s === 77 || s === 117 || s === 85 || s === 108 || s === 76) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: 'number', text: src.slice(start, i), start, end: i });
      continue;
    }

    // Identifier or keyword (supports ECMA-334 \uXXXX / \UXXXXXXXX Unicode identifier escapes)
    const startEsc = isIdentStart(ch) ? 0 : scanUnicodeEscape(i);
    if (isIdentStart(ch) || startEsc > 0) {
      const start = i;
      i += startEsc > 0 ? startEsc : 1;
      while (i < len) {
        if (isIdentPart(src.charCodeAt(i))) { i++; continue; }
        const esc = scanUnicodeEscape(i);
        if (esc > 0) { i += esc; continue; }
        break;
      }
      const text = src.slice(start, i);
      tokens.push({ kind: !startEsc && KEYWORDS.has(text) ? 'keyword' : 'ident', text, start, end: i });
      continue;
    }

    // 4-char punctuator: >>>=
    if (i + 3 < len && src.slice(i, i + 4) === '>>>=') {
      tokens.push({ kind: 'punct', text: '>>>=', start: i, end: i + 4 });
      i += 4;
      continue;
    }
    // 3-char punctuators
    if (i + 2 < len) {
      const three = src.slice(i, i + 3);
      if (THREE_CHAR_PUNCT.has(three)) {
        tokens.push({ kind: 'punct', text: three, start: i, end: i + 3 });
        i += 3;
        continue;
      }
    }
    // 2-char punctuators
    if (i + 1 < len) {
      const two = src.slice(i, i + 2);
      if (TWO_CHAR_PUNCT.has(two)) {
        tokens.push({ kind: 'punct', text: two, start: i, end: i + 2 });
        i += 2;
        continue;
      }
    }

    // Single-char punctuator
    tokens.push({ kind: 'punct', text: src[i], start: i, end: i + 1 });
    i++;
  }

  tokens.push({ kind: 'eof', text: '', start: len, end: len });
  return { tokens, comments };
}

/**
 * Token-verified C# whitespace formatter.
 * Refuses to emit changes unless the formatted output lexes to the exact same token stream.
 * Preserves multiline verbatim strings (`@"..."`), raw string literals (`"""..."""`),
 * block comments, and preprocessor `#if`/`#else`/`#endif` indent stacks.
 */
import { lex, type Token } from './lexer';
import { parse } from './parser';

export interface FormatOptions {
  tabSize: number;
  insertSpaces: boolean;
  braces: 'allman' | 'kr' | 'keep';
}

interface ScanState {
  inBlockComment: boolean;
  inVerbatimString: boolean;
  inInterpolatedString: boolean;
  verbatimInterpolated: boolean;
  braceDepth: number;
  rawQuotes: number; // 0 if not in raw string literal, else >= 3
}

function tokensMatch(ta: readonly Token[], tb: readonly Token[]): boolean {
  if (ta.length !== tb.length) return false;
  for (let i = 0; i < ta.length; i++) {
    if (ta[i].kind !== tb[i].kind || ta[i].text !== tb[i].text) return false;
  }
  return true;
}

/**
 * Scans one line of C# source updating multiline literal/comment state,
 * and counts `{` / `}` brace tokens that appear in real code (not in strings, chars, or comments).
 */
function scanLineBraces(line: string, state: ScanState): { opens: number; closes: number; leadingClose: number; hasCode: boolean } {
  let opens = 0;
  let closes = 0;
  let leadingClose = 0;
  let sawCode = false;
  const len = line.length;
  let i = 0;

  while (i < len) {
    const ch = line.charCodeAt(i);

    if (state.rawQuotes > 0) {
      if (ch === 34) {
        let run = 0;
        while (i + run < len && line.charCodeAt(i + run) === 34) run++;
        i += run;
        if (run >= state.rawQuotes) state.rawQuotes = 0;
      } else {
        i++;
      }
      continue;
    }

    if (state.inBlockComment) {
      if (ch === 42 /* * */ && i + 1 < len && line.charCodeAt(i + 1) === 47 /* / */) {
        state.inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (state.inInterpolatedString) {
      if (state.braceDepth > 0) {
        if (ch === 125) { state.braceDepth--; i++; continue; }
        if (ch === 123) { state.braceDepth++; i++; continue; }
        if (ch === 92 && i + 1 < len) { i += 2; continue; }
        if (ch === 39) {
          i++;
          while (i < len && line.charCodeAt(i) !== 39) { i += line.charCodeAt(i) === 92 && i + 1 < len ? 2 : 1; }
          if (i < len) i++;
          continue;
        }
        if (ch === 34) {
          i++;
          while (i < len && line.charCodeAt(i) !== 34) { i += line.charCodeAt(i) === 92 && i + 1 < len ? 2 : 1; }
          if (i < len) i++;
          continue;
        }
        i++;
        continue;
      }
      if (ch === 123) {
        if (i + 1 < len && line.charCodeAt(i + 1) === 123) { i += 2; continue; }
        state.braceDepth = 1;
        i++;
        continue;
      }
      if (ch === 92 && i + 1 < len) { i += 2; continue; }
      if (ch === 34) {
        state.inInterpolatedString = false;
        state.braceDepth = 0;
        i++;
        continue;
      }
      i++;
      continue;
    }

    if (state.inVerbatimString) {
      if (state.verbatimInterpolated && state.braceDepth > 0) {
        if (ch === 125) { state.braceDepth--; i++; continue; }
        if (ch === 123) { state.braceDepth++; i++; continue; }
        if (ch === 39) {
          i++;
          while (i < len && line.charCodeAt(i) !== 39) { i += line.charCodeAt(i) === 92 && i + 1 < len ? 2 : 1; }
          if (i < len) i++;
          continue;
        }
        if (ch === 34) {
          i++;
          while (i < len && line.charCodeAt(i) !== 34) { i += line.charCodeAt(i) === 92 && i + 1 < len ? 2 : 1; }
          if (i < len) i++;
          continue;
        }
        i++;
        continue;
      }
      if (state.verbatimInterpolated && ch === 123) {
        if (i + 1 < len && line.charCodeAt(i + 1) === 123) { i += 2; continue; }
        state.braceDepth = 1;
        i++;
        continue;
      }
      if (ch === 34) {
        if (i + 1 < len && line.charCodeAt(i + 1) === 34) {
          i += 2; // escaped ""
        } else {
          state.inVerbatimString = false;
          state.verbatimInterpolated = false;
          state.braceDepth = 0;
          i++;
        }
      } else {
        i++;
      }
      continue;
    }

    // Skip whitespace
    if (ch === 32 || ch === 9) {
      i++;
      continue;
    }

    // Line comment
    if (ch === 47 && i + 1 < len && line.charCodeAt(i + 1) === 47) {
      break;
    }

    // Block comment start
    if (ch === 47 && i + 1 < len && line.charCodeAt(i + 1) === 42) {
      state.inBlockComment = true;
      i += 2;
      continue;
    }

    // String literals: regular "...", verbatim @"..." / $@"..." / @$"...", raw """...""" / $$"""..."""
    if (ch === 34 || ch === 36 || (ch === 64 && i + 1 < len && (line.charCodeAt(i + 1) === 34 || line.charCodeAt(i + 1) === 36))) {
      let j = i;
      let dollars = 0;
      let verbatim = false;
      while (j < len && line.charCodeAt(j) === 36) { dollars++; j++; }
      if (j < len && line.charCodeAt(j) === 64) { verbatim = true; j++; }
      while (j < len && line.charCodeAt(j) === 36) { dollars++; j++; }
      if (j < len && line.charCodeAt(j) === 34) {
        sawCode = true;
        let quotes = 0;
        while (j + quotes < len && line.charCodeAt(j + quotes) === 34) quotes++;
        if (quotes >= 3 && !verbatim) {
          state.rawQuotes = quotes;
          i = j + quotes;
          continue;
        }
        if (verbatim) {
          state.inVerbatimString = true;
          state.verbatimInterpolated = dollars > 0;
          state.braceDepth = 0;
          i = j + 1;
          continue;
        }
        if (dollars > 0) {
          state.inInterpolatedString = true;
          state.braceDepth = 0;
          i = j + 1;
          continue;
        }
        // Single-line plain string literal
        i = j + 1;
        while (i < len) {
          const c = line.charCodeAt(i);
          if (c === 92 && i + 1 < len) { i += 2; continue; }
          if (c === 34) { i++; break; }
          i++;
        }
        continue;
      }
      if (ch === 36) {
        sawCode = true;
        while (i < len && line.charCodeAt(i) === 36) i++;
        continue;
      }
    }

    // Char literal
    if (ch === 39) {
      sawCode = true;
      i++;
      while (i < len) {
        const c = line.charCodeAt(i);
        if (c === 92 && i + 1 < len) { i += 2; continue; }
        if (c === 39) { i++; break; }
        i++;
      }
      continue;
    }

    if (ch === 123 /* { */) {
      sawCode = true;
      opens++;
    } else if (ch === 125 /* } */) {
      if (!sawCode) leadingClose++;
      closes++;
    } else {
      sawCode = true;
    }
    i++;
  }

  if (state.inInterpolatedString && state.braceDepth === 0) {
    state.inInterpolatedString = false;
  }
  return { opens, closes, leadingClose, hasCode: sawCode };
}

export function formatCSharp(
  src: string,
  opts: FormatOptions,
  defines?: ReadonlySet<string>,
  preParsed?: { errors: readonly unknown[]; tokens: readonly Token[] },
): string | undefined {
  const parsed = preParsed ?? parse(src, defines);
  if (parsed.errors.length > 0) return undefined;

  const tabSize = Number.isFinite(opts.tabSize) ? Math.max(0, Math.min(16, Math.floor(opts.tabSize))) : 4;
  const indentUnit = opts.insertSpaces ? ' '.repeat(tabSize) : '\t';
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const rawLines = src.split(/\r?\n/);

  // Pass 1: Optional brace placement transform (strictly outside multiline strings & comments)
  const expanded: string[] = [];
  const pass1State: ScanState = { inBlockComment: false, inVerbatimString: false, inInterpolatedString: false, verbatimInterpolated: false, braceDepth: 0, rawQuotes: 0 };
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const inLiteralBefore = pass1State.inBlockComment || pass1State.inVerbatimString || pass1State.inInterpolatedString || pass1State.rawQuotes > 0;
    const prevState: ScanState = { ...pass1State };
    scanLineBraces(line, pass1State);
    const inLiteralAfter = pass1State.inBlockComment || pass1State.inVerbatimString || pass1State.inInterpolatedString || pass1State.rawQuotes > 0;

    if (!inLiteralBefore && !inLiteralAfter && opts.braces !== 'keep') {
      const trimmed = line.trim();
      if (
        opts.braces === 'allman' &&
        trimmed.length > 1 &&
        trimmed.endsWith('{') &&
        !trimmed.startsWith('//') &&
        !trimmed.startsWith('/*') &&
        !trimmed.startsWith('#') &&
        !trimmed.includes('//') &&
        !trimmed.includes('=>') &&
        !trimmed.includes('new ') &&
        !trimmed.includes('=')
      ) {
        const before = trimmed.slice(0, -1).trimEnd();
        if (before && !before.endsWith('{') && !before.endsWith('"') && !before.endsWith("'")) {
          // Verify the split keeps scanner state consistent
          const probe: ScanState = { ...prevState };
          scanLineBraces(before, probe);
          if (!probe.inBlockComment && !probe.inVerbatimString && probe.rawQuotes === 0) {
            expanded.push(before);
            expanded.push('{');
            continue;
          }
        }
      }
      if (opts.braces === 'kr' && trimmed === '{' && expanded.length > 0) {
        const prev = expanded[expanded.length - 1].trim();
        if (
          prev &&
          !prev.startsWith('//') &&
          !prev.startsWith('/*') &&
          !prev.startsWith('#') &&
          !prev.endsWith('{') &&
          !prev.endsWith('}') &&
          !prev.endsWith(';') &&
          !prev.includes('//') &&
          !prev.includes('/*')
        ) {
          expanded[expanded.length - 1] = `${expanded[expanded.length - 1].trimEnd()} {`;
          continue;
        }
      }
    }
    expanded.push(line);
  }

  // Pass 2: Indentation pass preserving verbatim/raw string lines verbatim and handling #if/#else stacks
  const MAX_INDENT_LEVEL = 64;
  const state: ScanState = { inBlockComment: false, inVerbatimString: false, inInterpolatedString: false, verbatimInterpolated: false, braceDepth: 0, rawQuotes: 0 };
  let level = 0;
  const ifStack: number[] = [];
  const out: string[] = [];

  for (const line of expanded) {
    // Inside a verbatim, raw, or multiline interpolated string literal, NEVER alter leading whitespace
    if (state.inVerbatimString || state.inInterpolatedString || state.rawQuotes > 0) {
      out.push(line);
      scanLineBraces(line, state);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      out.push('');
      continue;
    }

    if (state.inBlockComment) {
      out.push(indentUnit.repeat(Math.min(level, MAX_INDENT_LEVEL)) + (trimmed.startsWith('*') ? ' ' : '') + trimmed);
      const { opens: bcOpens, closes: bcCloses } = scanLineBraces(line, state);
      level = Math.max(0, level + bcOpens - bcCloses);
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (/^#\s*if\b/.test(trimmed)) {
        if (ifStack.length < 256) ifStack.push(level);
        out.push(trimmed);
      } else if (/^#\s*(?:elif|else)\b/.test(trimmed)) {
        if (ifStack.length > 0) level = ifStack[ifStack.length - 1];
        out.push(trimmed);
      } else if (/^#\s*endif\b/.test(trimmed)) {
        if (ifStack.length > 0) ifStack.pop();
        out.push(trimmed);
      } else if (/^#\s*(?:region|endregion)\b/.test(trimmed)) {
        out.push(indentUnit.repeat(Math.min(level, MAX_INDENT_LEVEL)) + trimmed);
      } else {
        out.push(trimmed);
      }
      continue;
    }

    const { opens, closes, leadingClose } = scanLineBraces(trimmed, state);
    const lineLevel = Math.min(MAX_INDENT_LEVEL, Math.max(0, level - leadingClose));
    const entersMultilineString = state.inVerbatimString || state.inInterpolatedString || state.rawQuotes > 0;
    // Preserve trailing spaces when the line opens a multiline verbatim/raw/interpolated string
    out.push(indentUnit.repeat(lineLevel) + (entersMultilineString ? line.trimStart() : trimmed));
    level = Math.max(0, level + opens - closes);
  }

  const formatted = out.join(eol);
  if (formatted === src) return undefined;
  // Final safety invariant: token stream must be 100% identical (reuse parsed.tokens!)
  if (!tokensMatch(parsed.tokens, lex(formatted, defines).tokens)) return undefined;
  return formatted;
}

/**
 * Computes line-scoped edits for range formatting or on-type formatting using the token-verified formatter.
 * Only edits lines overlapping `[startLine, endLine]` (0-based inclusive).
 */
export function formatCSharpRange(
  src: string,
  startLine: number,
  endLine: number,
  opts: FormatOptions,
  defines?: ReadonlySet<string>,
  preParsed?: { errors: readonly unknown[]; tokens: readonly Token[] },
): { startLine: number; endLine: number; newText: string } | undefined {
  // For range/on-type formatting keep existing brace line breaks so line numbers stay 1:1 aligned
  const formatted = formatCSharp(src, { ...opts, braces: 'keep' }, defines, preParsed);
  if (!formatted) return undefined;
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const origLines = src.split(/\r?\n/);
  const fmtLines = formatted.split(/\r?\n/);
  if (origLines.length !== fmtLines.length) return undefined;

  const s = Math.max(0, Math.min(startLine, origLines.length - 1));
  const e = Math.max(s, Math.min(endLine, origLines.length - 1));
  let changed = false;
  for (let i = s; i <= e; i++) {
    if (origLines[i] !== fmtLines[i]) { changed = true; break; }
  }
  if (!changed) return undefined;
  return { startLine: s, endLine: e, newText: fmtLines.slice(s, e + 1).join(eol) };
}

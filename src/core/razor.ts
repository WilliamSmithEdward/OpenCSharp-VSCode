/**
 * Zero-dependency Razor / Blazor (`.razor`, `.cshtml`) directive parser,
 * `@code` / `@functions` block extractor, outline, and folding engine.
 */
import type { Span } from './ast';
import { parse } from './parser';
import { extractSymbols, type SymKind } from './symbols';

export interface RazorCodeMember {
  name: string;
  kind: SymKind;
  detail: string;
  span: Span;
  nameSpan: Span;
}

export interface RazorDirective {
  name: string;
  argument: string;
  line: number;
  span: Span;
}

export interface RazorCodeBlock {
  kind: 'code' | 'functions';
  startLine: number;
  endLine: number;
  bodySpan: Span;
}

export interface RazorDoc {
  directives: RazorDirective[];
  codeBlocks: RazorCodeBlock[];
}

export const RAZOR_DIRECTIVES = [
  { name: 'page', detail: 'Specifies the route template for a Razor component or page', snippet: 'page "/$1"' },
  { name: 'inject', detail: 'Injects a service from the dependency injection container', snippet: 'inject ${1:IService} ${2:Service}' },
  { name: 'using', detail: 'Imports a C# namespace into the Razor file', snippet: 'using $1' },
  { name: 'model', detail: 'Declares the model type for a Razor view', snippet: 'model $1' },
  { name: 'inherits', detail: 'Specifies the base class for the generated component', snippet: 'inherits $1' },
  { name: 'implements', detail: 'Implements an interface on the generated component', snippet: 'implements $1' },
  { name: 'layout', detail: 'Specifies the layout component', snippet: 'layout $1' },
  { name: 'namespace', detail: 'Sets the namespace of the generated Razor component class', snippet: 'namespace $1' },
  { name: 'addTagHelper', detail: 'Makes Tag Helpers available in the Razor view', snippet: 'addTagHelper $1, $2' },
  { name: 'removeTagHelper', detail: 'Removes previously added Tag Helpers from the Razor view', snippet: 'removeTagHelper $1, $2' },
  { name: 'tagHelperPrefix', detail: 'Sets a tag prefix required for Tag Helpers', snippet: 'tagHelperPrefix $1' },
  { name: 'preservewhitespace', detail: 'Controls whether insignificant whitespace is preserved in component output', snippet: 'preservewhitespace true' },
  { name: 'rendermode', detail: 'Specifies the Blazor render mode (InteractiveServer, InteractiveWebAssembly, InteractiveAuto)', snippet: 'rendermode InteractiveServer' },
  { name: 'attribute', detail: 'Adds a C# attribute to the generated component class', snippet: 'attribute [$1]' },
  { name: 'typeparam', detail: 'Declares a generic type parameter on the component', snippet: 'typeparam $1' },
  { name: 'code', detail: 'Defines a C# code block for component state and methods', snippet: 'code {\n    $0\n}' },
  { name: 'functions', detail: 'Defines a C# functions block in a Razor page', snippet: 'functions {\n    $0\n}' },
  { name: 'section', detail: 'Defines a named content section', snippet: 'section $1 {\n    $0\n}' },
  { name: 'if', detail: 'Conditional Razor markup block', snippet: 'if ($1)\n{\n    $0\n}' },
  { name: 'foreach', detail: 'Iterates over a collection in Razor markup', snippet: 'foreach (var ${1:item} in ${2:items})\n{\n    $0\n}' },
];

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function maskRazorComments(src: string): string {
  if (!src.includes('@*')) return src;
  let out = '';
  let i = 0;
  while (i < src.length) {
    const start = src.indexOf('@*', i);
    if (start < 0) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, start);
    const end = src.indexOf('*@', start + 2);
    if (end < 0) {
      out += src.slice(start);
      break;
    }
    out += src.slice(start, end + 2).replace(/[^\r\n]/g, ' ');
    i = end + 2;
  }
  return out;
}

export function parseRazor(src: string): RazorDoc {
  const masked = maskRazorComments(src);
  const starts = buildLineStarts(src);
  const directives: RazorDirective[] = [];
  const codeBlocks: RazorCodeBlock[] = [];

  let lastBlockEnd = -1;
  for (const m of masked.matchAll(/@(code|functions)\s*\{/g)) {
    const matchStart = m.index ?? 0;
    if (matchStart < lastBlockEnd) continue;
    if (matchStart > 0 && masked.charCodeAt(matchStart - 1) === 64) continue; // skip escaped @@code / @@functions
    const kind = m[1] as 'code' | 'functions';
    const openBrace = matchStart + m[0].length - 1;
    let depth = 1;
    let i = openBrace + 1;
    while (i < masked.length && depth > 0) {
      const ch = masked.charCodeAt(i);
      // Skip C# line comments
      if (ch === 47 && masked.charCodeAt(i + 1) === 47) {
        while (i < masked.length && masked.charCodeAt(i) !== 10) i++;
        continue;
      }
      // Skip C# block comments
      if (ch === 47 && masked.charCodeAt(i + 1) === 42) {
        i += 2;
        while (i + 1 < masked.length && !(masked.charCodeAt(i) === 42 && masked.charCodeAt(i + 1) === 47)) i++;
        i = Math.min(masked.length, i + 2);
        continue;
      }
      // Skip C# char literals
      if (ch === 39) {
        i++;
        while (i < masked.length && masked.charCodeAt(i) !== 39) {
          i += masked.charCodeAt(i) === 92 && i + 1 < masked.length ? 2 : 1;
        }
        if (i < masked.length) i++;
        continue;
      }
      // Skip C# raw string literals (`"""..."""`, `$"""..."""`, `$$"""..."""`)
      if (ch === 34 || ch === 36) {
        let p = i;
        while (p < masked.length && masked.charCodeAt(p) === 36) p++;
        let quotes = 0;
        while (p + quotes < masked.length && masked.charCodeAt(p + quotes) === 34) quotes++;
        if (quotes >= 3) {
          p += quotes;
          while (p < masked.length) {
            if (masked.charCodeAt(p) === 34) {
              let run = 0;
              while (p + run < masked.length && masked.charCodeAt(p + run) === 34) run++;
              p += run;
              if (run >= quotes) break;
            } else {
              p++;
            }
          }
          i = p;
          continue;
        }
        // Skip non-raw `$` runs in O(1) so `$$$$$...` cannot cause O(N^2) rescanning
        if (ch === 36 && p > i + 1) {
          i = p - 1;
          continue;
        }
      }
      // Skip C# verbatim and interpolated verbatim strings (`@"..."`, `$@"..."`, `@$"..."`)
      const isVerbatim = (ch === 64 && masked.charCodeAt(i + 1) === 34)
        || (ch === 64 && masked.charCodeAt(i + 1) === 36 && masked.charCodeAt(i + 2) === 34)
        || (ch === 36 && masked.charCodeAt(i + 1) === 64 && masked.charCodeAt(i + 2) === 34);
      if (isVerbatim) {
        i += ch === 64 && masked.charCodeAt(i + 1) === 34 ? 2 : 3;
        while (i < masked.length) {
          if (masked.charCodeAt(i) === 34) {
            if (masked.charCodeAt(i + 1) === 34) { i += 2; continue; }
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      // Skip C# strings
      if (ch === 34) {
        i++;
        while (i < masked.length && masked.charCodeAt(i) !== 34) {
          i += masked.charCodeAt(i) === 92 && i + 1 < masked.length ? 2 : 1;
        }
        if (i < masked.length) i++;
        continue;
      }
      if (ch === 123) depth++;
      else if (ch === 125) depth--;
      i++;
    }
    const end = i;
    lastBlockEnd = end;
    codeBlocks.push({
      kind,
      startLine: lineAt(starts, matchStart),
      endLine: lineAt(starts, Math.max(0, end - 1)),
      bodySpan: { start: openBrace + 1, end: Math.max(openBrace + 1, end - 1) },
    });
  }

  const inCodeBlock = (offset: number): boolean =>
    codeBlocks.some((b) => offset >= b.bodySpan.start && offset <= b.bodySpan.end);

  for (const m of masked.matchAll(/^[ \t]*@(page|inject|using|model|inherits|implements|layout|namespace|addTagHelper|removeTagHelper|tagHelperPrefix|preservewhitespace|rendermode|attribute|typeparam|section)\b(.*)$/gm)) {
    const start = m.index ?? 0;
    if (inCodeBlock(start)) continue;
    const end = start + m[0].length;
    directives.push({
      name: `@${m[1]}`,
      argument: m[2].trim(),
      line: lineAt(starts, start),
      span: { start, end },
    });
  }

  return { directives, codeBlocks };
}

/** Extracts C# members declared inside a Razor `@code` / `@functions` block with source-accurate spans. */
export function extractRazorCodeMembers(src: string, block: RazorCodeBlock): RazorCodeMember[] {
  const prefix = 'class __Razor {';
  const body = src.slice(block.bodySpan.start, block.bodySpan.end);
  if (!body.trim()) return [];
  const wrapped = `${prefix}${body}\n}`;
  const { ast, comments } = parse(wrapped);
  const info = extractSymbols('razor://block', wrapped, ast, comments);
  const host = info.symbols[0];
  if (!host?.members?.length) return [];
  const shift = block.bodySpan.start - prefix.length;
  const clamp = (sp: Span): Span => ({
    start: Math.max(block.bodySpan.start, Math.min(block.bodySpan.end, sp.start + shift)),
    end: Math.max(block.bodySpan.start, Math.min(block.bodySpan.end, sp.end + shift)),
  });
  return host.members.map((m) => {
    const ps = m.kind === 'method' ? `(${(m.params ?? []).map((p) => (p.type ? `${p.type} ${p.name}` : p.name)).join(', ')})` : '';
    return {
      name: m.name,
      kind: m.kind,
      detail: m.kind === 'method' ? (m.type ? `${ps} -> ${m.type}` : ps) : (m.type ?? ''),
      span: clamp(m.span),
      nameSpan: clamp(m.nameSpan),
    };
  });
}

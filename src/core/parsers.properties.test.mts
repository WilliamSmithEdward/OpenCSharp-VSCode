import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseBuildProps, parseCsProj, parseSolution } from './csproj.js';
import { formatCSharp } from './format.js';
import { lex } from './lexer.js';
import { parseNugetXml } from './nuget.js';
import { parse } from './parser.js';
import { parseSpeedscope } from './profile.js';
import { extractRazorCodeMembers, parseRazor } from './razor.js';
import { parseDotnetListSdks, parseGlobalJson } from './sdk.js';
import { parseCobertura, parseTrx } from './testrunner.js';
import { parseMsBuildOutput, splitCommandArgs } from './tools.js';
import { parseXmlDoc } from './xmldoc.js';

const RUNS = Number(process.env.OPENCSHARP_PROPERTY_RUNS) || 200;

describe('property-based parser & formatter invariants', () => {
  it('lexer and parser never throw and keep all offsets in bounds', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (input) => {
        const l = lex(input);
        expect(l.tokens[l.tokens.length - 1].kind).toBe('eof');
        for (const tok of l.tokens) {
          expect(tok.start).toBeGreaterThanOrEqual(0);
          expect(tok.end).toBeLessThanOrEqual(input.length);
          expect(tok.end).toBeGreaterThanOrEqual(tok.start);
        }
        const p = parse(input);
        expect(p.ast.kind).toBe('CompilationUnit');
        expect(p.ast.start).toBeGreaterThanOrEqual(0);
        expect(p.ast.end).toBeLessThanOrEqual(input.length);
      }),
      { numRuns: RUNS },
    );
  }, 300_000);

  it('formatter preserves exact token stream when it returns a result', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom(
            'public', 'class', 'Foo', '{', '}', 'int', 'x', '=', '1', ';',
            '\n', '  ', '=>', '(', ')', 'async', 'Task', '// c\n', '/* b */', '"hi"',
          ),
          { minLength: 1, maxLength: 40 },
        ),
        (parts) => {
          const src = parts.join(' ');
          for (const braces of ['allman', 'kr', 'keep'] as const) {
            const out = formatCSharp(src, { tabSize: 4, insertSpaces: true, braces });
            if (out !== undefined) {
              const a = lex(src).tokens.map((t) => `${t.kind}:${t.text}`);
              const b = lex(out).tokens.map((t) => `${t.kind}:${t.text}`);
              expect(b).toEqual(a);
            }
          }
        },
      ),
      { numRuns: Math.max(100, Math.floor(RUNS / 2)) },
    );
  }, 300_000);

  it('project, solution, Razor, XML doc, NuGet, tool, test, SDK, and profile readers never throw', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (input) => {
        const props = parseBuildProps(input);
        const proj = parseCsProj(input, 'file:///App.csproj', 'App.csproj', props);
        expect(proj.name).toBe('App');
        expect(Array.isArray(parseSolution(input, false))).toBe(true);
        expect(Array.isArray(parseSolution(input, true))).toBe(true);

        const razor = parseRazor(input);
        for (const d of razor.directives) {
          expect(d.span.start).toBeGreaterThanOrEqual(0);
          expect(d.span.end).toBeLessThanOrEqual(input.length);
        }
        for (const b of razor.codeBlocks) {
          expect(b.bodySpan.start).toBeGreaterThanOrEqual(0);
          expect(b.bodySpan.end).toBeLessThanOrEqual(input.length);
          const members = extractRazorCodeMembers(input, b);
          for (const m of members) {
            expect(m.span.start).toBeGreaterThanOrEqual(0);
            expect(m.span.end).toBeLessThanOrEqual(input.length);
          }
        }

        parseXmlDoc(input);
        parseNugetXml(input, 'nuget:///Pkg.xml');
        parseMsBuildOutput(input);
        splitCommandArgs(input);
        parseTrx(input);
        parseCobertura(input);
        parseSpeedscope(input);
        parseDotnetListSdks(input);
        parseGlobalJson(input);
      }),
      { numRuns: RUNS },
    );
  }, 300_000);

  it('has zero unresolved %key% placeholders in package.json against package.nls.json', () => {
    const root = join(import.meta.dirname, '..', '..');
    const pkgText = readFileSync(join(root, 'package.json'), 'utf8');
    const nls = JSON.parse(readFileSync(join(root, 'package.nls.json'), 'utf8')) as Record<string, string>;
    const missing: string[] = [];
    for (const m of pkgText.matchAll(/"%([^%"]+)%"/g)) {
      if (!(m[1] in nls)) missing.push(m[1]);
    }
    expect(missing).toEqual([]);
  });
});

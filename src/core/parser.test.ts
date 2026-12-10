import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lex } from './lexer';
import { parse } from './parser';

describe('C# lexer and parser', () => {
  it('parses SyntaxZoo.cs with zero syntax errors', () => {
    const src = readFileSync(join(__dirname, '../../fixtures/workspace/Syntax/SyntaxZoo.cs'), 'utf8');
    const res = parse(src);
    expect(res.errors).toEqual([]);
    expect(res.ast.members.length).toBeGreaterThan(0);
  });

  it('lexes raw, verbatim, interpolated, and u8 string literals', () => {
    const src = `
      var a = @"C:\\temp\\""quoted""";
      var b = $"hello {name}";
      var c = """
        raw text
        """;
      var d = "utf8"u8;
    `;
    const { tokens } = lex(src);
    const strings = tokens.filter((t) => t.kind === 'string');
    expect(strings.length).toBe(4);
    expect(strings[0].verbatim).toBe(true);
    expect(strings[1].interpolated).toBe(true);
    expect(strings[2].raw).toBe(true);
  });

  it('parses records, primary constructors, file-scoped namespaces, and global usings', () => {
    const src = `
      global using System;
      namespace Demo.App;
      public sealed record User(int Id, string Name) : IComparable<User>
      {
          public int CompareTo(User? other) => Id.CompareTo(other?.Id ?? 0);
      }
      public class Service(User owner)
      {
          public User Owner => owner;
      }
    `;
    const res = parse(src);
    expect(res.errors).toEqual([]);
    expect(res.ast.usings[0].isGlobal).toBe(true);
    expect(res.ast.members[0].kind).toBe('Namespace');
  });

  it('parses switch expressions, pattern matching, collection expressions, and LINQ', () => {
    const src = `
      namespace Demo;
      public class Patterns
      {
          public int Eval(object? x)
          {
              int[] arr = [1, 2, 3];
              var q = from n in arr where n > 1 select n;
              if (x is string s) return s.Length;
              return x switch { int n when n > 0 => n, _ => 0 };
          }
      }
    `;
    const res = parse(src);
    expect(res.errors).toEqual([]);
  });

  it('parses corpus-hardened constructs (nested generics, relational patterns, deconstruction, out nullable, array initializers)', () => {
    const src = `
      namespace Demo;
      public class Hardened
      {
          public void Run(Func<string, ValueTask<Outcome<int>>> fn, object? x)
          {
              int[] arr = { 1, 2, 3 };
              var (a, b) = (1, "two");
              foreach (var (k, v) in new[] { (1, 2) }) { }
              if (x is not { } promoted || (a is >= 0 and < 10)) { }
              if (TryGet(out string? text)) { }
              var p = Policy<int>.Handle(static async _ => await Task.Delay(1));
          }
      }
    `;
    const res = parse(src);
    expect(res.errors).toEqual([]);
  });

  it('recovers gracefully from malformed input without hanging', () => {
    const res = parse('public class Broken { public void Foo( { return ;;;; }');
    expect(res.ast.kind).toBe('CompilationUnit');
  });
});

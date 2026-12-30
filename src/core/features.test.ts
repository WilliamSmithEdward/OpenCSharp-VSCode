import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addUsingEdit, codeActions, organizeUsings, unusedUsingTargets } from './actions';
import { checkDoc } from './checks';
import { compileErrors } from './compile';
import {
  defaultTfmForSdk, definesForTfm, inferCSharpVersion, isRunnableProject, isTestProject,
  looseFileCsprojXml, mergeBuildProps, parseBuildProps, parseCsProj, parseDotnetMajorVersion, parseSolution,
} from './csproj';
import { formatCSharp, formatCSharpRange } from './format';
import { compileGlob, matchesAny } from './glob';
import { baseTypeName, Index } from './index';
import { evalPreprocessorExpr, lex } from './lexer';
import { namespaceForPath, namespaceMoveEdits, usingUpdateEdits } from './move';
import { parseNugetXml } from './nuget';
import { parse } from './parser';
import { pasteUsingEdits } from './paste';
import { parseSpeedscope } from './profile';
import { documentLinks, foldingRanges, selectionRanges } from './ranges';
import { extractRazorCodeMembers, parseRazor } from './razor';
import { parseDotnetListSdks, parseGlobalJson, standardDotnetCandidates, updateGlobalJson } from './sdk';
import { entryPointSpan, isRealDocumentScheme, openDoc, Service } from './service';
import { buildDotnetTestFilter, discoverTests, parseCobertura, parseTrx } from './testrunner';
import { parseMsBuildOutput, splitCommandArgs } from './tools';
import { versionErrors } from './versions';
import { mayMention, wordFilter } from './words';
import { docCommentBefore, parseXmlDoc } from './xmldoc';

describe('C# compile, version, checks, actions, formatting, and tools', () => {
  it('detects compile-time errors (await outside async, duplicate params, abstract in non-abstract)', () => {
    const doc = openDoc('file:///a.cs', `
      public class Bad
      {
          public void Run(int x, int x)
          {
              await System.Threading.Tasks.Task.Delay(1);
          }
          public abstract void Missing();
      }
    `);
    const errs = compileErrors(doc.ast);
    expect(errs.some((e) => e.message.includes('duplicate'))).toBe(true);
    expect(errs.some((e) => e.message.includes('async method'))).toBe(true);
    expect(errs.some((e) => e.message.includes('abstract'))).toBe(true);
  });

  it('detects C# language version mismatches', () => {
    const doc = openDoc('file:///v.cs', `
      namespace Demo;
      public record Item(int Id);
      public class Use { int[] xs = [1, 2]; }
    `);
    const v8 = versionErrors(doc.ast, doc.tokens, 8);
    expect(v8.some((e) => e.message.includes('records'))).toBe(true);
    expect(v8.some((e) => e.message.includes('file-scoped namespaces'))).toBe(true);
    expect(v8.some((e) => e.message.includes('collection expressions'))).toBe(true);
    expect(versionErrors(doc.ast, doc.tokens, 13)).toEqual([]);
  });

  it('reports conservative semantic checks and honors ignore comments', () => {
    const index = new Index();
    const doc = openDoc('file:///c.cs', `
      public class Checks
      {
          public async void BadAsync()
          {
              int unused = 42;
              var same = unused == unused;
              return;
              var dead = 1;
          }
          // opencsharp-ignore-next-line async-void
          public async void IgnoredAsync() { }
      }
    `);
    index.set(doc.info);
    const problems = checkDoc(doc, new Service(index), { problems: true });
    const codes = problems.map((p) => p.code);
    expect(codes).toContain('async-void');
    expect(codes).toContain('self-compare');
    expect(codes).toContain('unreachable');
    expect(problems.filter((p) => p.code === 'async-void').length).toBe(1);
  });

  it('organizes usings (System first) and provides implement-interface & var refactorings', () => {
    const index = new Index();
    const doc = openDoc('file:///act.cs', `using Zebra;\nusing System.Linq;\nusing System;\n\npublic interface IRun { void Go(); }\npublic class Runner : IRun {\n}\n`);
    index.set(doc.info);
    const org = organizeUsings(doc);
    expect(org.length).toBe(1);
    expect(org[0].newText).toBe('using System;\nusing System.Linq;\nusing Zebra;');

    const clsPos = doc.src.indexOf('class Runner');
    const acts = codeActions(doc, { start: clsPos, end: clsPos }, new Service(index), ['unimplemented-interface']);
    expect(acts.some((a) => a.title === 'Implement interface members')).toBe(true);
    expect(acts.some((a) => a.title === 'Move type to Runner.cs' && a.createFile?.fileName === 'Runner.cs')).toBe(true);

    const vsDoc = openDoc('file:///User.cs', `
      public class User
      {
          private string _name = "";
          public string GetName()
          {
              return _name;
          }
      }
    `);
    index.set(vsDoc.info);
    const fieldPos = vsDoc.src.indexOf('_name');
    const fieldActs = codeActions(vsDoc, { start: fieldPos, end: fieldPos }, new Service(index));
    expect(fieldActs.some((a) => a.title.includes('Encapsulate field'))).toBe(true);

    const methPos = vsDoc.src.indexOf('GetName');
    const methActs = codeActions(vsDoc, { start: methPos, end: methPos }, new Service(index));
    expect(methActs.some((a) => a.title === 'Use expression body for method')).toBe(true);
  });

  it('formats C# code with Allman and K&R braces and verifies token identity', () => {
    const src = 'public class Foo {\npublic void Bar() {\nreturn;\n}\n}';
    const allman = formatCSharp(src, { tabSize: 4, insertSpaces: true, braces: 'allman' });
    expect(allman).toContain('public class Foo\n{\n    public void Bar()\n    {\n        return;\n    }\n}');

    const kr = formatCSharp(allman!, { tabSize: 4, insertSpaces: true, braces: 'kr' });
    expect(kr).toContain('public class Foo {\n    public void Bar() {\n        return;\n    }\n}');
  });

  it('computes paste usings, move namespace edits, and lambda return inlay hints', () => {
    const index = new Index();
    const modelDoc = openDoc('file:///Models/Item.cs', 'namespace App.Models;\npublic class Item {}');
    const fromDoc = openDoc('file:///A.cs', 'using App.Models;\nnamespace App;\npublic class A { Item x = new(); }');
    const toDoc = openDoc('file:///B.cs', 'namespace App.Other;\npublic class B {}');
    index.set(modelDoc.info);
    index.set(fromDoc.info);
    index.set(toDoc.info);
    const svc = new Service(index);

    const pasteEdits = pasteUsingEdits(fromDoc, 'Item x = new();', toDoc, svc);
    expect(pasteEdits.length).toBe(1);
    expect(pasteEdits[0].newText).toContain('using App.Models;');

    expect(namespaceForPath('App', 'Services/Billing')).toBe('App.Services.Billing');
    const moveEdits = namespaceMoveEdits(modelDoc, 'App.Models', 'App.Domain');
    expect(moveEdits[0].newText).toBe('App.Domain');
    const usingEdits = usingUpdateEdits(fromDoc, 'App.Models', 'App.Domain');
    expect(usingEdits[0].newText).toBe('App.Domain');

    const lamDoc = openDoc('file:///L.cs', 'public class L { void M() { var f = x => 42; } }');
    const hints = svc.inlayHints(lamDoc, { parameterNames: 'none', varTypes: false, returnTypes: true });
    expect(hints.some((h) => h.label.includes('int'))).toBe(true);
  });

  it('computes folding ranges and smart select paths', () => {
    const doc = openDoc('file:///fold.cs', '#region Core\npublic class A\n{\n    void M() { }\n}\n#endregion\n');
    const folds = foldingRanges(doc);
    expect(folds.some((f) => f.kind === 'region')).toBe(true);
    expect(selectionRanges(doc, doc.src.indexOf('void M')).length).toBeGreaterThan(1);
  });

  it('parses .csproj, .sln, .slnx, TRX, Cobertura, speedscope, and MSBuild diagnostics', () => {
    const proj = parseCsProj('<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup><ItemGroup><PackageReference Include="xunit" Version="2.9.3" /></ItemGroup></Project>', 'file:///App.csproj', 'App.csproj');
    expect(proj.targetFramework).toBe('net9.0');
    expect(proj.implicitUsings).toBe(true);
    expect(inferCSharpVersion(proj.langVersion, proj.targetFramework)).toBe(13);
    expect(proj.packages[0].name).toBe('xunit');

    const sln = parseSolution('Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App.csproj", "{1}"');
    expect(sln[0].name).toBe('App');
    const slnx = parseSolution('<Solution><Project Path="src/App.csproj" /></Solution>', true);
    expect(slnx[0].name).toBe('App');

    const testDoc = openDoc('file:///t.cs', 'namespace T; public class MyTests { [Fact] public void Works() {} }');
    const tests = discoverTests(testDoc.info);
    expect(tests.length).toBe(1);
    expect(buildDotnetTestFilter([tests[0].id])).toBe('FullyQualifiedName~T.MyTests.Works');

    const trx = parseTrx('<UnitTestResult testName="T.MyTests.Works" outcome="Passed" duration="00:00:00.015" />');
    expect(trx[0].outcome).toBe('Passed');
    expect(trx[0].durationMs).toBe(15);

    const cov = parseCobertura('<class filename="User.cs"><lines><line number="10" hits="2" /></lines></class>');
    expect(cov.get('User.cs')).toEqual([10]);

    const prof = parseSpeedscope(JSON.stringify({
      shared: { frames: [{ name: 'Main', file: 'Program.cs', line: 5 }] },
      profiles: [{ type: 'sampled', samples: [[0]], weights: [12.5] }],
    }));
    expect(prof?.functions[0].selfMs).toBe(12.5);

    const diags = parseMsBuildOutput('Models\\User.cs(12,5): warning CS0168: Variable declared but never used [SampleApp.csproj]');
    expect(diags[0].code).toBe('CS0168');
    expect(diags[0].line).toBe(11);
  });

  it('evaluates #if preprocessor branches, NuGet XML docs, Razor files, and extra VS refactorings', () => {
    const ppDoc = openDoc('file:///pp.cs', `
      public class Pp
      {
      #if NET8_0_OR_GREATER
          public int Modern() => 1;
      #else
          public int Legacy() => 0;
      #endif
      }
    `, false, definesForTfm('net9.0'));
    expect(ppDoc.errors).toEqual([]);
    expect(ppDoc.info.symbols[0].members?.map((m) => m.name)).toEqual(['Modern']);

    const nugetInfo = parseNugetXml(`
      <doc><members>
        <member name="T:Polly.Policy"><summary>Resilience policy.</summary></member>
        <member name="M:Polly.Policy.Handle(System.String)"><summary>Handles errors.</summary><param name="name">Policy name.</param></member>
      </members></doc>
    `, 'file:///nuget/Polly.xml');
    expect(nugetInfo.symbols[0].fqn).toBe('Polly.Policy');
    expect(nugetInfo.symbols[0].members?.[0].name).toBe('Handle');
    expect(nugetInfo.symbols[0].members?.[0].params?.[0].name).toBe('name');

    const razor = parseRazor('@page "/counter"\n@inject ILogger Logger\n<h1>Count</h1>\n@code {\n    int count = 0;\n}\n');
    expect(razor.directives.length).toBe(2);
    expect(razor.codeBlocks.length).toBe(1);

    const index = new Index();
    const refDoc = openDoc('file:///Ref.cs', `
      public enum Color { Red, Green, Blue }
      public class Ref
      {
          public string Name { get; }
          public void Work(string input, Color c)
          {
              switch (c)
              {
                  case Color.Red:
                      break;
              }
              MissingHelper(1);
          }
      }
    `);
    index.set(refDoc.info);
    const svc = new Service(index);
    const paramPos = refDoc.src.indexOf('string input') + 'string '.length;
    expect(codeActions(refDoc, { start: paramPos, end: paramPos }, svc).some((a) => a.title.includes('Add null check'))).toBe(true);
    const swPos = refDoc.src.indexOf('switch (c)');
    expect(codeActions(refDoc, { start: swPos, end: swPos }, svc).some((a) => a.title.includes('Add missing enum cases (2)'))).toBe(true);
    const clsPos = refDoc.src.indexOf('class Ref');
    expect(codeActions(refDoc, { start: clsPos, end: clsPos }, svc).some((a) => a.title === 'Generate Equals and GetHashCode')).toBe(true);
    const missPos = refDoc.src.indexOf('MissingHelper');
    expect(codeActions(refDoc, { start: missPos, end: missPos }, svc).some((a) => a.title === "Generate method 'MissingHelper'")).toBe(true);
  });

  it('scopes local variable highlights/rename to enclosing method and handles bug-hunt parser constructs', () => {
    const index = new Index();
    const doc = openDoc('file:///BugFixes.cs', `
      #define CUSTOM_FLAG
      public class BugFixes
      {
          public void A(params object?[] items)
          {
              var x = (System.DateTime?)null;
              var y = items ?? throw new System.ArgumentNullException();
              switch (items.Length)
              {
                  case int count:
                      break;
              }
          }
          public void B()
          {
              var x = 1;
              System.Console.WriteLine(x);
          }
      #if CUSTOM_FLAG
          public int Flagged() => 1;
      #endif
      }
    `, false, definesForTfm('net9.0'));
    expect(doc.errors).toEqual([]);
    expect(doc.info.symbols[0].members?.some((m) => m.name === 'Flagged')).toBe(true);
    index.set(doc.info);
    const svc = new Service(index);

    // Local `x` in B() should NOT highlight `x` in A()
    const xInB = doc.src.indexOf('var x = 1;') + 4;
    const hl = svc.highlights(doc, xInB);
    expect(hl.length).toBe(2);
    expect(hl.every((h) => h.span.start >= doc.src.indexOf('public void B()'))).toBe(true);

    // Second-pass bug regressions: checked/unchecked expr, ternary throw, nested >> generic call,
    // generic method group, cast of primitive, typed tuple deconstruction, NuGet generic types, global using cleanup
    const pass2 = openDoc('file:///Pass2.cs', `
      global using Custom.Temp;
      public class Pass2
      {
          public int Run(bool ok, object? v)
          {
              var u = unchecked((ulong)int.MinValue);
              var c = checked(1 + 2);
              var t = ok ? c : throw new System.InvalidOperationException();
              (bool a, object? b) = (true, v);
              var fn = Wrap(GetAttr<int>);
              var lam = Make<System.Func<int, object?>>(v);
              return t;
          }
      }
    `);
    expect(pass2.errors).toEqual([]);
    index.set(pass2.info);
    expect(index.globalUsings.has('Custom.Temp')).toBe(true);
    index.delete(pass2.uri);
    expect(index.globalUsings.has('Custom.Temp')).toBe(false);

    const nugetGen = parseNugetXml(
      '<doc><members><member name="M:Demo.Api.Load(System.Collections.Generic.List{System.String})"><summary>Loads.</summary></member></members></doc>',
      'file:///nuget/Demo.xml',
    );
    expect(nugetGen.symbols[0].members?.[0].params?.[0].type).toBe('List<String>');

    // Fourth-pass bug regressions: @switch verbatim id, `is Type ? a : b`, attributed lambdas,
    // ternary lambdas, multiline `?.`, tuple array `new (string A, int B)[]`, and qualified `System.Console.WriteLine`
    const pass4 = openDoc('file:///Pass4.cs', `
      public class Pass4
      {
          public void Run(object? val, bool flag, dynamic @switch)
          {
              @switch.Expression = "x";
              var a = val is string ? null : val;
              var b = flag ? null : (_) => 42;
              var c = Wrap([MyAttr] static (x) => x);
              var d = val?
                  .ToString();
              var arr = new (string Label, int Count)[] { ("a", 1) };
              System.Console.WriteLine(a);
          }
      }
    `);
    expect(pass4.errors).toEqual([]);
    const sysStub = openDoc('file:///stubs/System.cs', 'namespace System; public static class Console { public static void WriteLine(object? v = null) {} }', true);
    index.set(sysStub.info);
    index.set(pass4.info);
    const wlPos = pass4.src.indexOf('WriteLine');
    expect(svc.hover(pass4, wlPos + 1)?.markdown).toContain('Console.WriteLine');

    // Fifth-pass regressions: nested generic `>>` followed by `,`, `when` guard before `=>`,
    // `is Type select` in LINQ, #pragma warning disable/restore, conservative checks, scoped lambda params
    const pass5 = openDoc('file:///Pass5.cs', `
      using System;
      using Custom.Attrs;
      using Custom.DocOnly;
      using Custom.Unused;
      public interface IDefaultIface
      {
          void Defaulted() { }
          void Required();
      }
      /// <summary>Uses <see cref="DocRefType"/> in XML doc.</summary>
      public struct TokenList<TKind> : IEquatable<TokenList<TKind>>, IEnumerable<Token<TKind>>, IDefaultIface
      {
          private int _val;
          public int Val
          {
              get => _val;
              set => _val = value;
          }
          public void Required() { }
          [MyCustom]
          public int Run(object task, bool flag, int n, object[] items)
          {
              const int minVal = 1;
              var label = "ok";
              var msg = $"status={label}";
              const int trulyUnused = 99;
              if (n is < minVal) return 0;
              var env = Environment.NewLine;
              Check(task is ValueTask<Outcome<int>>, msg);
              var r = flag switch { true when flag => 1, _ => 0 };
              var q = (from p in items where p is string select p into s where s != null select s);
              var f1 = (int x) => x + 1;
              var f2 = (int x) => x * 2;
              switch (n)
              {
                  case 1 when flag: break;
                  case 1 when !flag: break;
              }
      #pragma warning disable CS1718
              var ok = n == n;
      #pragma warning restore CS1718
              if (flag) goto done;
              return r;
          done:
              return Local();
              int Local() => 42;
          }
      }
    `);
    expect(pass5.errors).toEqual([]);
    const attrDoc = openDoc('file:///Attrs.cs', 'namespace Custom.Attrs; public class MyCustomAttribute {}');
    const docOnlyDoc = openDoc('file:///DocOnly.cs', 'namespace Custom.DocOnly; public class DocRefType {}');
    const unusedDoc = openDoc('file:///Unused.cs', 'namespace Custom.Unused; public class NeverReferenced {}');
    index.set(attrDoc.info);
    index.set(docOnlyDoc.info);
    index.set(unusedDoc.info);
    index.set(pass5.info);

    const p5Problems = checkDoc(pass5, svc, { problems: true });
    const p5Codes = p5Problems.map((p) => `${p.code}:${p.message}`);
    expect(p5Codes.some((c) => c.startsWith('self-compare:'))).toBe(false);
    expect(p5Codes.some((c) => c.startsWith('unreachable:'))).toBe(false);
    expect(p5Codes.some((c) => c.startsWith('duplicate-case:'))).toBe(false);
    expect(p5Codes.some((c) => c.startsWith('unimplemented-interface:'))).toBe(false);
    expect(p5Codes.some((c) => c.includes("'minVal'"))).toBe(false);
    expect(p5Codes.some((c) => c.includes("'label'"))).toBe(false);
    expect(p5Codes.some((c) => c.includes("'trulyUnused'"))).toBe(true);
    expect(p5Codes.some((c) => c.includes("'System'"))).toBe(false);
    expect(p5Codes.some((c) => c.includes("'Custom.Attrs'"))).toBe(false);
    expect(p5Codes.some((c) => c.includes("'Custom.DocOnly'"))).toBe(false);
    expect(p5Codes.some((c) => c.includes("'Custom.Unused'"))).toBe(true);

    // Lambda param `x` in f1 should only highlight within f1, not f2
    const f1X = pass5.src.indexOf('(int x) => x + 1') + '(int '.length;
    const f1Hl = svc.highlights(pass5, f1X);
    expect(f1Hl.length).toBe(2);
    expect(f1Hl.every((h) => h.span.end <= pass5.src.indexOf('var f2'))).toBe(true);

    // Sixth-pass regressions: alias-qualified explicit interface `pb::IFoo.Bar`, interpolated char/verbatim holes,
    // partial abstract/property compile rules, formatter multiline verbatim/URL/#if/range, safe organizeUsings,
    // HashCode >8 fields, reserved call filter, nested test classes, nested csproj <Version>, OS TFM defines
    const pass6 = openDoc('file:///Pass6.cs', `
      using System;
      #if NET9_0
      using System.Text;
      #endif
      using System.IO;
      public partial class ProtoMsg
      {
          public abstract void PartialAbstract();
          public partial string Title { get; }
          public partial string Title { get => "ok"; }
          void pb::IBufferMessage.InternalWriteTo(ref int x) { }
          void pb::IBufferMessage.InternalMergeFrom(ref int x) { }
          public string Interpolate(string s, char c)
          {
              var a = $"{s.IndexOf('}')}";
              var b = $"{c == '"'}";
              var p = $"{Path.Combine(@"C:\\dir\\", s)}";
              return nameof(ProtoMsg) + a + b + p;
          }
      }
    `);
    expect(pass6.errors).toEqual([]);
    expect(compileErrors(pass6.ast)).toEqual([]);
    // organizeUsings must NOT smash across #if/#endif
    expect(organizeUsings(pass6)).toEqual([]);
    // codeActions must NOT offer Generate method on `nameof(...)` and must NOT offer ignore for `syntax`/`compile`
    index.set(pass6.info);
    const nameofPos = pass6.src.indexOf('nameof(ProtoMsg)') + 1;
    const p6Acts = codeActions(pass6, { start: nameofPos, end: nameofPos }, svc, ['syntax', 'compile', 'unreachable']);
    expect(p6Acts.some((a) => a.title.includes("Generate method 'nameof'"))).toBe(false);
    expect(p6Acts.some((a) => a.title.includes("'syntax'"))).toBe(false);
    expect(p6Acts.some((a) => a.title.includes("'compile'"))).toBe(false);
    expect(p6Acts.some((a) => a.title.includes("'unreachable'"))).toBe(true);

    // Equals/GetHashCode with 9+ fields uses `new HashCode()` instead of invalid 9-arg HashCode.Combine
    const bigEntity = openDoc('file:///BigEntity.cs', `
      public class BigEntity {
        public int P1 { get; set; } public int P2 { get; set; } public int P3 { get; set; }
        public int P4 { get; set; } public int P5 { get; set; } public int P6 { get; set; }
        public int P7 { get; set; } public int P8 { get; set; } public int P9 { get; set; }
      }
    `);
    index.set(bigEntity.info);
    const eqAct = codeActions(bigEntity, { start: bigEntity.src.indexOf('BigEntity'), end: bigEntity.src.indexOf('BigEntity') }, svc)
      .find((a) => a.title === 'Generate Equals and GetHashCode');
    expect(eqAct?.edits[0].newText).toContain('new HashCode()');

    // Formatter preserves multiline verbatim strings, C# 11 multiline interpolation holes, URL strings before `{`, and `#if`/`#else` brace stacks
    const fmtInput = 'public class F {\npublic void M() {\nvar url = "https://example.com";\nvar ml = $"x={string.Join(\n    ",",\n    new[] { "a" })}";\nvar json = @"\n  {\n    ""a"": 1\n  }\n";\n#if A\nif (true) {\n#else\nif (false) {\n#endif\nreturn;\n}\n}\n}';
    const formatted = formatCSharp(fmtInput, { tabSize: 4, insertSpaces: true, braces: 'allman' });
    expect(formatted).toBeDefined();
    expect(formatted).toContain('\n  {\n    ""a"": 1\n  }\n');
    expect(formatted).toContain('            return;\n        }\n    }\n}');
    // Idempotent second pass
    expect(formatCSharp(formatted!, { tabSize: 4, insertSpaces: true, braces: 'allman' })).toBeUndefined();
    // Range formatting only touches requested lines
    const rangeRes = formatCSharpRange('public class R\n{\npublic int X;\npublic int Y;\n}', 2, 2, { tabSize: 4, insertSpaces: true, braces: 'allman' });
    expect(rangeRes?.startLine).toBe(2);
    expect(rangeRes?.endLine).toBe(2);
    expect(rangeRes?.newText).toBe('    public int X;');

    // Nested test classes, nested csproj <Version>, OS TFM defines, XML-escaped TRX names
    const nestedTestDoc = openDoc('file:///NestedTests.cs', 'using Xunit;\npublic class Outer { public class Inner { [Fact] public void Works() {} } }');
    expect(discoverTests(nestedTestDoc.info).some((t) => t.fqn === 'Outer.Inner.Works')).toBe(true);
    const csprojNested = parseCsProj('<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Serilog"><Version>4.0.0</Version></PackageReference></ItemGroup></Project>', 'file:///a.csproj', 'a.csproj');
    expect(csprojNested.packages[0]?.version).toBe('4.0.0');
    expect(definesForTfm('net9.0-windows').has('WINDOWS')).toBe(true);
    const trxEsc = parseTrx('<TestRun><Results><UnitTestResult testName="Suite.Test&lt;int&gt;" outcome="Failed" duration="00:00:00.010"><Output><ErrorInfo><Message>Expected &quot;a&quot;</Message></ErrorInfo></Output></UnitTestResult></Results></TestRun>');
    expect(trxEsc[0]?.testName).toBe('Suite.Test<int>');
    expect(trxEsc[0]?.message).toBe('Expected "a"');

    // Seventh-pass regressions: NBSP whitespace, trailing space on multiline @"...", primitive `this string` extensions,
    // `T[]` Array receiver resolution, partial/nested member hover, scoped rename, safe paste usings, Razor string braces,
    // sanitized namespaceForPath, microsecond Speedscope unit, NuGet ``0 generic params
    const nbspFmt = formatCSharp('\u00A0\u00A0public class N {\nvar q = @"select * \nfrom t";\n}', { tabSize: 4, insertSpaces: true, braces: 'allman' });
    expect(nbspFmt).toBeDefined();
    expect(nbspFmt).toContain('@"select * \nfrom t"');

    const p7Idx = new Index();
    const p7StubSys = openDoc('file:///stubs/System.cs', 'namespace System; public class Object {} public sealed class String { public int Length { get; } } public abstract class Array : System.Collections.Generic.IEnumerable<object> { public int Length { get; } }', true);
    const p7StubCol = openDoc('file:///stubs/Col.cs', 'namespace System.Collections.Generic; public interface IEnumerable<out T> {}', true);
    const p7Ext = openDoc('file:///Ext.cs', 'public static class StrExt { public static string Slugify(this string s) => s; }');
    const p7Part1 = openDoc('file:///Part1.cs', 'namespace App; public partial class Box { public class Nested { public int InnerVal { get; } } }');
    const p7Part2 = openDoc('file:///Part2.cs', 'namespace App; public partial class Box { public void SecondPartMethod() { var s = "hi".Slugify(); Box[] arr = default!; var len = arr.Length; } }');
    const p7Other = openDoc('file:///Other.cs', 'namespace Other; public class Unrelated { public void SecondPartMethod() {} }');
    for (const d of [p7StubSys, p7StubCol, p7Ext, p7Part1, p7Part2, p7Other]) p7Idx.set(d.info);
    const p7Svc = new Service(p7Idx);

    // Primitive `this string` extension resolves on `"hi".Slugify()`
    expect(p7Svc.hover(p7Part2, p7Part2.src.indexOf('Slugify') + 1)?.markdown).toContain('StrExt.Slugify');
    // `Box[]` array resolves `Length` on `System.Array`, NOT members of `Box`
    expect(p7Svc.hover(p7Part2, p7Part2.src.indexOf('arr.Length') + 4)?.markdown).toContain('Array.Length');
    // Partial part #2 method + nested class member resolve & hover cleanly
    expect(p7Svc.hover(p7Part2, p7Part2.src.indexOf('SecondPartMethod') + 1)?.markdown).toContain('Box.SecondPartMethod');
    expect(p7Svc.hover(p7Part1, p7Part1.src.indexOf('InnerVal') + 1)?.markdown).toContain('Nested.InnerVal');
    // Cross-file rename on `Box.SecondPartMethod` does NOT touch `Unrelated.SecondPartMethod`
    const renMap = p7Svc.rename(p7Part2, p7Part2.src.indexOf('SecondPartMethod') + 1, 'Renamed', () => [p7Part2, p7Other]);
    expect(renMap.has(p7Part2.uri)).toBe(true);
    expect(renMap.has(p7Other.uri)).toBe(false);

    // Paste usings ignores member access (`x.Unrelated`) and namespaces not in scope in source file
    expect(pasteUsingEdits(p7Part1, 'x.Unrelated; Unrelated u;', p7Part2, p7Svc)).toEqual([]);

    // Razor `@code` block ignores `}` inside C# string literals & comments
    const razorRes = parseRazor('@page "/"\n@code {\n    string s = "}"; // }\n    int x = 1;\n}\n');
    expect(razorRes.codeBlocks[0]?.endLine).toBe(4);

    // namespaceForPath sanitizes hyphens/digits; Speedscope converts microseconds; NuGet strips ``0 cleanly
    expect(namespaceForPath('App', '../My-Api/01 Models')).toBe('App.My_Api._01_Models');
    const usProf = parseSpeedscope(JSON.stringify({ shared: { frames: [{ name: 'Hot' }] }, profiles: [{ type: 'sampled', unit: 'microseconds', samples: [[0]], weights: [2500] }] }));
    expect(usProf?.totalMs).toBeCloseTo(2.5, 4);
    const nugetT = parseNugetXml('<doc><members><member name="M:Demo.Api.Map``1(``0)"><summary>Maps.</summary></member></members></doc>', 'file:///nuget/Map.xml');
    expect(nugetT.symbols[0].members?.[0].params?.[0].type).toBe('T');
  });

  it('supports developer QoL features: postfix completions, quick fixes, refactorings, rich hovers, and snippets', () => {
    const idx = new Index();
    const unusedNsDoc = openDoc('file:///DeadNs.cs', 'namespace Dead.Ns; public class NeverUsed {}');
    const qolDoc = openDoc('file:///OrderService.cs', `
      using Dead.Ns;
      using System;

      public enum Status { Active = 1, Closed = 2 }

      [Obsolete("Use OrderServiceV2")]
      public class WrongName : IDisposable
      {
          public const int MaxRetries = 3;
          public int Double(int x) => x * 2;
          public string FetchAsync()
          {
              var res = await Work();
              if (res == null)
              {
                  return "empty";
              }
              else
              {
                  return res;
              }
          }
          public async void BadHandler()
          {
              var items = "hi";
              items.var
              return;
              var dead = 1;
          }
          public void Dispose() { }
      }
    `);
    idx.set(unusedNsDoc.info);
    idx.set(qolDoc.info);
    const svc = new Service(idx);

    // 1. Postfix completion `.var` emits non-overlapping delete edit + wrapped snippet
    const dotVarEnd = qolDoc.src.indexOf('items.var') + 'items.var'.length;
    const postItems = svc.complete(qolDoc, dotVarEnd);
    const varTpl = postItems.find((c) => c.label === 'var' && c.detail?.includes('postfix'));
    expect(varTpl?.insertText).toContain('= items;');
    expect(varTpl?.additionalEdits?.[0].span.end).toBe(qolDoc.src.indexOf('items.var') + 'items.'.length);

    // 2. Remove and Sort Usings actually removes unused workspace using + single-line quickfix
    const unused = unusedUsingTargets(qolDoc, svc);
    expect(unused.has('Dead.Ns')).toBe(true);
    const orgEdits = organizeUsings(qolDoc, unused);
    expect(orgEdits[0]?.newText).toBe('using System;');
    const deadUsingPos = qolDoc.src.indexOf('using Dead.Ns;') + 2;
    expect(codeActions(qolDoc, { start: deadUsingPos, end: deadUsingPos }, svc, ['unused-using']).some((a) => a.title.includes("Remove unnecessary using 'Dead.Ns'"))).toBe(true);

    // 3. Make method async quickfix, async void -> Task quickfix, block body, invert if, remove unreachable, rename to file
    const fetchPos = qolDoc.src.indexOf('await Work()');
    const fetchActs = codeActions(qolDoc, { start: fetchPos, end: fetchPos }, svc, ['compile']);
    const asyncFix = fetchActs.find((a) => a.title === "Make method 'FetchAsync' async");
    expect(asyncFix?.edits[0].newText).toBe('async Task<string>');

    const badPos = qolDoc.src.indexOf('BadHandler');
    const badActs = codeActions(qolDoc, { start: badPos, end: badPos }, svc, ['async-void']);
    expect(badActs.find((a) => a.title === "Change return type to 'Task'")?.edits[0].newText).toBe('Task');

    const exprMethPos = qolDoc.src.indexOf('Double');
    const blockAct = codeActions(qolDoc, { start: exprMethPos, end: exprMethPos }, svc).find((a) => a.title === 'Use block body for method');
    expect(blockAct?.edits[0].newText).toContain('return x * 2;');

    const ifPos = qolDoc.src.indexOf('if (res == null)');
    const invAct = codeActions(qolDoc, { start: ifPos, end: ifPos }, svc).find((a) => a.title === "Invert 'if' statement");
    expect(invAct?.edits[0].newText).toContain('if (res != null)');

    const deadPos = qolDoc.src.indexOf('var dead = 1;');
    expect(codeActions(qolDoc, { start: deadPos, end: deadPos }, svc, ['unreachable']).some((a) => a.title === 'Remove unreachable code')).toBe(true);

    const wrongPos = qolDoc.src.indexOf('WrongName');
    expect(codeActions(qolDoc, { start: wrongPos, end: wrongPos }, svc).find((a) => a.title === "Rename type to 'OrderService'")?.edits[0].newText).toBe('OrderService');

    // 4. Rich Quick Info hovers: const value, enum value, bases, and Obsolete callout
    expect(svc.hover(qolDoc, qolDoc.src.indexOf('MaxRetries') + 1)?.markdown).toContain('= 3');
    expect(svc.hover(qolDoc, qolDoc.src.indexOf('Active') + 1)?.markdown).toContain('= 1');
    const clsHover = svc.hover(qolDoc, wrongPos + 1)?.markdown ?? '';
    expect(clsHover).toContain(': IDisposable');
    expect(clsHover).toContain('*Obsolete*');

    // 5. Snippets JSON is valid and ships core Visual Studio C# snippets
    const snips = JSON.parse(readFileSync(join(__dirname, '../../snippets/csharp.json'), 'utf8')) as Record<string, { prefix: string }>;
    const prefixes = new Set(Object.values(snips).map((s) => s.prefix));
    for (const p of ['prop', 'propfull', 'ctor', 'cw', 'fact', 'theory', 'asyncm', 'switche']) {
      expect(prefixes.has(p)).toBe(true);
    }

    // 6. Pass 8 edge regressions: range `0..end` completes locals (not member access), `?.var` skips postfix,
    // `else if` does not offer Invert if, same-line `return; var dead = 1;` preserves `return;`, `source.organizeImports` removes unused usings
    const p8Doc = openDoc('file:///Pass8.cs', `
      using Dead.Ns;
      using System;
      public class P8
      {
          public void Run(int[] arr, int end, string? s, bool a, bool b)
          {
              var slice = arr[0..en];
              s?.var
              if (a) { } else if (b) { }
              if (end < 5) { return; } else { return; }
              return; var dead = 1;
          }
      }
    `);
    idx.set(p8Doc.info);
    // `0..en` completes local `end`
    const rangeEndPos = p8Doc.src.indexOf('0..en') + '0..en'.length;
    expect(svc.complete(p8Doc, rangeEndPos).some((c) => c.label === 'end')).toBe(true);
    // `s?.var` must NOT emit postfix template (would drop `?.`)
    const nullCondPos = p8Doc.src.indexOf('s?.var') + 's?.var'.length;
    expect(svc.complete(p8Doc, nullCondPos).some((c) => c.detail?.includes('postfix'))).toBe(false);
    // `else if` must NOT offer Invert if
    const elseIfPos = p8Doc.src.indexOf('if (a)');
    expect(codeActions(p8Doc, { start: elseIfPos, end: elseIfPos }, svc).some((x) => x.title === "Invert 'if' statement")).toBe(false);
    // `if (end < 5) { ... } else { ... }` flips `<` to `>=`
    const ltPos = p8Doc.src.indexOf('if (end < 5)');
    expect(codeActions(p8Doc, { start: ltPos, end: ltPos }, svc).find((x) => x.title === "Invert 'if' statement")?.edits[0].newText).toContain('if (end >= 5)');
    // Same-line `return; var dead = 1;` only deletes `var dead = 1;`, never `return;`
    const sameLineDead = p8Doc.src.indexOf('var dead = 1;');
    const delAct = codeActions(p8Doc, { start: sameLineDead, end: sameLineDead }, svc, ['unreachable']).find((x) => x.title === 'Remove unreachable code');
    expect(delAct).toBeDefined();
    expect(p8Doc.src.slice(delAct!.edits[0].span.start, delAct!.edits[0].span.end)).toBe('var dead = 1;');
    // `source.organizeImports` removes unused usings even when cursor is elsewhere
    const orgOnSave = codeActions(p8Doc, { start: ltPos, end: ltPos }, svc, ['source.organizeImports']).find((x) => x.kind === 'source.organizeImports');
    expect(orgOnSave?.edits[0].newText).toBe('using System;');

    // 7. Pass 9 C# 12-14 regressions: `using unsafe` alias, `ref readonly` param, C# 14 `extension(string)` methods & properties,
    // Unicode Bloom filter `wordFilter`/`mayMention`, and unreachable `do {} while` removal
    const p9Idx = new Index();
    const p9Sys = openDoc('file:///stubs/System.cs', 'namespace System; public class Object {} public sealed class String { public int Length { get; } }', true);
    const p9Doc = openDoc('file:///Cs14.cs', `
      using unsafe IntPtrAlias = int*;
      public static class StrExt14
      {
          extension(string source)
          {
              public bool IsBlank => source.Length == 0;
              public string Repeat(int count) => source;
          }
      }
      public class Consumer
      {
          public void Run(ref readonly int x)
          {
              var blank = "hi".IsBlank;
              var rep = "hi".Repeat(x);
              return;
              do { } while (false);
          }
      }
    `);
    expect(p9Doc.errors).toEqual([]);
    expect(compileErrors(p9Doc.ast)).toEqual([]);
    p9Idx.set(p9Sys.info);
    p9Idx.set(p9Doc.info);
    const p9Svc = new Service(p9Idx);
    // C# 14 extension property & extension method resolve and hover on string receivers!
    expect(p9Svc.hover(p9Doc, p9Doc.src.indexOf('IsBlank;') + 1)?.markdown).toContain('StrExt14.IsBlank');
    expect(p9Svc.hover(p9Doc, p9Doc.src.indexOf('Repeat(x)') + 1)?.markdown).toContain('StrExt14.Repeat');
    // Unreachable `do {} while` offers Remove unreachable code
    const doPos = p9Doc.src.indexOf('do { }');
    expect(codeActions(p9Doc, { start: doPos, end: doPos }, p9Svc, ['unreachable']).some((a) => a.title === 'Remove unreachable code')).toBe(true);
    // Unicode identifier Bloom filter
    const wf = wordFilter('public class Résumé { int 变量 = 1; }');
    expect(mayMention(wf, 'Résumé')).toBe(true);
    expect(mayMention(wf, '变量')).toBe(true);
  });

  it('handles Pass 10 regressions: real-world patterns, type inference, auto-using, constructor rename, and stub FQN integrity', () => {
    // 1. Every bundled BCL stub parses cleanly with 0 compile errors and valid non-doubled namespaces/FQNs
    const stubDir = join(__dirname, '../../stubs');
    const stubIdx = new Index();
    for (const f of readdirSync(stubDir)) {
      if (!f.endsWith('.cs')) continue;
      const d = openDoc(`file:///stubs/${f}`, readFileSync(join(stubDir, f), 'utf8'), true);
      expect(d.errors, `stub ${f} syntax errors`).toEqual([]);
      expect(compileErrors(d.ast), `stub ${f} compile errors`).toEqual([]);
      for (const s of d.info.symbols) {
        expect(s.fqn.split('.').filter((p) => p === 'System' || p === 'Microsoft').length, `corrupt FQN ${s.fqn}`).toBeLessThanOrEqual(1);
      }
      stubIdx.set(d.info);
    }
    expect(stubIdx.byFqnAll('System.Diagnostics.Stopwatch').length).toBeGreaterThan(0);
    expect(stubIdx.byFqnAll('System.Text.RegularExpressions.Regex').length).toBeGreaterThan(0);
    expect(stubIdx.byFqnAll('System.Collections.Concurrent.ConcurrentDictionary').length).toBeGreaterThan(0);
    expect(stubIdx.byFqnAll('System.Text.Json.Serialization.JsonPropertyNameAttribute').length).toBeGreaterThan(0);

    // 2. Real-world C# parser constructs from Bogus / Refit / Spectre.Console + version/csproj/compile edge cases
    const topTypedUsing = openDoc('file:///Program.cs', `
      using System.IO;
      using MemoryStream ms = new();
      ms.Flush();
    `);
    expect(topTypedUsing.errors).toEqual([]);
    expect(topTypedUsing.ast.usings.length).toBe(1);
    expect(topTypedUsing.ast.topLevelStmts.length).toBe(2);

    const patternsDoc = openDoc('file:///Patterns.cs', `
      using System;
      using System.Collections.Generic;
      using System.IO;
      using System.Text.Json;
      using Microsoft.Extensions.DependencyInjection;

      public record User(string Name, int Age);
      public interface IBaseRepo { void Ping(); }
      public interface IUserRepo : IBaseRepo { User Find(int id); void Defaulted() { } }
      public class BaseRepo { public void Ping() { } }
      public class RepoImpl : BaseRepo, IUserRepo { }

      public static class MultiExt14
      {
          extension(string s) { public bool IsBlank => s.Length == 0; }
          extension(int[] a) { public bool IsBlank => a.Length == 0; }
      }

      public class Patterns
      {
          public Patterns(string label) { }
          public void Run(int year, byte b, object pending, Dictionary<string, User> map, IServiceProvider sp, string json)
          {
              var anon = new { Id = 1 };
              int[] arrInit = { 1, 2, 3 };
              var users = new User[4];
              var sz = sizeof(int);
              var u = new User("Ada", 30);
              var same = u == u with { Name = "Grace" };
              var castUnchecked = (int)unchecked((sbyte)year);
              var tupleCast = ((int, string?))pending;
              unsafe { var bits = *(uint*)&year; }
              if (b is (byte)'[' or (byte)'{') { }
              switch (year)
              {
                  case >= 1858 and <= 1899: break;
                  case 2000 or 2001: break;
              }
              switch (u)
              {
                  case User { Age: > 18 } adult: break;
                  case { Name: { } n }: break;
              }
              var label = year switch { 1 => "one", _ => throw new InvalidOperationException() };
              var parsed = JsonSerializer.Deserialize<User>(json);
              var fromIdx = map["k"];
              var fromDi = sp.GetRequiredService<Patterns>();
              using (var stream = File.OpenRead("a.txt"))
              {
                  var slen = stream.Length;
              }
              if (map.TryGetValue("k", out var found))
              {
                  var fn = found.Name;
              }
              throw new InvalidOperationException();

              [Obsolete]
              static int LocalHelper() => 1;
          }
      }
    `);
    expect(patternsDoc.errors).toEqual([]);
    expect(compileErrors(patternsDoc.ast)).toEqual([]);
    // C# 8 must NOT falsely flag C# 3 `new { Id = 1 }` or C# 1 `{ 1, 2, 3 }`
    const v8Errs = versionErrors(patternsDoc.ast, patternsDoc.tokens, 8);
    expect(v8Errs.some((e) => e.message.includes('target-typed'))).toBe(false);
    expect(v8Errs.some((e) => e.message.includes('collection expressions'))).toBe(false);

    stubIdx.set(patternsDoc.info);
    const svc = new Service(stubIdx);
    const probs = checkDoc(patternsDoc, svc, { problems: true });
    // `u == u with { ... }` must NOT fire `self-compare`; attributed local func after `throw` must NOT fire `unreachable`
    expect(probs.some((p) => p.code === 'self-compare')).toBe(false);
    expect(probs.some((p) => p.code === 'unreachable')).toBe(false);

    // 3. Upgraded type inference: `new User[4]`, `sizeof`, `switch` expr, generic method `Deserialize<User>`,
    // `map["k"]` (User not KeyValuePair!), `GetRequiredService<Patterns>`, `using (var stream = ...)`, `out var found`
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('var users =') + 4)?.markdown).toContain('User[] users');
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('var sz =') + 4)?.markdown).toContain('int sz');
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('var label =') + 4)?.markdown).toContain('string label');
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('var parsed =') + 4)?.markdown).toContain('User? parsed');
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('var fromIdx =') + 4)?.markdown).toContain('User fromIdx');
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('var fromDi =') + 4)?.markdown).toContain('Patterns fromDi');
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('stream.Length') + 7)?.markdown).toContain('Stream.Length');
    expect(svc.hover(patternsDoc, patternsDoc.src.indexOf('found.Name') + 6)?.markdown).toContain('User.Name');

    // 4. Rename class also renames constructors, rename stub symbol is blocked, rename type to file renames ctors
    const patClsOff = patternsDoc.src.indexOf('class Patterns') + 6;
    const patRen = svc.rename(patternsDoc, patClsOff, 'RenamedPatterns', () => [patternsDoc]);
    const patEdits = patRen.get(patternsDoc.uri) ?? [];
    const ctorOff = patternsDoc.src.indexOf('public Patterns(') + 'public '.length;
    expect(patEdits.some((e) => e.span.start === ctorOff)).toBe(true);
    // Stub symbol `File` must NOT be renameable
    const fileStubOff = patternsDoc.src.indexOf('File.OpenRead');
    expect(svc.rename(patternsDoc, fileStubOff, 'MyFile', () => [patternsDoc]).size).toBe(0);

    // 5. Auto-using quickfix works even though Index.resolveType has short-name fallback, and Implement Interface skips inherited/defaulted members
    const missingUsingDoc = openDoc('file:///MissingUsing.cs', 'namespace MyApp;\npublic class Caller { public Stopwatch? Sw { get; set; } }');
    stubIdx.set(missingUsingDoc.info);
    const swOff = missingUsingDoc.src.indexOf('Stopwatch');
    expect(codeActions(missingUsingDoc, { start: swOff, end: swOff }, svc).some((a) => a.title === 'using System.Diagnostics;')).toBe(true);

    const implOff = patternsDoc.src.indexOf('class RepoImpl');
    const implAct = codeActions(patternsDoc, { start: implOff, end: implOff }, svc).find((a) => a.title === 'Implement interface members');
    expect(implAct?.edits[0].newText).toContain('Find(');
    expect(implAct?.edits[0].newText).not.toContain('Ping(');
    expect(implAct?.edits[0].newText).not.toContain('Defaulted(');

    // 6. XML comments inside `.csproj` / `.slnx` are ignored while preserving line numbers
    const commentedProj = parseCsProj(
      '<Project Sdk="Microsoft.NET.Sdk">\n<!-- <TargetFramework>net6.0</TargetFramework> -->\n<PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>\n<!-- <PackageReference Include="DeadPkg" Version="1.0.0" /> -->\n<ItemGroup><PackageReference Include="LivePkg" Version="2.0.0" /></ItemGroup>\n</Project>',
      'file:///c.csproj',
      'c.csproj',
    );
    expect(commentedProj.targetFramework).toBe('net9.0');
    expect(commentedProj.packages.map((p) => p.name)).toEqual(['LivePkg']);
    expect(commentedProj.packages[0].line).toBe(4);
  });

  it('handles Pass 11 regressions: nested interpolated strings, C# 11 generic attributes, generic local func constraints, open ranges, XML doc typeparam, and conservative checks', () => {
    const idx = new Index();
    const otherV3 = openDoc('file:///OtherV3.cs', `
      namespace Other.V3;
      public interface IFramework { string DisplayName { get; } }
    `);
    const p11Doc = openDoc('file:///Pass11.cs', `
      #define USE_FAST /* block comment on define */
      [assembly: Demo.MyAttr<int>]
      namespace Demo;

      public interface IFormatter { void Initialize(); }
      public interface IFormatter<T> { T Read(); }
      public class IntFormatter : IFormatter<int> { public int Read() => 0; }
      public class V2Proxy : IFramework { }

      /// <summary>Don&apos;t miss <see href="https://example.com">the guide</see> or <see cref='IntFormatter'>formatter</see>.</summary>
      /// <typeparam name="TItem">The item element type.</typeparam>
      public class Box<TItem>
      {
          [Obsolete("Use 2-arg overload")]
          public static string Make(int a) => Make(a, null);
          public static string Make(int a, string? b) => "";

          [Demo.MyAttr<int[]>(1)]
          public string Run(string[] items)
          {
      #if USE_FAST /* block comment in #if */
              var nested = $"Outer: {$"Inner: {string.Join(", ", items)}"}";
              var ranges = new[] { .., 1..5, ..^1, 2.. };
              return Make(1, nested);
      #endif
              static int LocalGeneric<T>(T x) where T : struct => 1;
          }
      }
    `);
    expect(p11Doc.errors).toEqual([]);
    expect(compileErrors(p11Doc.ast)).toEqual([]);
    idx.set(otherV3.info);
    idx.set(p11Doc.info);
    const svc = new Service(idx);

    const probs = checkDoc(p11Doc, svc, { problems: true });
    // Generic arity mismatch (`IFormatter` vs `IFormatter<int>`) and unimported `Other.V3.IFramework` must NOT flag
    expect(probs.some((p) => p.code === 'unimplemented-interface')).toBe(false);
    // Generic local func with `where` after `return` must NOT flag `unreachable`
    expect(probs.some((p) => p.code === 'unreachable')).toBe(false);
    // Calling non-obsolete `Make(1, nested)` or calling inside `[Obsolete] Make(int a)` must NOT flag `obsolete`
    expect(probs.some((p) => p.code === 'obsolete')).toBe(false);

    // Rich XML doc hover: `&apos;`, `<see href>`, `<see cref='...'>text</see>`, and `<typeparam>`
    const boxHover = svc.hover(p11Doc, p11Doc.src.indexOf('class Box') + 6)?.markdown ?? '';
    expect(boxHover).toContain("Don't miss");
    expect(boxHover).toContain('[the guide](https://example.com)');
    expect(boxHover).toContain('**Type Parameters:**');
    expect(boxHover).toContain('`TItem`: The item element type.');
  });

  it('handles Pass 12 regressions: function pointers, -> deref, nested generic explicit interface, tuple switch, out tuple, MSBuild spans, NuGet #cctor, sanitized rootNs, and nested interfaces', () => {
    const p12Doc = openDoc('file:///Pass12.cs', `
      namespace App;
      public interface IProj<TSrc, TDest, TSelf> { TSelf AddTransform<TVal>(TVal x); }
      public class BaseSeg { public object? Next { get; } }
      public struct Rgba { public byte R; }
      public class SubSeg : BaseSeg, IProj<int, string, SubSeg>
      {
          public new SubSeg? Next => (SubSeg?)base.Next;
          SubSeg IProj<int, string, SubSeg>.AddTransform<TVal>(TVal x) => this;
          public unsafe void Run(
              delegate* managed<ref int, out bool, void> fn,
              delegate* unmanaged[Cdecl]<int, void> nativeFn,
              Rgba* ptr,
              int a, int b,
              System.Collections.Generic.Dictionary<string, (long Off, bool Last)> map,
              object op)
          {
              ptr->R = 255;
              for (a = 0, b = 1; a < 10; a++, b += 2) { }
              if (a is 4 * 0xff or 0) { }
              var r = op switch { BaseSeg await => await.Next, _ => null };
              if (map.TryGetValue("k", out (long Off, bool Last) entry)) { }
              switch (a, b)
              {
                  case (1 or 2) when b > 0: break;
              }
              System.Collections.Generic.Dictionary<string, System.Collections.Generic.List<int>>? nestedNull = null;
          }
      }
      public class OuterA { public interface IItem { int A { get; } } public class Item : IItem { public int A { get; } } }
      public class OuterB { public interface IItem { int B { get; } } public class Item : IItem { public int B { get; } } }
    `);
    expect(p12Doc.errors).toEqual([]);
    expect(compileErrors(p12Doc.ast)).toEqual([]);
    const idx = new Index();
    idx.set(p12Doc.info);
    const svc = new Service(idx);
    // OuterA.Item and OuterB.Item each resolve their own nested IItem without cross-pollution
    expect(checkDoc(p12Doc, svc, { problems: true }).some((p) => p.code === 'unimplemented-interface')).toBe(false);

    // MSBuild 4-part span, line-only, `message` severity, and alphanumeric analyzer codes
    const msb = parseMsBuildOutput(
      'App.cs(10,5,10,12): warning CA1822: Mark member as static [App.csproj]\n'
      + 'App.cs(20): message IDE0005: Unnecessary using\n'
      + 'App.cs(30,2): error SYSLIB1045: Regex generator error',
    );
    expect(msb.length).toBe(3);
    expect(msb[0]).toMatchObject({ line: 9, column: 4, severity: 'warning', code: 'CA1822' });
    expect(msb[1]).toMatchObject({ line: 19, column: 0, severity: 'info', code: 'IDE0005' });
    expect(msb[2]).toMatchObject({ line: 29, column: 1, severity: 'error', code: 'SYSLIB1045' });

    // NuGet XML skips #cctor and explicit-interface # members, and captures <typeparam> names
    const nuget = parseNugetXml(
      '<doc><members>'
      + '<member name="T:Lib.Cache`1"><summary>Cache.</summary><typeparam name="TVal">Value.</typeparam></member>'
      + '<member name="M:Lib.Cache`1.#cctor"><summary>Static ctor.</summary></member>'
      + '<member name="M:Lib.Cache`1.System#IDisposable#Dispose"><summary>Explicit.</summary></member>'
      + '<member name="M:Lib.Cache`1.Clear"><summary>Clears.</summary></member>'
      + '</members></doc>',
      'file:///nuget/Lib.xml',
    );
    expect(nuget.symbols[0].typeParams).toEqual(['TVal']);
    expect(nuget.symbols[0].members?.map((m) => m.name)).toEqual(['Clear']);

    // namespaceForPath sanitizes hyphenated rootNamespace too; pasteUsingEdits respects parent namespaces
    expect(namespaceForPath('my-csharp-app', 'Models')).toBe('my_csharp_app.Models');
    const parentNsModel = openDoc('file:///App/Thing.cs', 'namespace App; public class Thing {}');
    const fromChild = openDoc('file:///App/A/From.cs', 'namespace App.A; public class From { Thing t = new(); }');
    const toChild = openDoc('file:///App/B/To.cs', 'namespace App.B; public class To {}');
    idx.set(parentNsModel.info);
    idx.set(fromChild.info);
    idx.set(toChild.info);
    expect(pasteUsingEdits(fromChild, 'Thing t = new();', toChild, svc)).toEqual([]);
  });

  it('handles Pass 13 regressions: attributed generic type params, delegate* fields, Object interface members, and transitive external bases', () => {
    const p13Doc = openDoc('file:///Pass13.cs', `
      namespace App;
      public interface IHideObjectMembers { System.Type GetType(); int GetHashCode(); string? ToString(); bool Equals(object? obj); }
      public interface IMethod { string Type { get; } string Name { get; } }
      public class ConcreteMethod : IMethod { public string Type => "unary"; public string Name => "m"; }
      public class InheritedConcrete : ConcreteMethod { }
      public sealed class MutableConcrete : InheritedConcrete, IMethod { string IMethod.Name => "x"; }
      public class InheritedMethod : ExternalNuGetMethod<string> { }
      public sealed class MutableMethod : InheritedMethod, IMethod { string IMethod.Name => "x"; }
      public class Builder : IHideObjectMembers
      {
          private readonly unsafe delegate*<int, object?, void> _continuation;
          public static Builder MapComposite<[DynamicallyAccessedMembers(MemberKinds.Ctors | MemberKinds.Fields | MemberKinds.Props)] T>(string? name = null) => new();
      }
    `);
    expect(p13Doc.errors).toEqual([]);
    expect(compileErrors(p13Doc.ast)).toEqual([]);
    const idx = new Index();
    idx.set(p13Doc.info);
    const svc = new Service(idx);
    const probs = checkDoc(p13Doc, svc, { problems: true });
    // Neither `Builder : IHideObjectMembers` (System.Object members) nor `MutableMethod` (transitive unindexed base) should flag
    expect(probs.some((p) => p.code === 'unimplemented-interface')).toBe(false);
    // Implement interface members should NOT offer stubs for System.Object methods on `Builder`
    const builderOff = p13Doc.src.indexOf('class Builder');
    expect(codeActions(p13Doc, { start: builderOff, end: builderOff }, svc).some((a) => a.title === 'Implement interface members')).toBe(false);
  });

  it('handles Pass 14 regressions: nested interpolated raw strings, explicit interface events/operators/indexers, nullable is/arrays, fn-ptr locals/casts, C# 10 typed lambdas, generic case, C# 15 union/closed, overload resolution, and csproj DefineConstants', () => {
    const globalCollision = openDoc('file:///GlobalProgram.cs', `
      public interface IFanOut { void Ping(); }
      public class GlobalFanOut : IFanOut { public void Ping() { } }
    `);
    const contracts = openDoc('file:///Contracts.cs', `
      namespace App.Contracts;
      public interface IFanOut { void Fan(); }
    `);
    const p14Doc = openDoc('file:///Pass14.cs', `
      using System;
      using System.Collections.Generic;
      using System.Threading;
      using System.Threading.Tasks;
      using App.Contracts;

      namespace App.Runtime;

      public interface IStaticOps<TSelf> where TSelf : IStaticOps<TSelf>
      {
          static abstract void M(object x);
          static abstract TSelf operator +(TSelf l, TSelf r);
          static abstract implicit operator TSelf(string s);
          event Action Changed;
          int this[int x] { get; set; }
          int this[string s] { get; set; }
      }

      public sealed class Impl : IStaticOps<Impl>, IFanOut
      {
          private bool closed;
          private int union;
          public void Fan() { }
          static void IStaticOps<Impl>.M(object x) { }
          static Impl IStaticOps<Impl>.operator +(Impl l, Impl r) => l;
          static implicit IStaticOps<Impl>.operator Impl(string s) => new();
          event Action IStaticOps<Impl>.Changed { add { } remove { } }
          int IStaticOps<Impl>.this[int x] { get => x; set { } }
          int IStaticOps<Impl>.this[string s] { get => s.Length; set { } }

          public int this[[MyAttr] int x, int y = 10] { get => x + y; set { } }

          [Obsolete("Use CancellationToken overload")]
          public Task StartAsync(int count, bool legacy) => Task.CompletedTask;
          public Task StartAsync(int count, CancellationToken ct) => Task.CompletedTask;
          public Task StartAsync(int count) => StartAsync(count, CancellationToken.None);

          public unsafe void Run(object obj, nint f, bool flag, List<(string, (int, int))> pairs)
          {
              var rawNested = $$"""
                  [{{string.Format("arg={0}", """
                      42, "test"
                      """)}}]
                  """;
              this[y: 2, x: 1] = 3;
              var nullableTest = obj is int? && (obj is Impl?);
              var ternary = obj is string ? "yes" : "no";
              var arr1 = new int?[9];
              var arr2 = new int?[2][] { new int?[1] { 1 }, null };
              ((delegate* unmanaged[Stdcall]<int, void>)f)(42);
              delegate*<int, char> localFp = &Helper;
              var fpPtr = (nint)(delegate*<int, char>)(&Helper);
              var del = (Func<bool>)delegate { return true; };
              Func<int, int> typedLambda = int (_) => 1;
              Func<int, (int, int)> tupleLambda = (int, int) (int x) => (x, x);
              Func<int> ternaryLambda = flag ? () => 1 : () => { return 2; };
              foreach ((var key, var (a, b)) in pairs) { }
              switch (obj)
              {
                  case List<string>:
                      break;
                  case Dictionary<string, int> dict:
                      break;
              }
              string condLocal = "123";
      #if EXTRA_TEST
              Console.WriteLine(condLocal);
      #endif
          }
          private static char Helper(int x) => (char)x;
      }

      public closed class ClosedBase { }
      private union Answer(Answer.Ok, Answer.Err)
      {
          public sealed class Ok(int value) { }
          public sealed class Err(string msg) { }
      }
    `);
    expect(p14Doc.errors).toEqual([]);
    expect(compileErrors(p14Doc.ast)).toEqual([]);

    const idx = new Index();
    idx.set(globalCollision.info);
    idx.set(contracts.info);
    idx.set(p14Doc.info);
    const svc = new Service(idx);
    const probs = checkDoc(p14Doc, svc, { problems: true });
    // Explicit `using App.Contracts;` wins over global-namespace `IFanOut`; static abstract implicit operator does not false-flag
    expect(probs.some((p) => p.code === 'unimplemented-interface')).toBe(false);
    // Same-arity non-obsolete `StartAsync(int, CancellationToken)` suppresses false obsolete warning
    expect(probs.some((p) => p.code === 'obsolete')).toBe(false);
    // `#if EXTRA_TEST` reference suppresses false `unused-variable` on `condLocal`
    expect(probs.some((p) => p.code === 'unused-variable' && p.message.includes('condLocal'))).toBe(false);

    // `.csproj` `<DefineConstants>` extraction ignores MSBuild `$(...)` variables
    const defProj = parseCsProj(
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework><DefineConstants>$(DefineConstants);CLUSTERING_ADONET;FEATURE_X</DefineConstants></PropertyGroup></Project>',
      'file:///def.csproj',
      'def.csproj',
    );
    expect(defProj.defineConstants).toEqual(['CLUSTERING_ADONET', 'FEATURE_X']);
  });

  it('handles Pass 15 regressions: prototype-key crash safety, pattern vars named group/select/join, tuple-array is, async async lambda, async delegate, nameof ident, (byte)and cast, Color Color rule, object initializer resolution, and Activity stub', () => {
    const legacy = openDoc('file:///LegacyActivity.cs', `
      namespace Demo;
      [System.Obsolete("Deprecated")]
      public interface Activity { }
      [System.Obsolete("Deprecated")]
      public interface Activity<T> { }
    `);
    const p15Doc = openDoc('file:///Pass15.cs', `
      using System;
      using System.Collections.Generic;
      using System.Diagnostics;
      using System.Threading.Tasks;

      namespace Demo.Sub;

      public enum TextRenderingMode { Unspecified, Alias }
      public class DrawingGroup { public int Count { get; } }
      public class SelectExpression { public string Sql => ""; }
      public class JoinExpressionBase { public object Table => this; }
      public class INameOfOperation { public object? Argument { get; } }
      public class StartedActivity { public string? OperationName { get; set; } public Activity? Activity { get; set; } }

      public readonly record struct RenderOptions
      {
          [Obsolete("Use TextOptions.TextRenderingMode")]
          public TextRenderingMode TextRenderingMode { get; init; }
          public bool IsDefault(TextRenderingMode mode) => mode == TextRenderingMode.Unspecified;
      }

      public static class Pass15Cases
      {
          public static object UnwrapJoin(object table)
              => table is JoinExpressionBase join ? join.Table : table;

          public static void Run(
              object x,
              int and,
              bool async,
              object constructor,
              object toString,
              List<object> items,
              Action<bool, Func<bool, Task>> runner)
          {
              if (x is DrawingGroup group && group.Count > 0) { }
              var s = x is SelectExpression select ? select.Sql : "";
              if (x is not (string?, string?)[] propertyAccessors) { }
              var q = from it in items where it is string select it;
              byte b = unchecked((byte)and);
              if (x is (int) or (long)) { }
              runner(async, async async => { await Task.Yield(); });
              Func<Task> del = async delegate { await Task.Yield(); };
              Func<Task> staticDel = static async delegate { await Task.Yield(); };
              switch (x)
              {
                  case INameOfOperation nameof when nameof.Argument is object:
                      break;
              }
              var cur = Activity.Current;
              var started = new StartedActivity { OperationName = "op", Activity = cur };
              var anon = new { Activity = cur };
              var c1 = constructor.ToString();
              var c2 = toString.ToString();
          }
      }
    `);
    expect(p15Doc.errors).toEqual([]);
    expect(compileErrors(p15Doc.ast)).toEqual([]);

    const idx = new Index();
    const threadingStub = openDoc('file:///stubs/System.Threading.cs', readFileSync(join(__dirname, '../../stubs/System.Threading.cs'), 'utf8'), true);
    idx.set(threadingStub.info);
    idx.set(legacy.info);
    idx.set(p15Doc.info);
    const svc = new Service(idx);

    // Prototype-key identifiers (`constructor`, `toString`) must never crash inlayHints/hover/checkDoc
    expect(() => svc.inlayHints(p15Doc, { parameterNames: 'literals', varTypes: true, returnTypes: true })).not.toThrow();
    expect(() => svc.hover(p15Doc, p15Doc.src.indexOf('constructor.ToString'))).not.toThrow();

    // C# Color Color rule: `TextRenderingMode.Unspecified` binds to enum type, not `[Obsolete]` property
    const trmOff = p15Doc.src.indexOf('TextRenderingMode.Unspecified');
    expect(svc.hover(p15Doc, trmOff)?.markdown).toContain('enum Demo.Sub.TextRenderingMode');

    // Object initializer `Activity = cur` resolves to `StartedActivity.Activity`, not `[Obsolete] Demo.Activity`
    const initActOff = p15Doc.src.indexOf('Activity = cur };');
    expect(svc.hover(p15Doc, initActOff)?.markdown).toContain('StartedActivity.Activity');

    // `Activity.Current` resolves to `System.Diagnostics.Activity`
    const actCurOff = p15Doc.src.indexOf('Activity.Current') + 'Activity.'.length;
    expect(svc.hover(p15Doc, actCurOff)?.markdown).toContain('Activity.Current');

    // Zero false obsolete/unreachable diagnostics across RenderOptions, Activity.Current, object initializers, and anonymous objects
    const probs = checkDoc(p15Doc, svc, { problems: true });
    expect(probs.some((p) => p.code === 'obsolete')).toBe(false);
    expect(probs.some((p) => p.code === 'unreachable')).toBe(false);

    // Conditional `<PropertyGroup Condition="...">` `<DefineConstants>` must NOT leak unconditionally
    const condProj = parseCsProj(
      '<Project Sdk="Microsoft.NET.Sdk">'
      + '<PropertyGroup><TargetFramework>net9.0</TargetFramework><DefineConstants>ALWAYS_ON</DefineConstants></PropertyGroup>'
      + '<PropertyGroup Condition="\'$(TargetFramework)\' == \'net472\'"><DefineConstants>LEGACY_ONLY</DefineConstants></PropertyGroup>'
      + '</Project>',
      'file:///cond.csproj',
      'cond.csproj',
    );
    expect(condProj.defineConstants).toEqual(['ALWAYS_ON']);
  });

  it('handles Pass 16 regressions: variables named var/await, type named file vs file-local class, and Razor comments/raw-strings/directives', () => {
    const p16Doc = openDoc('file:///Pass16.cs', `
      namespace App;
      file sealed class Hidden { }
      public class file { public int Size { get; set; } }
      public class VarHolder
      {
          private file f = new file();
          public void Run(dynamic var, int await)
          {
              var.SetValueRaw(1, true);
              var.Value = 2;
              var[0] = 3;
              await = 5;
              await++;
              var y = await == 6 ? 1 : 0;
          }
      }
    `);
    expect(p16Doc.errors).toEqual([]);
    expect(compileErrors(p16Doc.ast)).toEqual([]);
    const holder = p16Doc.info.symbols.find((s) => s.name === 'VarHolder');
    const fieldF = holder?.members?.find((m) => m.name === 'f');
    expect(fieldF?.type).toBe('file');
    expect(p16Doc.info.symbols.find((s) => s.name === 'Hidden')?.modifiers).toContain('file');

    const rdoc = parseRazor([
      '@namespace MyApp.Components',
      '@addTagHelper *, Microsoft.AspNetCore.Mvc.TagHelpers',
      '@* @page "/commented" @code { void Dead() { } } *@',
      '@code {',
      '    private string Json = """',
      '        { "a": "@page /inside-string" }',
      '        """;',
      '    private int Count { get; set; }',
      '}',
    ].join('\n'));
    expect(rdoc.directives.map((d) => d.name)).toEqual(['@namespace', '@addTagHelper']);
    expect(rdoc.codeBlocks.length).toBe(1);
    const body = [
      '@namespace MyApp.Components',
      '@addTagHelper *, Microsoft.AspNetCore.Mvc.TagHelpers',
      '@* @page "/commented" @code { void Dead() { } } *@',
      '@code {',
      '    private string Json = """',
      '        { "a": "@page /inside-string" }',
      '        """;',
      '    private int Count { get; set; }',
      '}',
    ].join('\n').slice(rdoc.codeBlocks[0].bodySpan.start, rdoc.codeBlocks[0].bodySpan.end);
    expect(body).toContain('private int Count');
  });

  it('handles Pass 17 regressions: unsafe fixed buffers, (dynamic) ternary, typed LINQ from/join, generic nullable ternary lambda, Obsolete DiagnosticId pragmas, nameof obsolete, private/static/#if interface checks, and keyword-safe refactorings', () => {
    const p17Doc = openDoc('file:///Pass17.cs', `
      using System;
      using System.Collections.Generic;
      using System.Linq;

      namespace App;

      internal static class Obsoletions
      {
          internal const string CustomDiagId = "WFDEV004";
      }

      public interface IManagedWrap
      {
          private static int InterfaceTable { get; set; } = 42;
          void Run();
      }

      public interface IHashFn
      {
          void Update(byte[] data);
          string Finish();
      }

      public sealed class HashImpl : IHashFn
      {
      #if IS_DESKTOP
          public void Update(byte[] data) { }
      #elif IS_CORECLR
          public void Update(byte[] data) { }
      #endif
          public string Finish() => "";
      }

      public sealed class WrapImpl : IManagedWrap
      {
          public void Run() { }
      }

      public unsafe struct LogFont
      {
          private fixed char _lfFaceName[(int)32];
          public fixed int rgxTabs[32];
      }

      public sealed class EventHolder
      {
          private readonly string _event;
          private readonly int _params;
      }

      [Obsolete("Use v2", DiagnosticId = "SYSLIB0051")]
      public sealed class LegacyType
      {
          [Obsolete("Legacy", DiagnosticId = Obsoletions.CustomDiagId)]
          public void OnClosing() { }
      }

      public sealed class Pass17Cases
      {
          public void Run(bool dynamic, bool nullableValue, object[] items, LegacyType legacy, int size)
          {
              var buf = (dynamic) ? "dyn" : "static";
              Action set = nullableValue
                  ? () => SetJson<int?>(null)
                  : () => SetJson<string?>(null);
              var q1 = from string name in items select name;
              var q2 = from System.Object o in items select o;
              var q3 = from (int min, int max) pair in new[] { (1, 2) } select pair;
              var typeName = nameof(LegacyType);
      #pragma warning disable WFDEV004
              legacy.OnClosing();
      #pragma warning restore WFDEV004
              if ((size >> 50) < 1024)
              {
                  SetJson<int>(1);
              }
              else
              {
                  SetJson<int>(2);
              }
          }
          private void SetJson<T>(T value) { }
      }
    `);
    expect(p17Doc.errors).toEqual([]);
    expect(compileErrors(p17Doc.ast)).toEqual([]);

    const idx = new Index();
    idx.set(p17Doc.info);
    const svc = new Service(idx);
    const probs = checkDoc(p17Doc, svc, { problems: true });
    // `IManagedWrap.InterfaceTable` (private static) and `#if`-guarded `HashImpl.Update` must NOT flag
    expect(probs.some((p) => p.code === 'unimplemented-interface')).toBe(false);
    // `nameof(LegacyType)` and `#pragma warning disable WFDEV004` (via const `Obsoletions.CustomDiagId`) must NOT flag
    expect(probs.some((p) => p.code === 'obsolete')).toBe(false);

    // `Generate constructor` escapes C# keywords `_event` -> `@event`, `_params` -> `@params` and parses cleanly
    const holderOff = p17Doc.src.indexOf('class EventHolder');
    const ctorAct = codeActions(p17Doc, { start: holderOff, end: holderOff }, svc).find((a) => a.title.startsWith('Generate constructor'));
    expect(ctorAct).toBeDefined();
    expect(ctorAct!.edits[0].newText).toContain('string @event');
    expect(ctorAct!.edits[0].newText).toContain('_event = @event;');
    expect(ctorAct!.edits[0].newText).toContain('int @params');
    const afterCtor = p17Doc.src.slice(0, ctorAct!.edits[0].span.start) + ctorAct!.edits[0].newText + p17Doc.src.slice(ctorAct!.edits[0].span.end);
    expect(openDoc('file:///afterCtor.cs', afterCtor).errors).toEqual([]);

    // `Invert 'if' statement` preserves parentheses in `if ((size >> 50) < 1024)` and parses cleanly
    const ifOff = p17Doc.src.indexOf('if ((size >> 50)');
    const invAct = codeActions(p17Doc, { start: ifOff, end: ifOff }, svc).find((a) => a.title === "Invert 'if' statement");
    expect(invAct).toBeDefined();
    expect(invAct!.edits[0].newText).toContain('if ((size >> 50) >= 1024)');
    const afterInv = p17Doc.src.slice(0, invAct!.edits[0].span.start) + invAct!.edits[0].newText + p17Doc.src.slice(invAct!.edits[0].span.end);
    expect(openDoc('file:///afterInv.cs', afterInv).errors).toEqual([]);
  });

  it('handles Pass 18 regressions: Unicode Zs whitespace, C# 15 unsafe(expr), out delegate*, (*p) >> shift, qualified case patterns, safe Extract/Ctor actions, and Directory.Build/Packages.props', () => {
    const p18Doc = openDoc('file:///Pass18.cs', `
      namespace Pass18;
      \u2003\u2003public sealed class WithIndexerAndBacking
      \u2003\u2003{
          private readonly string _name;
          public string Name { get; set; }
          public string Computed => _name;
          public string this[int i] => _name;
      }

      public sealed record PrimaryRec(int Id);

      public static unsafe class Pass18Cases
      {
          public static void Run(byte* curr, byte* vend, int left, object mode)
          {
              var err = unsafe (GetCode());
              var castUnsafe = (int)unsafe (GetCode());
              var lsb = (byte)(curr < vend ? (*curr) >> (8 - left) : 0);
              LoadProc(out delegate* unmanaged<int, void*, void*, int> factory);
              switch (mode)
              {
                  case Outer.CredentialMode.ListSecrets(var passwordSecret):
                      Use(passwordSecret);
                      break;
                  case Outer.CredentialMode { Enabled: true }:
                      break;
              }
              var value = 1;
              if (left > 0)
                  Use(err + castUnsafe + lsb);
              else
                  Use(0);
              Use(env: "PORT");
              TryGet(out var got);
              var sum = (err + castUnsafe) + value;
              Use(got ?? sum);
          }

          private static int GetCode() => 0;
          private static void LoadProc(out delegate* unmanaged<int, void*, void*, int> p) { p = null; }
          private static void Use(object? env) { }
          private static void TryGet(out object? v) { v = null; }
          private static safe extern uint NativeA(int status);
          private static safe extern uint NativeB(int status);
      }
    `);
    expect(p18Doc.errors).toEqual([]);
    expect(compileErrors(p18Doc.ast)).toEqual([]);

    const idx = new Index();
    idx.set(p18Doc.info);
    const svc = new Service(idx);

    // `Generate constructor` skips indexer `this[int]`, skips computed `=>`, deduplicates `_name` + `Name` -> `name`, `name2`
    const clsOff = p18Doc.src.indexOf('class WithIndexerAndBacking');
    const ctorAct = codeActions(p18Doc, { start: clsOff, end: clsOff }, svc).find((a) => a.title.startsWith('Generate constructor'));
    expect(ctorAct).toBeDefined();
    expect(ctorAct!.edits[0].newText).not.toContain('this[');
    expect(ctorAct!.edits[0].newText).not.toContain('computed');
    expect(ctorAct!.edits[0].newText).toContain('string name, string name2');
    const afterCtor = p18Doc.src.slice(0, ctorAct!.edits[0].span.start) + ctorAct!.edits[0].newText + p18Doc.src.slice(ctorAct!.edits[0].span.end);
    expect(openDoc('file:///afterCtor18.cs', afterCtor).errors).toEqual([]);

    // Primary-constructor record does NOT offer duplicate `Generate constructor`
    const recOff = p18Doc.src.indexOf('record PrimaryRec');
    expect(codeActions(p18Doc, { start: recOff, end: recOff }, svc).some((a) => a.title.startsWith('Generate constructor'))).toBe(false);

    // `Extract local variable`: refuses named arg, `out var`, and braceless `if` body; succeeds on valid expr with non-colliding `value1`
    const namedStart = p18Doc.src.indexOf('env: "PORT"');
    expect(codeActions(p18Doc, { start: namedStart, end: namedStart + 'env: "PORT"'.length }, svc).some((a) => a.title === 'Extract local variable')).toBe(false);
    const outStart = p18Doc.src.indexOf('out var got');
    expect(codeActions(p18Doc, { start: outStart, end: outStart + 'out var got'.length }, svc).some((a) => a.title === 'Extract local variable')).toBe(false);
    const bracelessStart = p18Doc.src.indexOf('err + castUnsafe + lsb');
    expect(codeActions(p18Doc, { start: bracelessStart, end: bracelessStart + 'err + castUnsafe + lsb'.length }, svc).some((a) => a.title === 'Extract local variable')).toBe(false);

    const validSel = '(err + castUnsafe)';
    const validStart = p18Doc.src.indexOf(validSel);
    const extAct = codeActions(p18Doc, { start: validStart, end: validStart + validSel.length }, svc).find((a) => a.title === 'Extract local variable');
    expect(extAct).toBeDefined();
    expect(extAct!.edits[0].newText).toContain('var value1 = (err + castUnsafe);');
    const sortedEdits = [...extAct!.edits].sort((a, b) => b.span.start - a.span.start);
    let afterExt = p18Doc.src;
    for (const e of sortedEdits) afterExt = afterExt.slice(0, e.span.start) + e.newText + afterExt.slice(e.span.end);
    expect(openDoc('file:///afterExt18.cs', afterExt).errors).toEqual([]);

    // Directory.Build.props + Directory.Packages.props inheritance & MSBuild `$(Prop)` expansion
    const buildProps = parseBuildProps('<Project><PropertyGroup><DefaultTfm>net10.0</DefaultTfm><LangVersion>latestminor</LangVersion><DefineConstants>CUSTOM_PROP</DefineConstants></PropertyGroup></Project>');
    const pkgProps = parseBuildProps('<Project><ItemGroup><PackageVersion Include="Serilog" Version="4.2.0" /></ItemGroup></Project>');
    const merged = mergeBuildProps([buildProps, pkgProps]);
    const proj = parseCsProj(
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>$(DefaultTfm);$(UnresolvedTfm)</TargetFrameworks></PropertyGroup><ItemGroup><PackageReference Include="Serilog" /></ItemGroup></Project>',
      'file:///src/App/App.csproj',
      'App.csproj',
      merged,
    );
    expect(proj.targetFrameworks).toEqual(['net10.0']);
    expect(proj.targetFramework).toBe('net10.0');
    expect(proj.langVersion).toBe('latestminor');
    expect(inferCSharpVersion(proj.langVersion, proj.targetFramework)).toBe(14);
    expect(proj.defineConstants).toContain('CUSTOM_PROP');
    expect(proj.packages[0]?.version).toBe('4.2.0');
    expect(definesForTfm('net48').has('NET472_OR_GREATER')).toBe(true);
    expect(definesForTfm('netcoreapp3.1').has('NETCOREAPP3_1_OR_GREATER')).toBe(true);

    // MSBuild diagnostic preserves project path for multi-project solution resolution
    const msb = parseMsBuildOutput('Program.cs(10,5): error CS0103: Missing [C:\\repo\\src\\App\\App.csproj]');
    expect(msb[0]?.project).toBe('C:\\repo\\src\\App\\App.csproj');
  });

  it('handles Pass 19 regressions: cast to collection expr, multiline type param tokens, generic overload preservation, fold dedup, NuGet generic XML, and speedscope evented span', () => {
    const p19Doc = openDoc('file:///Pass19.cs', `
      using System;
      using System.Collections.Generic;
      using System.Threading;
      using System.Threading.Tasks;

      namespace Pass19;

      public class BreakerBase
      {
          [Obsolete("Use CT overload")]
          public Task<T> CallThrough<T>(Func<Task<T>> body) => body();
          public Task<T> CallThrough<T>(Func<CancellationToken, Task<T>> body) => body(default);
          public void Log(int code) { }
          public void Log(string message, int severity) { }
      }

      public sealed class Pass19Cases : BreakerBase
      {
          public void AddCommands<[Attr(1,
              2)] TCommand>(int[] arr) {
              var a = (IEnumerable<string>?)[];
              var b = (int[])[1, 2, 3];
              var c = (arr)[0];
              Log("hello", 42);
              Log(severity: 1, message: "named");
          }

          public Task<int> Invoke(Func<CancellationToken, Task<int>> body) => CallThrough(body);
      }

      [Obsolete("Legacy")]
      public sealed class Failure { }

      public sealed class SpecA { private sealed class Logic { } }
      public sealed class SpecB
      {
          private sealed class Logic
          {
              public Exception? Failure { get; private set; }
              public void OnError(Exception @operator) { Failure = @operator; }
          public string this[int i] => "";
          }
      }
    `);
    expect(p19Doc.errors).toEqual([]);
    expect(compileErrors(p19Doc.ast)).toEqual([]);

    const idx = new Index();
    idx.set(p19Doc.info);
    const svc = new Service(idx);

    // Multiline attributed type parameter must produce a single-line semantic token for `TCommand` only
    const sem = svc.semanticTokens(p19Doc);
    expect(sem.every((t) => !p19Doc.src.slice(t.start, t.start + t.length).includes('\n'))).toBe(true);
    const tCmdOff = p19Doc.src.indexOf('TCommand');
    expect(sem.some((t) => t.start === tCmdOff && t.length === 'TCommand'.length && t.type === 6)).toBe(true);

    // Generic-parameter overloads are both preserved in membersOf() and prevent false `obsolete`
    const breakerSym = idx.byFqnAll('Pass19.BreakerBase')[0];
    const ctOverloads = idx.membersOf(breakerSym, false).filter((m) => m.name === 'CallThrough');
    expect(ctOverloads.length).toBe(2);
    const probs = checkDoc(p19Doc, svc, { problems: true });
    expect(probs.some((p) => p.code === 'obsolete')).toBe(false);

    // K&R method + block on identical lines must not produce duplicate folding ranges
    const folds = foldingRanges(p19Doc);
    const foldKeys = folds.map((f) => `${f.startLine}:${f.endLine}`);
    expect(new Set(foldKeys).size).toBe(foldKeys.length);

    // Inlay hints pick matching 2-arg overload (`message:`, `severity:`) and stop after named args
    const hints = svc.inlayHints(p19Doc, { parameterNames: 'literals', varTypes: false, returnTypes: false });
    expect(hints.some((h) => h.label === 'message:')).toBe(true);
    expect(hints.some((h) => h.label === 'severity:')).toBe(true);
    const namedCallStart = p19Doc.src.indexOf('Log(severity:');
    expect(hints.some((h) => h.offset >= namedCallStart && h.offset < namedCallStart + 40)).toBe(false);

    // NuGet XML resolves type-level `0/`1 generic params and conversion operator ~ReturnType
    const nuget = parseNugetXml(
      `<doc><members>
        <member name="T:MyLib.Box\`2"><typeparam name="TKey">K</typeparam><typeparam name="TVal">V</typeparam></member>
        <member name="M:MyLib.Box\`2.TryGet(\`0,\`1@)"><param name="key">k</param><param name="val">v</param></member>
        <member name="M:MyLib.Box\`2.op_Implicit(MyLib.Box{\`0,\`1})~System.ReadOnlySpan{\`0}"></member>
      </members></doc>`,
      'nuget://MyLib.xml',
    );
    const tryGet = nuget.symbols[0]?.members?.find((m) => m.name === 'TryGet');
    expect(tryGet?.params?.[0]?.type).toBe('TKey');
    expect(tryGet?.params?.[1]?.type).toBe('TVal');
    const opImp = nuget.symbols[0]?.members?.find((m) => m.name === 'op_Implicit');
    expect(opImp?.params?.[0]?.type).toBe('Box<TKey,TVal>');
    expect(opImp?.type).toBe('ReadOnlySpan<TKey>');

    // Speedscope evented profile without startValue/endValue uses maxAt - minAt
    const prof = parseSpeedscope(JSON.stringify({
      shared: { frames: [{ name: 'Work' }] },
      profiles: [{ type: 'evented', unit: 'milliseconds', events: [{ type: 'O', frame: 0, at: 10000 }, { type: 'C', frame: 0, at: 10250 }] }],
    }));
    expect(prof?.totalMs).toBe(250);
    expect(parseSpeedscope('{"shared":{"frames":null},"profiles":[{"type":"sampled","samples":[[0]],"weights":[1]}]}')?.totalMs).toBe(1);

    // `Add null check` escapes keyword parameter `@operator` and `Generate Equals` skips indexers
    const opParamOff = p19Doc.src.indexOf('@operator');
    const nullAct = codeActions(p19Doc, { start: opParamOff, end: opParamOff }, svc).find((a) => a.title.startsWith('Add null check'));
    expect(nullAct?.edits[0]?.newText).toContain('ThrowIfNull(@operator)');
    const logicOff = p19Doc.src.lastIndexOf('class Logic');
    const eqAct = codeActions(p19Doc, { start: logicOff, end: logicOff }, svc).find((a) => a.title === 'Generate Equals and GetHashCode');
    expect(eqAct).toBeDefined();
    expect(eqAct!.edits[0].newText).not.toContain('this[');
  });

  it('handles Pass 20 regressions: detached spans, Roslyn patterns, Unicode escapes, generic base substitution, using static, Uri stub, and cross-props CPM', () => {
    const idx = new Index();
    const sysStub = openDoc('file:///stubs/System.cs', readFileSync(join(__dirname, '../../stubs/System.cs'), 'utf8'), true);
    expect(sysStub.errors).toEqual([]);
    idx.set(sysStub.info);
    const unimportedObs = openDoc('file:///UnimportedObs.cs', `
      namespace Legacy.Other;
      [System.Obsolete("Old")] public class Uri { }
      [System.Obsolete("Old")] public class ShadowedWidget { }
    `);
    const p20Doc = openDoc('file:///Pass20.cs', `
      using System;
      using System.Collections.Generic;
      using System.Linq;
      using static System.Math;
      using static Pass20.Resp<string[]?>;

      namespace Pass20;

      public static class Resp<T> { public static T? Empty => default; }
      public record Order(int Id, string Title);
      public class Repo<T> { public T Find(int id) => default!; }
      public class CachedRepo<TEntity> : Repo<TEntity> { }
      public class OrderRepo : CachedRepo<Order> { }
      public class Node { public Node? Right { get; set; } }
      public class Leaf : Node { }

      public sealed class Pass20Cases
      {
          public void Run(object? x, int amount, int[] items, DateTime dt, OrderRepo repo, List<Node> nodes)
          {
              var fmt = $"{dt:HH:mm:ss \\"UTC\\"z}";
              char \\u0066 = 'f';
              string \\U00000065 = "e";
              if (x is Node(1) { Right: Leaf(2) } matched) { _ = matched; }
              if (items is not [_, ..] tail) { return; }
              if (x is bool when) { _ = when; }
              if (amount is -1 or +1) { }
              var q = from n in nodes
                      where n is { Right: not null }
                      let r = n.Right
                      select r;
              int initVal = 7;
              Span<int> buf = stackalloc int[] { initVal, 2 };
              var ord = repo.Find(1);
              var title = ord.Title;
              var root = Sqrt(16);
              var pi = PI;
              var u = new Uri("https://example.com");
              var w = new ShadowedWidget();
          }
      }
    `);
    expect(p20Doc.errors).toEqual([]);
    expect(compileErrors(p20Doc.ast)).toEqual([]);

    // 1. Sym.span and Sym.nameSpan must be detached { start, end } objects (never retaining full AST nodes)
    const assertDetached = (s: (typeof p20Doc.info.symbols)[number]) => {
      expect(Object.keys(s.span).sort()).toEqual(['end', 'start']);
      expect(Object.keys(s.nameSpan).sort()).toEqual(['end', 'start']);
      for (const m of s.members ?? []) assertDetached(m);
    };
    for (const s of p20Doc.info.symbols) assertDetached(s);

    // 2. wordFilter handles Unicode Zs whitespace (U+2003 EM SPACE) without false negatives
    const zFilter = wordFilter('namespace\u2003Demo;\npublic\u2003class\u2003EmSpaceType {}');
    expect(mayMention(zFilter, 'EmSpaceType')).toBe(true);

    idx.set(unimportedObs.info);
    idx.set(p20Doc.info);
    const svc = new Service(idx);

    // 3. Multi-hop generic base-class type-arg substitution (`OrderRepo : CachedRepo<Order> : Repo<Order>`)
    const titleOff = p20Doc.src.indexOf('ord.Title') + 4;
    expect(svc.hover(p20Doc, titleOff)?.markdown).toContain('Order.Title');

    // 4. `using static System.Math` resolves hover, signatureHelp, and completions
    const sqrtOff = p20Doc.src.indexOf('Sqrt(16)');
    expect(svc.hover(p20Doc, sqrtOff)?.markdown).toContain('Math.Sqrt');
    expect(svc.signatureHelp(p20Doc, sqrtOff + 5)?.signatures[0]?.label).toContain('Sqrt');
    const piOff = p20Doc.src.indexOf('= PI;') + 2;
    expect(svc.hover(p20Doc, piOff)?.markdown).toContain('Math.PI');
    expect(svc.complete(p20Doc, sqrtOff + 2).some((c) => c.label === 'Sqrt')).toBe(true);

    // 5. `stackalloc` initializer preserves child AST nodes (hover works inside initializer)
    const initOff = p20Doc.src.indexOf('{ initVal') + 2;
    expect(svc.hover(p20Doc, initOff)?.markdown).toContain('int initVal');

    // 6. `System.Uri` stub resolves and un-imported `[Obsolete]` shadow types produce zero false warnings
    const uriOff = p20Doc.src.indexOf('new Uri(') + 4;
    expect(svc.hover(p20Doc, uriOff)?.markdown).toContain('System.Uri');
    const probs = checkDoc(p20Doc, svc, { problems: true });
    expect(probs.some((p) => p.code === 'obsolete')).toBe(false);

    // 7. Cross-props CPM: Directory.Packages.props references $(MyPkgVer) defined in Directory.Build.props
    const buildProps = parseBuildProps('<Project><PropertyGroup><MyPkgVer>2.3.4</MyPkgVer></PropertyGroup></Project>');
    const pkgProps = parseBuildProps('<Project><ItemGroup><PackageVersion Include="Acme.Core" Version="$(MyPkgVer)" /><PackageVersion Include="Acme.Unknown" Version="$(UnsetVer)" /></ItemGroup></Project>');
    const merged = mergeBuildProps([buildProps, pkgProps]);
    const proj = parseCsProj(
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Acme.Core" /><PackageReference Include="Acme.Unknown" /></ItemGroup></Project>',
      'file:///App.csproj',
      'App.csproj',
      merged,
    );
    expect(proj.packages.find((p) => p.name === 'Acme.Core')?.version).toBe('2.3.4');
    expect(proj.packages.find((p) => p.name === 'Acme.Unknown')?.version).toBeUndefined();
  });

  it('handles Pass 21 bug fixes, perf wins, and QoL upgrades', () => {
    const idx = new Index();
    const sysStub = openDoc('file:///stubs/System.cs', readFileSync(join(__dirname, '../../stubs/System.cs'), 'utf8'), true);
    const colStub = openDoc('file:///stubs/System.Collections.Generic.cs', readFileSync(join(__dirname, '../../stubs/System.Collections.Generic.cs'), 'utf8'), true);
    idx.set(sysStub.info);
    idx.set(colStub.info);

    const p21Doc = openDoc('file:///Pass21.cs', `
      using System;
      using System.Collections.Generic;
      using System.Threading.Tasks;

      namespace Pass21;

      public interface IRepo<T>
      {
          T Find(int id);
          void Save(T item);
      }

      /// <summary>See <see cref='Order.Title'/> and <see cref="List{T}"/>.</summary>
      public record Order(int Id, string Title)
      {
          public class NestedDetail { }
      }

      public class OrderRepo : IRepo<Order>
      {
      }

      public class ServiceHub
      {
          private int _count;
          public int Count => _count;
          public void Save(Order order) { }
          public void Seek(int offset, bool relative) { }

          # region Helpers
          #if DEBUG
          public static async Task RunAsync(Order order)
          {
              var list = new System.Collections.Generic.List<Order>();
              var anon = new { Id = 1 };
              Order? empty = null;
              List<Order> emptyList = [];
              int unusedNum = 42;
              foreach (var item in list)
              {
                  await ComputeAsync(item, 3);
              }
              var hub = new ServiceHub();
              hub.Save(order);
              hub.Seek(-1, true);
          }
          #endif
          # endregion
      }
    `, false, new Set(['DEBUG']));
    expect(p21Doc.errors).toEqual([]);
    expect(compileErrors(p21Doc.ast)).toEqual([]);
    idx.set(p21Doc.info);
    const svc = new Service(idx);

    // 1. Hover & definition on generic arg `Order` in `new System.Collections.Generic.List<Order>()` (at both `<|Order` and `Order|>`)
    const newListOff = p21Doc.src.indexOf('List<Order>()');
    const orderArgOff = newListOff + 'List<'.length;
    expect(svc.hover(p21Doc, orderArgOff)?.markdown).toContain('Pass21.Order');
    expect(svc.hover(p21Doc, orderArgOff + 'Order'.length)?.markdown).toContain('Pass21.Order');
    expect(svc.definition(p21Doc, orderArgOff)[0]?.uri).toBe(p21Doc.uri);

    // 2. Ranked workspaceSymbols prioritizes exact match over fuzzy/prefix and includes nested types
    const orderMatches = svc.workspaceSymbols('Order');
    expect(orderMatches[0]?.name).toBe('Order');
    expect(svc.workspaceSymbols('NestedDetail').some((s) => s.fqn === 'Pass21.Order.NestedDetail')).toBe(true);

    // 3. Semantic token for `new System.Collections.Generic.List<Order>()` highlights only `List` (not `System...`)
    const semAll = svc.semanticTokens(p21Doc);
    expect(semAll.some((t) => p21Doc.src.slice(t.start, t.start + t.length) === 'List')).toBe(true);
    expect(semAll.some((t) => p21Doc.src.slice(t.start, t.start + t.length).includes('System.'))).toBe(false);
    // Range semantic tokens only returns tokens inside requested range
    const runStart = p21Doc.src.indexOf('public static async Task RunAsync');
    const runEnd = p21Doc.src.indexOf('#endif');
    const semRange = svc.semanticTokens(p21Doc, { start: runStart, end: runEnd });
    expect(semRange.length).toBeGreaterThan(0);
    expect(semRange.every((t) => t.start >= runStart && t.start + t.length <= runEnd)).toBe(true);

    // 4. Inlay hints: `foreach (var item)` infers `Order`, `-1` gets param hint, `Save(order)` skips redundant `order:`
    const hintsLit = svc.inlayHints(p21Doc, { parameterNames: 'literals', varTypes: true, returnTypes: false });
    expect(hintsLit.some((h) => h.label === ': Order')).toBe(true);
    expect(hintsLit.some((h) => h.label === 'offset:')).toBe(true);
    const hintsAll = svc.inlayHints(p21Doc, { parameterNames: 'all', varTypes: false, returnTypes: false });
    expect(hintsAll.some((h) => h.label === 'order:')).toBe(false);

    // 5. Core Service.rename rejects unescaped C# keywords
    const repoNameOff = p21Doc.src.indexOf('class OrderRepo') + 6;
    expect(svc.rename(p21Doc, repoNameOff, 'class', () => [p21Doc]).size).toBe(0);
    expect(svc.rename(p21Doc, repoNameOff, '@class', () => [p21Doc]).size).toBe(1);

    // 6. Code actions: generic interface substitution, smart Generate method, Remove unused variable, property block body, var guards, non-ignorable source actions
    const implAct = codeActions(p21Doc, { start: repoNameOff, end: repoNameOff }, svc, ['unimplemented-interface'])
      .find((a) => a.title === 'Implement interface members');
    expect(implAct?.edits[0].newText).toContain('public Order Find(int id)');
    expect(implAct?.edits[0].newText).toContain('public void Save(Order item)');

    const computeOff = p21Doc.src.indexOf('ComputeAsync');
    const genMethod = codeActions(p21Doc, { start: computeOff, end: computeOff }, svc).find((a) => a.title === "Generate method 'ComputeAsync'");
    expect(genMethod?.edits[0].newText).toContain('private static async Task ComputeAsync(Order item, int arg2)');

    const unusedOff = p21Doc.src.indexOf('unusedNum');
    const remUnused = codeActions(p21Doc, { start: unusedOff, end: unusedOff }, svc, ['unused-variable', 'source.organizeImports']);
    expect(remUnused.some((a) => a.title === "Remove unused variable 'unusedNum'")).toBe(true);
    expect(remUnused.some((a) => a.title.includes('source.organizeImports'))).toBe(false);

    const propOff = p21Doc.src.indexOf('Count =>');
    expect(codeActions(p21Doc, { start: propOff, end: propOff }, svc).some((a) => a.title === 'Use block body for property')).toBe(true);

    const anonOff = p21Doc.src.indexOf('var anon');
    expect(codeActions(p21Doc, { start: anonOff, end: anonOff }, svc).some((a) => a.title.startsWith('Use explicit type'))).toBe(false);
    const nullVarOff = p21Doc.src.indexOf('Order? empty');
    expect(codeActions(p21Doc, { start: nullVarOff, end: nullVarOff }, svc).some((a) => a.title.includes("Use 'var'"))).toBe(false);
    const collVarOff = p21Doc.src.indexOf('List<Order> emptyList');
    expect(codeActions(p21Doc, { start: collVarOff, end: collVarOff }, svc).some((a) => a.title.includes("Use 'var'"))).toBe(false);

    const multiNs = openDoc('file:///MultiNs.cs', 'namespace A { public class X {} }\nnamespace B { public class Y {} }\n');
    expect(codeActions(multiNs, { start: 0, end: 0 }, svc).some((a) => a.title === 'Convert to file-scoped namespace')).toBe(false);

    // 7. Folding (# region + #if/#endif) and XML doc links (`cref='Order.Title'`, `cref="List{T}"`)
    const folds = foldingRanges(p21Doc);
    expect(folds.filter((f) => f.kind === 'region').length).toBeGreaterThanOrEqual(2);
    const links = documentLinks(p21Doc);
    expect(links.map((l) => l.targetName)).toEqual(['Order.Title', 'List']);
  });

  it('handles Pass 22 bug fixes, perf wins, and QoL upgrades', () => {
    const idx = new Index();
    const sysStub = openDoc('file:///stubs/System.cs', readFileSync(join(__dirname, '../../stubs/System.cs'), 'utf8'), true);
    const linqStub = openDoc('file:///stubs/System.Linq.cs', readFileSync(join(__dirname, '../../stubs/System.Linq.cs'), 'utf8'), true);
    idx.set(sysStub.info);
    idx.set(linqStub.info);

    // 1. Single deduplicated System.Uri stub with TryCreate and PathAndQuery
    expect(idx.byFqnAll('System.Uri').length).toBe(1);
    const uriSym = idx.byFqnAll('System.Uri')[0];
    expect(idx.membersOf(uriSym, false).some((m) => m.name === 'TryCreate')).toBe(true);
    expect(idx.membersOf(uriSym, false).some((m) => m.name === 'PathAndQuery')).toBe(true);

    const p22Doc = openDoc('file:///Pass22.cs', `
      using System;
      using System.Collections.Generic;
      using System.Linq;

      namespace Pass22;

      public class Account
      {
          public string name = "";
          /// <summary>The account label using <see cref="List{T}"/>.</summary>
          /// <value>Non-empty display label.</value>
          public string Label { get; set; } = "";
          /// <param name='name'>The new account name.</param>
          public void Rename(string name) { }
      }

      public record Order(int Id, string Title);

      public class Demo22
      {
          [Obsolete("Legacy")]
          public void OldCall() { }

          public void SafeRename(Account acc, string name, List<string> items)
          {
              acc.name = name;
              acc.Rename(name: name);
              var copy = new Account { name = name };
              var lens = items.Select(name => name.Length);
          }

          public string ScopingAndLocalFunc(object? obj, int kind)
          {
              var n = Helper("abc");
              if (obj is Order ord && ord.Title.Length > 0)
              {
                  _ = ord.Id;
              }
              if (obj is not Order guarded) return "";
              var gTitle = guarded.Title;

              var sw = obj switch
              {
                  Order o when o.Id > 0 => o.Title,
                  var other => other.ToString(),
              };

              switch (kind)
              {
                  case 1:
                      var caseOrder = new Order(1, "A");
                      return caseOrder.Title;
              }

              int Helper(string text) => text.Length;
              return gTitle + sw + n;
          }

          public void Pragmas()
          {
              #pragma warning disable CS0618, CS0162
              OldCall();
              #pragma warning restore CS0618
              return;
              int afterReturn = 1;
          }
      }
    `);
    expect(p22Doc.errors).toEqual([]);
    expect(compileErrors(p22Doc.ast)).toEqual([]);
    idx.set(p22Doc.info);
    const svc = new Service(idx);

    // 2. Local parameter rename does NOT corrupt `acc.name`, named arg `name:`, object-init `name =`, or shadowed lambda `name`
    const paramNameOff = p22Doc.src.indexOf('string name, List') + 'string '.length;
    const renEdits = svc.rename(p22Doc, paramNameOff, 'fullName', () => [p22Doc]).get(p22Doc.uri) ?? [];
    const sorted = [...renEdits].sort((a, b) => b.span.start - a.span.start);
    let renamed = p22Doc.src;
    for (const e of sorted) renamed = renamed.slice(0, e.span.start) + e.newText + renamed.slice(e.span.end);
    expect(renamed).toContain('public void SafeRename(Account acc, string fullName,');
    expect(renamed).toContain('acc.name = fullName;');
    expect(renamed).toContain('acc.Rename(name: fullName);');
    expect(renamed).toContain('new Account { name = fullName };');
    expect(renamed).toContain('items.Select(name => name.Length)');

    // 3. Pattern variables in `if` condition, early-return `is not`, `switch` expression arms, and `switch` `case:` locals
    expect(svc.hover(p22Doc, p22Doc.src.indexOf('ord.Title') + 4)?.markdown).toContain('Order.Title');
    expect(svc.hover(p22Doc, p22Doc.src.indexOf('guarded.Title') + 8)?.markdown).toContain('Order.Title');
    expect(svc.hover(p22Doc, p22Doc.src.indexOf('o.Id > 0') + 2)?.markdown).toContain('Order.Id');
    expect(svc.hover(p22Doc, p22Doc.src.indexOf('o.Title,') + 2)?.markdown).toContain('Order.Title');
    expect(svc.hover(p22Doc, p22Doc.src.indexOf('caseOrder.Title') + 10)?.markdown).toContain('Order.Title');

    // 4. Local function IntelliSense (forward call before declaration): hover, definition, inference, signature help, completion, no false Generate method
    const helperCallOff = p22Doc.src.indexOf('Helper("abc")');
    expect(svc.hover(p22Doc, helperCallOff)?.markdown).toContain('(local function) int Helper(string text)');
    expect(svc.definition(p22Doc, helperCallOff)[0]?.span.start).toBe(p22Doc.src.indexOf('int Helper(') + 4);
    expect(svc.hover(p22Doc, p22Doc.src.indexOf('var n = Helper') + 4)?.markdown).toContain('(local variable) int n');
    expect(svc.signatureHelp(p22Doc, helperCallOff + 8)?.signatures[0]?.label).toContain('int Helper(string text)');
    expect(codeActions(p22Doc, { start: helperCallOff, end: helperCallOff }, svc).some((a) => a.title.includes("Generate method 'Helper'"))).toBe(false);

    // 5. XML doc `<value>`, single-quoted `<param name='name'>`, and `<see cref="List{T}"/>` -> `List<T>`
    const labelHover = svc.hover(p22Doc, p22Doc.src.indexOf('public string Label') + 'public string '.length)?.markdown ?? '';
    expect(labelHover).toContain('`List<T>`');
    expect(labelHover).toContain('**Value:** Non-empty display label.');
    const renameHover = svc.hover(p22Doc, p22Doc.src.indexOf('public void Rename') + 'public void '.length)?.markdown ?? '';
    expect(renameHover).toContain('`name`: The new account name.');

    // 6. Partial `#pragma warning restore CS0618` keeps CS0162 (`unreachable`) suppressed!
    const probs = checkDoc(p22Doc, svc, { problems: true });
    expect(probs.some((p) => p.code === 'unreachable')).toBe(false);

    // 7. Formatter interpolated format escape + block comment closing with brace
    const fmtSrc = 'class F\n{\nvoid M(DateTime dt)\n{\nvar s = $"{dt:HH:mm \\"UTC\\"}";\n/* end\n*/ }\n}\n';
    const fmted = formatCSharp(fmtSrc, { tabSize: 4, insertSpaces: true, braces: 'keep' });
    expect(fmted).toBeDefined();
    expect(openDoc('file:///F.cs', fmted!).errors).toEqual([]);

    // 8. versionErrors O(1) fast path on C# 14 + C# 13/14 checks on C# 12
    const cs14Doc = openDoc('file:///Cs14.cs', 'public partial class P { public partial int X { get; set; } }\npublic static class E { extension(string s) { public bool Empty => s.Length == 0; } }\n');
    expect(versionErrors(cs14Doc.ast, cs14Doc.tokens, 14)).toEqual([]);
    expect(versionErrors(cs14Doc.ast, cs14Doc.tokens, 12).some((e) => e.message.includes('partial properties'))).toBe(true);
    expect(versionErrors(cs14Doc.ast, cs14Doc.tokens, 13).some((e) => e.message.includes('extension members'))).toBe(true);
  });

  it('handles Pass 23 lambda param inference, object initializer completion, array/overload inference, and O(N) CodeLens', () => {
    const idx = new Index();
    for (const f of ['System.cs', 'System.Collections.Generic.cs', 'System.Linq.cs']) {
      idx.set(openDoc(`file:///stubs/${f}`, readFileSync(join(__dirname, '../../stubs', f), 'utf8'), true).info);
    }

    const p23Src = `
      using System;
      using System.Collections.Generic;
      using System.Linq;

      namespace Pass23;

      public record Line(int Sku, decimal Price);
      public class Order
      {
          public int Id { get; set; }
          public string Title { get; set; } = "";
          public List<Line> Lines { get; set; } = new();
          public static int TotalCount;
      }
      public delegate string OrderFormatter(Order item, int indent);

      public class Store
      {
          public string Get() => "";
          public Order Get(int id) => new Order();
          public void WithCallback(Action<Order> cb) { }

          public void Run(List<Order> orders, Order firstOrder)
          {
              var chained = orders.Where(o => o.Id > 0).Select(o => o.Title).Where(t => t.Length > 0).ToList();
              var flat = orders.SelectMany(o => o.Lines).Where(l => l.Price > 0).ToList();
              var proj = orders.Select(o => new { o.Id, o.Title }).Where(x => x.Title.Length > 0);
              var found1 = orders.FirstOrDefault(o => o.Id == 1);
              var found2 = orders.Find(o => o.Id == 2);
              orders.ForEach(o => Console.WriteLine(o.Title));
              WithCallback(o => Console.WriteLine(o.Title));
              Func<Order, string> fn = o => o.Title;
              OrderFormatter fmt = (o, n) => o.Title;
              var arr = new[] { firstOrder };
              var arrTitle = arr[0].Title;
              var s1 = Get();
              var o1 = Get(42);
              var init1 = new Order {  };
              var init2 = new Order { Id = 1,  };
              var init3 = new Order { Id = 1, Ti };
              Order init5 = new() {  };
              Order init6 = new() { Title = "hi" };
          }
      }
    `;
    const p23Doc = openDoc('file:///Pass23.cs', p23Src);
    idx.set(p23Doc.info);
    const svc = new Service(idx);

    // 1. Untyped lambda parameter inference across chained LINQ, SelectMany, anonymous projections, List<T>, Func, Action, custom delegates
    expect(svc.hover(p23Doc, p23Src.indexOf('o.Id > 0') + 2)?.markdown).toContain('Order.Id');
    expect(svc.hover(p23Doc, p23Src.indexOf('o.Title).Where') + 2)?.markdown).toContain('Order.Title');
    expect(svc.hover(p23Doc, p23Src.indexOf('t.Length > 0') + 2)?.markdown).toContain('String.Length');
    expect(svc.hover(p23Doc, p23Src.indexOf('l.Price > 0') + 2)?.markdown).toContain('Line.Price');
    expect(svc.hover(p23Doc, p23Src.indexOf('x.Title.Length') + 2)?.markdown).toContain('string Title');
    expect(svc.hover(p23Doc, p23Src.indexOf('x.Title.Length') + 8)?.markdown).toContain('String.Length');
    expect(svc.hover(p23Doc, p23Src.indexOf('o.Id == 1') + 2)?.markdown).toContain('Order.Id');
    expect(svc.hover(p23Doc, p23Src.indexOf('o.Id == 2') + 2)?.markdown).toContain('Order.Id');
    expect(svc.hover(p23Doc, p23Src.indexOf('ForEach(o => Console.WriteLine(o.Title') + 33)?.markdown).toContain('Order.Title');
    expect(svc.hover(p23Doc, p23Src.indexOf('WithCallback(o => Console.WriteLine(o.Title') + 38)?.markdown).toContain('Order.Title');
    expect(svc.hover(p23Doc, p23Src.indexOf('fn = o => o.Title') + 12)?.markdown).toContain('Order.Title');
    expect(svc.hover(p23Doc, p23Src.indexOf('fmt = (o, n) => o.Title') + 18)?.markdown).toContain('Order.Title');

    // 2. Live dot completion inside incomplete/unclosed LINQ lambda
    const typingSrc = p23Src.replace('var chained = orders.Where(o => o.Id > 0)', 'var chained = orders.Where(o => o.)');
    const typingDoc = openDoc('file:///Pass23Typing.cs', typingSrc);
    const dotPos = typingSrc.indexOf('Where(o => o.)') + 'Where(o => o.'.length;
    const dotLabels = svc.complete(typingDoc, dotPos).map((c) => c.label);
    expect(dotLabels).toContain('Id');
    expect(dotLabels).toContain('Title');

    // 3. Implicitly typed array `new[] { firstOrder }` and overload-aware call inference `Get()` vs `Get(42)`
    expect(svc.hover(p23Doc, p23Src.indexOf('arr[0].Title') + 7)?.markdown).toContain('Order.Title');
    expect(svc.hover(p23Doc, p23Src.indexOf('var s1 = Get()') + 4)?.markdown).toContain('(local variable) string s1');
    expect(svc.hover(p23Doc, p23Src.indexOf('var o1 = Get(42)') + 4)?.markdown).toContain('(local variable) Order o1');

    // 4. Object initializer property completion (`new Order { | }`, remaining props, target-typed `new() { | }`, and RHS guard)
    const initComps = (needle: string, delta: number) =>
      svc.complete(p23Doc, p23Src.indexOf(needle) + delta)
        .filter((c) => c.sortText?.startsWith('0_'))
        .map((c) => c.insertText);
    expect(initComps('new Order {  }', 'new Order { '.length)).toEqual(['Id = ', 'Title = ', 'Lines = ']);
    expect(initComps('new Order { Id = 1,  }', 'new Order { Id = 1, '.length)).toEqual(['Title = ', 'Lines = ']);
    expect(initComps('new Order { Id = 1, Ti }', 'new Order { Id = 1, Ti'.length)).toEqual(['Title = ']);
    expect(initComps('Order init5 = new() {  }', 'Order init5 = new() { '.length)).toEqual(['Id = ', 'Title = ', 'Lines = ']);
    expect(svc.hover(p23Doc, p23Src.indexOf('new() { Title = "hi" }') + 8)?.markdown).toContain('Order.Title');

    const rhsSrc = 'namespace Pass23; public class T { void M() { var x = new Order { Id =  }; } }';
    const rhsDoc = openDoc('file:///Pass23Rhs.cs', rhsSrc);
    const rhsComps = svc.complete(rhsDoc, rhsSrc.indexOf('Id = ') + 'Id = '.length).filter((c) => c.sortText?.startsWith('0_'));
    expect(rhsComps).toEqual([]);
  });

  it('handles Pass 24 bug fixes, Razor @code outline, Smart Select, folding, MSBuild/TRX, and code action upgrades', () => {
    const idx = new Index();
    const authDoc = openDoc('file:///Auth.cs', 'namespace Demo.Auth;\npublic class AuthorizeAttribute : System.Attribute {}\n');
    idx.set(authDoc.info);

    // 1. Top-level C# 14 `extension(...)` block has zero false static-class instance-member compile errors
    const extDoc = openDoc('file:///Ext14.cs', 'namespace Pass24;\nextension(string s)\n{\n    public int WordCount() => s.Length;\n    public bool IsBlank => s.Length == 0;\n}\n');
    expect(extDoc.errors).toEqual([]);
    expect(compileErrors(extDoc.ast)).toEqual([]);

    // 2. Code actions: nested type guard, pattern-var invert-if guard, attribute auto-using, inherited generic interface,
    //    property expression-body, switch-expression enum arms, collection extraction, and header-safe addUsingEdit
    const p24Src = `// Copyright (c) 2026
#nullable enable

namespace Pass24;

public enum Status { Pending, Active, Closed }
public interface IReadRepo<T> { T Find(int id); }
public interface IRepo<T> : IReadRepo<T> { void Save(T item); }
public record Order(int Id, string Title);

public class OrderRepo : IRepo<Order>
{
}

[Authorize]
public class Outer
{
    private int _count;
    public int Count
    {
        get { return _count; }
    }

    public class NestedDetail { }

    public string Describe(object? x, Status st)
    {
        if (x is Order o)
        {
            return o.Title;
        }
        else
        {
            return "";
        }
        var label = st switch
        {
            Status.Pending => "p"
        };
        int[] nums = [1, 2, 3];
        return label + nums.Length;
    }
}
`;
    const p24Doc = openDoc('file:///Outer.cs', p24Src);
    expect(p24Doc.errors).toEqual([]);
    idx.set(p24Doc.info);
    const svc = new Service(idx);

    // Nested type must NOT offer `Move type to NestedDetail.cs` or `Rename type to 'Outer'` (CS0542)
    const nestedOff = p24Src.indexOf('class NestedDetail') + 6;
    const nestedActs = codeActions(p24Doc, { start: nestedOff, end: nestedOff }, svc);
    expect(nestedActs.some((a) => a.title.startsWith('Move type to'))).toBe(false);
    expect(nestedActs.some((a) => a.title.startsWith('Rename type to'))).toBe(false);

    // `if (x is Order o)` must NOT offer `Invert 'if' statement`
    const ifOff = p24Src.indexOf('if (x is Order o)');
    expect(codeActions(p24Doc, { start: ifOff, end: ifOff }, svc).some((a) => a.title === "Invert 'if' statement")).toBe(false);

    // `[Authorize]` offers `using Demo.Auth;` AND inserts it AFTER `// Copyright` + `#nullable enable`
    const authOff = p24Src.indexOf('[Authorize]') + 2;
    const authUsingAct = codeActions(p24Doc, { start: authOff, end: authOff }, svc).find((a) => a.title === 'using Demo.Auth;');
    expect(authUsingAct).toBeDefined();
    const afterAuthUsing = p24Src.slice(0, authUsingAct!.edits[0].span.start) + authUsingAct!.edits[0].newText + p24Src.slice(authUsingAct!.edits[0].span.end);
    expect(afterAuthUsing).toContain('// Copyright (c) 2026\n#nullable enable\n\nusing Demo.Auth;\n\nnamespace Pass24;');

    // `addUsingEdit` does not insert between `///` XML doc and a top-level class
    const docHeader = openDoc('file:///DocHeader.cs', '/// <summary>Doc</summary>\npublic class A {}\n');
    const docEdit = addUsingEdit(docHeader, 'Demo.Auth');
    expect(docEdit?.span.start).toBe(0);

    // `pasteUsingEdits` resolves `[Authorize]` attribute short name
    const fromAuth = openDoc('file:///FromAuth.cs', 'using Demo.Auth;\nnamespace A;\n[Authorize]\npublic class Src {}\n');
    const toAuth = openDoc('file:///ToAuth.cs', 'namespace B;\npublic class Dst {}\n');
    expect(pasteUsingEdits(fromAuth, '[Authorize]', toAuth, svc)[0]?.newText).toContain('using Demo.Auth;');

    // Inherited generic interface `OrderRepo : IRepo<Order>` substitutes `T -> Order` for `IReadRepo<T>.Find` too
    const repoOff = p24Src.indexOf('class OrderRepo') + 6;
    const implAct = codeActions(p24Doc, { start: repoOff, end: repoOff }, svc, ['unimplemented-interface']).find((a) => a.title === 'Implement interface members');
    expect(implAct?.edits[0].newText).toContain('public Order Find(int id)');
    expect(implAct?.edits[0].newText).toContain('public void Save(Order item)');

    // Single-getter block property -> expression body
    const countOff = p24Src.indexOf('public int Count') + 11;
    const exprPropAct = codeActions(p24Doc, { start: countOff, end: countOff }, svc).find((a) => a.title === 'Use expression body for property');
    expect(exprPropAct?.edits[0].newText).toBe('=> _count;');

    // `switch` expression missing enum arms adds missing comma + arms
    const swExprOff = p24Src.indexOf('st switch');
    const armsAct = codeActions(p24Doc, { start: swExprOff, end: swExprOff }, svc).find((a) => a.title === 'Add missing enum arms (2)');
    expect(armsAct).toBeDefined();
    expect(armsAct!.edits.map((e) => e.newText).join('')).toContain('Status.Active =>');
    expect(armsAct!.edits.map((e) => e.newText).join('')).toContain('Status.Closed =>');

    // `Extract local variable` works on C# 12 collection expressions `[1, 2, 3]`
    const colStart = p24Src.indexOf('[1, 2, 3]');
    expect(codeActions(p24Doc, { start: colStart, end: colStart + '[1, 2, 3]'.length }, svc).some((a) => a.title === 'Extract local variable')).toBe(true);

    // 3. Razor: skip escaped `@@code`, handle `@$"` verbatim interpolated string, and extract C# `@code` outline members
    const razorSrc = [
      '@page "/counter"',
      '<p>Literal @@code { not a block }</p>',
      '@code {',
      '    private string _path = @$"C:\\temp\\{1}\\";',
      '    public int Count { get; set; }',
      '    public void Increment(int step) { Count += step; }',
      '}',
    ].join('\n');
    const rDoc = parseRazor(razorSrc);
    expect(rDoc.codeBlocks.length).toBe(1);
    const rMembers = extractRazorCodeMembers(razorSrc, rDoc.codeBlocks[0]);
    expect(rMembers.map((m) => m.name)).toEqual(['_path', 'Count', 'Increment']);
    expect(razorSrc.slice(rMembers[2].nameSpan.start, rMembers[2].nameSpan.end)).toBe('Increment');

    // 4. Folding ranges (namespace usings, SwitchExpr, multiline New/Collection) & Smart Select token-first span
    const foldSrc = 'namespace App\n{\n    using System;\n    using System.Linq;\n    class C\n    {\n        void M(int x)\n        {\n            var s = x switch\n            {\n                1 => "a",\n                _ => "b"\n            };\n        }\n    }\n}\n';
    const foldDoc = openDoc('file:///Fold24.cs', foldSrc);
    const folds24 = foldingRanges(foldDoc);
    expect(folds24.some((f) => f.kind === 'imports')).toBe(true);
    expect(folds24.some((f) => f.startLine === 8 && f.endLine === 12)).toBe(true);
    const sel = selectionRanges(p24Doc, p24Src.indexOf('Describe') + 2);
    expect(p24Src.slice(sel[0].start, sel[0].end)).toBe('Describe');
    expect(sel.length).toBeGreaterThan(2);

    // 5. Formatter `braces: 'kr'` does not merge standalone `{ ... }` block onto a preceding `}`
    const krSrc = 'class K\n{\n    void M(bool a)\n    {\n        if (a) { }\n        {\n            int x = 1;\n        }\n    }\n}\n';
    const krOut = formatCSharp(krSrc, { tabSize: 4, insertSpaces: true, braces: 'kr' });
    expect(krOut).toBeDefined();
    expect(krOut).not.toContain('{ } {');

    // 6. MSBuild 4-part endLine/endColumn, quoted command splitting, and TRX `<StackTrace>` + decimal entities
    const msb4 = parseMsBuildOutput('App.cs(10,5,10,12): warning CA1822: Mark static [App.csproj]');
    expect(msb4[0]).toMatchObject({ line: 9, column: 4, endLine: 9, endColumn: 11 });
    expect(splitCommandArgs('"C:\\Program Files\\dotnet\\dotnet.exe" test --filter "Name=A B"')).toEqual([
      'C:\\Program Files\\dotnet\\dotnet.exe', 'test', '--filter', 'Name=A B',
    ]);
    const trx = parseTrx('<TestRun><Results><UnitTestResult testName="App.T.Fail" outcome="Failed" duration="00:00:00.015"><Output><ErrorInfo><Message>Don&#39;t fail</Message><StackTrace>at App.T.Fail() line 12&#10;at Main()</StackTrace></ErrorInfo></Output></UnitTestResult></Results></TestRun>');
    expect(trx[0]?.message).toContain("Don't fail");
    expect(trx[0]?.message).toContain('at App.T.Fail() line 12');
  });

  it('detects runnable projects, entry points, SDK TFMs, and generates loose-file runner csproj XML', () => {
    const exeProj = parseCsProj('<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net9.0</TargetFramework><AssemblyName>MyCli</AssemblyName></PropertyGroup></Project>', 'file:///Cli.csproj', 'Cli.csproj');
    const webProj = parseCsProj('<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>', 'file:///Api.csproj', 'Api.csproj');
    const libProj = parseCsProj('<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>', 'file:///Core.csproj', 'Core.csproj');
    const testProj = parseCsProj('<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net9.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>', 'file:///Tests.csproj', 'Tests.csproj');

    expect(exeProj.assemblyName).toBe('MyCli');
    expect(isRunnableProject(exeProj)).toBe(true);
    expect(isRunnableProject(webProj)).toBe(true);
    expect(isRunnableProject(libProj)).toBe(false);
    expect(isTestProject(testProj)).toBe(true);
    expect(isRunnableProject(testProj)).toBe(false);

    expect(parseDotnetMajorVersion('10.0.100-preview.2')).toBe(10);
    expect(defaultTfmForSdk('9.0.201')).toBe('net9.0');
    expect(defaultTfmForSdk('8.0.404')).toBe('net8.0');
    expect(defaultTfmForSdk(undefined)).toBe('net8.0');

    const looseXml = looseFileCsprojXml(
      'C:\\Code\\R&D\\Script.cs',
      'net9.0',
      '#:sdk Microsoft.NET.Sdk.Web\n#:package Humanizer@2.14.1\nConsole.WriteLine("hi");\n',
    );
    expect(looseXml).toContain('<Project Sdk="Microsoft.NET.Sdk.Web">');
    expect(looseXml).toContain('<TargetFramework>net9.0</TargetFramework>');
    expect(looseXml).toContain('<Compile Include="C:\\Code\\R&amp;D\\Script.cs" />');
    expect(looseXml).toContain('<PackageReference Include="Humanizer" Version="2.14.1" />');

    const classicMain = openDoc('file:///Main.cs', 'namespace App; class Program { static async Task<int> Main(string[] args) => 0; }');
    const mainEp = entryPointSpan(classicMain);
    expect(mainEp).toBeDefined();
    expect(classicMain.src.slice(mainEp!.start, mainEp!.end)).toBe('Main');

    const topLevel = openDoc('file:///Program.cs', 'using System;\nConsole.WriteLine("hello");\n');
    const topEp = entryPointSpan(topLevel);
    expect(topEp?.start).toBe(topLevel.src.indexOf('Console.WriteLine'));

    const libDoc = openDoc('file:///Model.cs', 'namespace App; public class Model { public void Main() {} }');
    expect(entryPointSpan(libDoc)).toBeUndefined();
  });

  it('discovers multiple .NET SDKs, probes standard paths, and reads/writes global.json safely', () => {
    const sdks = parseDotnetListSdks([
      '8.0.404 [C:\\Program Files\\dotnet\\sdk]',
      '9.0.200 [C:\\Program Files\\dotnet\\sdk]',
      '10.0.100-preview.2 [C:\\Users\\dev\\.dotnet\\sdk]',
      '9.0.200 [C:\\Program Files\\dotnet\\sdk]', // duplicate deduped
    ].join('\n'));
    expect(sdks).toEqual([
      { version: '8.0.404', major: 8, sdkDir: 'C:\\Program Files\\dotnet\\sdk' },
      { version: '9.0.200', major: 9, sdkDir: 'C:\\Program Files\\dotnet\\sdk' },
      { version: '10.0.100-preview.2', major: 10, sdkDir: 'C:\\Users\\dev\\.dotnet\\sdk' },
    ]);

    const gj = parseGlobalJson('// pin sdk\n{\n  /* block */\n  "sdk": { "version": "9.0.200", "rollForward": "latestMinor", },\n}\n');
    expect(gj).toEqual({ version: '9.0.200', rollForward: 'latestMinor' });

    const created = updateGlobalJson(undefined, '9.0.200');
    expect(JSON.parse(created)).toEqual({ sdk: { version: '9.0.200', rollForward: 'latestFeature' } });

    const updated = updateGlobalJson('{ "msbuild-sdks": { "Foo": "1.0" }, "sdk": { "version": "8.0.404", "rollForward": "latestMinor" } }', '10.0.100');
    expect(JSON.parse(updated)).toEqual({
      'msbuild-sdks': { Foo: '1.0' },
      sdk: { version: '10.0.100', rollForward: 'latestMinor' },
    });

    const cleared = updateGlobalJson('{ "msbuild-sdks": { "Foo": "1.0" }, "sdk": { "version": "9.0.200" } }', undefined);
    expect(JSON.parse(cleared)).toEqual({ 'msbuild-sdks': { Foo: '1.0' } });

    const winCands = standardDotnetCandidates('win32', {
      DOTNET_ROOT: 'C:\\Users\\dev\\.dotnet',
      PATH: 'C:\\Program Files\\dotnet;C:\\Windows\\System32',
      ProgramFiles: 'C:\\Program Files',
    }, 'C:\\Users\\dev');
    expect(winCands[0]).toBe('C:\\Users\\dev\\.dotnet\\dotnet.exe');
    expect(winCands).toContain('C:\\Program Files\\dotnet\\dotnet.exe');
    expect(winCands.filter((p) => p.toLowerCase() === 'c:\\program files\\dotnet\\dotnet.exe').length).toBe(1);

    const macCands = standardDotnetCandidates('darwin', { PATH: '/usr/bin' }, '/Users/dev');
    expect(macCands).toContain('/usr/local/share/dotnet/dotnet');
    expect(macCands).toContain('/opt/homebrew/bin/dotnet');
    expect(macCands).toContain('/Users/dev/.dotnet/dotnet');

    const linuxCands = standardDotnetCandidates('linux', { PATH: '/usr/bin' }, '/home/dev');
    expect(linuxCands).toContain('/usr/share/dotnet/dotnet');
    expect(linuxCands).toContain('/snap/dotnet-sdk/current/dotnet');
    expect(linuxCands).toContain('/home/dev/.dotnet/dotnet');
  });

  it('processes a ~1.5 MB generated C# file end-to-end under 1 second (no quadratic walks)', () => {
    const lines: string[] = ['namespace Generated;', 'public class BigModel {'];
    for (let i = 0; i < 12000; i++) {
      lines.push(`    public int Field${i} { get; set; } = ${i};`);
      lines.push(`    public int Get${i}() { var v = Field${i}; return v + ${i}; }`);
    }
    lines.push('}');
    const bigSrc = lines.join('\n');
    expect(bigSrc.length).toBeGreaterThan(1_200_000);

    const t0 = performance.now();
    const index = new Index();
    const doc = openDoc('file:///BigModel.cs', bigSrc);
    index.set(doc.info);
    const svc = new Service(index);
    checkDoc(doc, svc, { problems: true });
    svc.hover(doc, bigSrc.indexOf('Field5000'));
    svc.highlights(doc, bigSrc.indexOf('var v = Field5000') + 4);
    svc.inlayHints(doc, { parameterNames: 'literals', varTypes: true, returnTypes: true }, { start: 0, end: 4000 });
    const lenses = svc.codeLenses(doc, { references: true, implementations: true, overrides: true }, () => [doc]);
    const elapsedMs = performance.now() - t0;

    expect(doc.errors).toEqual([]);
    expect(lenses.length).toBe(24001);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('guards against stack overflows on deeply nested C# syntax, preprocessor directives, and long expression chains', () => {
    const N = 1500;
    const cases = [
      // Deeply nested generics, tuple types, ref prefixes, casts
      `public class T { public ${'A<'.repeat(N)}int${'>'.repeat(N)} X; }`,
      `public class T { public ${'('.repeat(N)}int${')'.repeat(N)} X; }`,
      `public class T { public ${'ref '.repeat(N)}int X; }`,
      // Deeply nested namespaces, classes, C# 14 extension blocks
      `${'namespace N { '.repeat(N)}public class Leaf {}${' }'.repeat(N)}`,
      `${'public class C { '.repeat(N)}int x;${' }'.repeat(N)}`,
      `public static class E { ${'extension(int x) { '.repeat(N)}int M() => 1;${' }'.repeat(N)} }`,
      // Right-recursive expressions: assignments, null-coalescing, unary, casts, LINQ queries
      `public class T { void M(int a) { ${'a = '.repeat(N)}1; } }`,
      `public class T { void M(object? a) { var x = ${'a ?? '.repeat(N)}a; } }`,
      `public class T { void M(bool a) { var x = ${'!'.repeat(N)}a; } }`,
      `public class T { void M(object a) { var x = ${'(int)'.repeat(N)}a; } }`,
      `public class T { void M(int[] xs) { var x = ${'from y in '.repeat(400)}xs select y; } }`,
    ];
    for (const src of cases) {
      expect(() => parse(src)).not.toThrow();
    }

    // Deeply nested preprocessor `#if` expressions
    expect(evalPreprocessorExpr(`${'('.repeat(N)}DEBUG${')'.repeat(N)}`, new Set(['DEBUG']))).toBe(false);
    expect(evalPreprocessorExpr(`${'!'.repeat(N)}DEBUG`, new Set(['DEBUG']))).toBe(false);
    expect(evalPreprocessorExpr('((DEBUG && !RELEASE))', new Set(['DEBUG']))).toBe(true);

    // 5,000-term left-leaning string concatenation and member chain (iterative AST build -> must not overflow in Service or checkDoc)
    const longConcat = `public class BigExpr { public void M() { var s = ${Array(5000).fill('"x"').join(' + ')}; } }`;
    const longMember = `public class BigMem { public void M(dynamic a) { var eq = a${'.b'.repeat(4000)} == a${'.b'.repeat(4000)}; } }`;
    const idx = new Index();
    const concatDoc = openDoc('file:///BigExpr.cs', longConcat);
    const memDoc = openDoc('file:///BigMem.cs', longMember);
    idx.set(concatDoc.info);
    idx.set(memDoc.info);
    const svc = new Service(idx);
    expect(svc.hover(concatDoc, concatDoc.src.indexOf('var s') + 4)?.markdown).toContain('string s');
    expect(() => checkDoc(memDoc, svc, { problems: true })).not.toThrow();
  });

  it('prevents exponential generic substitution blowup, glob ReDoS, malformed Speedscope crashes, and stale index leaks', () => {
    // 1. Exponential doubling generic base chain (`C0<T> : C1<Pair<T, T>>`, ..., `C28<T> : C29<Pair<T, T>>`)
    const chainLines = ['public class Pair<A, B> {}', 'public class C29<T> { public T Val => default!; }'];
    for (let i = 28; i >= 0; i--) {
      chainLines.push(`public class C${i}<T> : C${i + 1}<Pair<T, T>> {}`);
    }
    chainLines.push('public class Use { void M(C0<int> c) { var v = c.Val; } }');
    const chainDoc = openDoc('file:///Chain.cs', chainLines.join('\n'));
    const idx = new Index();
    idx.set(chainDoc.info);
    const svc = new Service(idx);
    const vHover = svc.hover(chainDoc, chainDoc.src.indexOf('var v') + 4);
    expect((vHover?.markdown.length ?? 0)).toBeLessThan(2048);

    // 2. Linear-time `compileGlob`: resists ReDoS and preserves standard exclude semantics
    const evilGlob = compileGlob('**/a/**/b/**/c/**/d/**/e/**/f/**');
    const deepPath = `${'a/b/c/d/e/'.repeat(12)}miss.cs`;
    const t0 = performance.now();
    expect(evilGlob(deepPath)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
    const standard = ['**/bin/**', '**/obj/**', '**/*.{g,Designer}.cs'].map(compileGlob);
    expect(matchesAny('C:\\repo\\App\\bin\\Debug\\App.cs', standard)).toBe(true);
    expect(matchesAny('/repo/Form1.Designer.cs', standard)).toBe(true);
    expect(matchesAny('/repo/Src/App.cs', standard)).toBe(false);

    // 3. Linear-time NuGet XML parser on malformed unclosed tags + valid entries
    const tNuget = performance.now();
    const unclosed = '<doc><members>' + '<member name="T:Broken.Type">'.repeat(4000) + '</members></doc>';
    expect(parseNugetXml(unclosed, 'file:///broken.xml').symbols).toEqual([]);
    expect(performance.now() - tNuget).toBeLessThan(100);

    // 4. Malformed Speedscope JSON never throws TypeError
    const badSpeedscope = JSON.stringify({
      shared: { frames: [null, { name: 42, line: 'oops' }] },
      profiles: [
        { type: 'sampled', samples: [null, 123, [0, 'bad', 1]], weights: [1, 2, 3] },
      ],
    });
    expect(() => parseSpeedscope(badSpeedscope)).not.toThrow();
    const badEvented = JSON.stringify({
      shared: { frames: [{ name: 'Ok' }] },
      profiles: [{ type: 'evented', events: [null, 'bad', { type: 'O', frame: null, at: 1 }, { type: 'C', frame: 0, at: 5 }] }],
    });
    expect(() => parseSpeedscope(badEvented)).not.toThrow();

    // 5. Project implicit global usings are cleaned up when `.csproj` is deleted, and `Index.clear()` empties all state
    const projIdx = new Index();
    const proj = parseCsProj(
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>',
      'file:///App.csproj',
      'App.csproj',
    );
    projIdx.setProject(proj);
    expect(projIdx.globalUsings.has('System.Linq')).toBe(true);
    projIdx.deleteProject('file:///App.csproj');
    expect(projIdx.globalUsings.has('System.Linq')).toBe(false);
    projIdx.set(chainDoc.info);
    expect(projIdx.symbolCount).toBeGreaterThan(0);
    projIdx.clear();
    expect(projIdx.files.size).toBe(0);
    expect(projIdx.symbolCount).toBe(0);

    // 6. Streaming `referencesInDoc` + `prepareRenameTarget` match full `references`/`rename`
    const aDoc = openDoc('file:///A.cs', 'namespace Demo; public class Widget { public void Ping() {} }');
    const bDoc = openDoc('file:///B.cs', 'namespace Demo; public class Caller { void Go(Widget w) { w.Ping(); } }');
    const refIdx = new Index();
    refIdx.set(aDoc.info);
    refIdx.set(bDoc.info);
    const refSvc = new Service(refIdx);
    const pingOff = aDoc.src.indexOf('Ping');
    const target = refSvc.prepareRenameTarget(aDoc, pingOff, 'Pong');
    expect(target?.kind).toBe('sym');
    if (target?.kind === 'sym') {
      const seen = new Set<string>();
      const streamed = [
        ...refSvc.referencesInDoc(target.sym, aDoc, true, target.allowedContainers, seen),
        ...refSvc.referencesInDoc(target.sym, bDoc, true, target.allowedContainers, seen),
      ];
      expect(streamed.length).toBe(2);
    }
  });

  it('guards against O(N^2) lexer/formatter/razor/parser lookahead freezes, formatter indent OOM, and unclosed XML backtracking', () => {
    // 1. O(N^2) `$`-run resistance across lexer (top-level + interpolated holes), formatter, and Razor
    const tDollar = performance.now();
    const dollarRun = '$'.repeat(20_000);
    expect(lex(dollarRun).tokens.length).toBe(20_001);
    expect(lex(`var s = $" { ${dollarRun} } ";`).tokens.some((t) => t.kind === 'string')).toBe(true);
    expect(lex(`var s = $""" { ${dollarRun} } """;`).tokens.some((t) => t.kind === 'string')).toBe(true);
    // Preserve valid `$@"` right after stray `$@`
    const tricky = lex('$@$@"hi"');
    expect(tricky.tokens.some((t) => t.kind === 'string' && t.text === '$@"hi"')).toBe(true);
    const fmtDollar = formatCSharp(`var x = 1; // ${dollarRun}\n`, { tabSize: 4, insertSpaces: true, braces: 'allman' });
    expect(fmtDollar === undefined || typeof fmtDollar === 'string').toBe(true);
    const razorDollar = parseRazor(`@code {\n  // ${dollarRun}\n  ${dollarRun}\n}`);
    expect(razorDollar.codeBlocks.length).toBe(1);
    expect(performance.now() - tDollar).toBeLessThan(500);

    // 2. Formatter indentation depth cap prevents multi-GB string allocation on unclosed `{` runs
    const deepBraces = `${'{\n'.repeat(2000)}int x = 1;\n${'}\n'.repeat(2000)}`;
    const preParsed = { errors: [], tokens: lex(deepBraces).tokens };
    const formatted = formatCSharp(deepBraces, { tabSize: 4, insertSpaces: true, braces: 'keep' }, undefined, preParsed);
    if (formatted) {
      const targetLine = formatted.split('\n').find((l) => l.includes('int x = 1;')) ?? '';
      const leadingSpaces = targetLine.length - targetLine.trimStart().length;
      expect(leadingSpaces).toBeLessThanOrEqual(64 * 4);
    }

    // 3. Round 2 parser stack-safety (top-level C# 14 extensions, nested switch-expr `when` clauses) + quadratic lookahead resistance
    const tParse = performance.now();
    expect(() => parse(`${'extension(int x) { '.repeat(1500)}int M() => 1;${' }'.repeat(1500)}`)).not.toThrow();
    expect(() => parse(`public class T { int M(int x) => ${'x switch { _ when '.repeat(600)}x > 0 => 1${' }'.repeat(600)}; }`)).not.toThrow();
    expect(() => parse('[]'.repeat(3000))).not.toThrow();
    expect(() => parse(`public class T { void M() { ${'[]'.repeat(3000)} } }`)).not.toThrow();
    expect(() => parse(`public class T { void M() { ${'static '.repeat(3000)}int x = 1; } }`)).not.toThrow();
    expect(() => parse(`public class T { void M() { var x = ${'('.repeat(120)}${'a.'.repeat(1500)}b${')'.repeat(120)}; } }`)).not.toThrow();
    expect(() => parse(`using ${'a.'.repeat(3000)}b`)).not.toThrow();
    expect(performance.now() - tParse).toBeLessThan(1500);

    // 4. Linear-time XML scanners on unclosed tags in TRX, Cobertura, `.csproj`, and `Directory.Build.props`
    const tXml = performance.now();
    expect(parseTrx('<TestRun>' + '<UnitTestResult testName="T" outcome="Passed">'.repeat(4000)).length).toBe(0);
    expect(parseCobertura('<coverage>' + '<class filename="A.cs">'.repeat(4000)).size).toBe(0);
    expect(parseBuildProps('<Project>' + '<PropertyGroup>'.repeat(4000)).defineConstants).toEqual([]);
    expect(parseCsProj('<Project>' + '<PackageReference Include="Pkg">'.repeat(4000), 'file:///A.csproj', 'A.csproj').packages).toEqual([]);
    expect(performance.now() - tXml).toBeLessThan(200);

    // 5. Deduplicated `Index.delete(uri)` and cached `highlights()` preserve sibling block scoping
    const hlSrc = [
      'public class C {',
      '  void M() {',
      '    { int v = 1; ' + 'v = v + 1; '.repeat(150) + '}',
      '    { int v = 2; var y = v; }',
      '  }',
      '}',
    ].join('\n');
    const hlDoc = openDoc('file:///Hl.cs', hlSrc);
    const hlIdx = new Index();
    hlIdx.set(hlDoc.info);
    const hlSvc = new Service(hlIdx);
    const tHl = performance.now();
    const firstBlockHits = hlSvc.highlights(hlDoc, hlSrc.indexOf('int v = 1') + 4);
    const secondBlockHits = hlSvc.highlights(hlDoc, hlSrc.indexOf('int v = 2') + 4);
    expect(performance.now() - tHl).toBeLessThan(200);
    expect(firstBlockHits.length).toBe(301);
    expect(secondBlockHits.length).toBe(2);
    hlIdx.delete('file:///Hl.cs');
    expect(hlIdx.byShortAll('C')).toEqual([]);
    expect(hlIdx.byShortAll('M')).toEqual([]);
  });

  it('guards against out-of-bounds offset hangs, O(N^2) XML doc/preprocessor/Cobertura scans, and IPC payload explosions', () => {
    // 1. Out-of-bounds offset on empty skipped oversized doc never hits RegExp.test(undefined) loops
    const emptyDoc = openDoc('file:///Huge.cs', '');
    const emptyIdx = new Index();
    const emptySvc = new Service(emptyIdx);
    const tOob = performance.now();
    expect(emptySvc.complete(emptyDoc, 3_000_000).length).toBeGreaterThanOrEqual(0);
    expect(emptySvc.hover(emptyDoc, 3_000_000)).toBeUndefined();
    expect(emptySvc.highlights(emptyDoc, 3_000_000)).toEqual([]);
    expect(emptySvc.signatureHelp(emptyDoc, 3_000_000)).toBeUndefined();
    expect(codeActions(emptyDoc, { start: 2_900_000, end: 3_000_000 }, emptySvc)).toEqual([]);
    expect(performance.now() - tOob).toBeLessThan(50);

    // 2. Linear-time XML doc parser with size/count caps and faithful inline Markdown formatting
    const validXml = parseXmlDoc(
      '<summary>Creates <see cref="T:App.List{int}"/> for <paramref name="x"/> using <c>foo &amp; bar</c> and <see href="https://example.com">docs</see>.</summary>'
      + '<param name="x">Input <see langword="null"/> value.</param>'
      + '<exception cref="T:System.ArgumentException">Bad arg.</exception>',
    );
    expect(validXml.summary).toBe('Creates `App.List<int>` for `x` using `foo & bar` and [docs](https://example.com).');
    expect(validXml.params.get('x')).toBe('Input `null` value.');
    expect(validXml.exceptions).toEqual([{ type: 'System.ArgumentException', desc: 'Bad arg.' }]);

    const tDoc = performance.now();
    const evilXml = '<summary>' + '<c>'.repeat(4000) + '<see cref="X">'.repeat(4000) + '<code>'.repeat(4000) + '</summary>'
      + '<param name="p">'.repeat(4000);
    expect(() => parseXmlDoc(evilXml)).not.toThrow();
    const mediumEvil = '<summary>' + '<c>'.repeat(1000) + '<see cref="X">'.repeat(500) + '<code>'.repeat(1000) + 'a'.repeat(5000) + '</summary>';
    const parsedMedium = parseXmlDoc(mediumEvil);
    expect(parsedMedium.summary).toBeDefined();
    expect((parsedMedium.summary ?? '').length).toBeLessThanOrEqual(2051);
    const manyParams = Array.from({ length: 120 }, (_, i) => `<param name="p${i}">val</param>`).join('');
    expect(parseXmlDoc(manyParams).params.size).toBe(64);
    const giantGapSrc = `/// <summary>Hi</summary>\n${' '.repeat(200_000)}public class A {}`;
    const giantLex = lex(giantGapSrc);
    expect(docCommentBefore(giantLex.comments, giantGapSrc, giantGapSrc.indexOf('public'))?.summary).toBe('Hi');
    expect(performance.now() - tDoc).toBeLessThan(200);

    // 3. Linear-time preprocessor unclosed block comments and attribute-order-independent Cobertura coverage
    const tPp = performance.now();
    expect(evalPreprocessorExpr('A ' + '/* '.repeat(5000), new Set(['A']))).toBe(true);
    expect(evalPreprocessorExpr('A && ' + '/* '.repeat(5000), new Set(['A']))).toBe(false);
    const cobXml = '<coverage><class filename="A.cs"><line hits="3" number="12"/><line number="15" hits="0"/>'
      + '<line number="1" '.repeat(4000) + '</class></coverage>';
    expect(parseCobertura(cobXml).get('A.cs')).toEqual([12]);
    expect(performance.now() - tPp).toBeLessThan(200);

    // 4. Completion 500-item cap, InlayHints 500-item cap, and bounded top-200 workspaceSymbols
    const bigMembers = Array.from({ length: 800 }, (_, i) => `public int Prop${i} { get; set; }`).join('\n');
    const bigVars = Array.from({ length: 700 }, (_, i) => `var v${i} = ${i};`).join('\n');
    const bigSrc = `namespace Big;\npublic class Giant {\n${bigMembers}\npublic void Run() {\n${bigVars}\nthis.\n}\n}`;
    const bigDoc = openDoc('file:///Giant.cs', bigSrc);
    const bigIdx = new Index();
    bigIdx.set(bigDoc.info);
    const bigSvc = new Service(bigIdx);
    const dotOff = bigSrc.indexOf('this.') + 'this.'.length;
    const comp = bigSvc.complete(bigDoc, dotOff);
    expect(comp.length).toBeLessThanOrEqual(520);
    expect(comp.filter((c) => c.kind === 'property').length).toBeLessThanOrEqual(500);
    const hints = bigSvc.inlayHints(bigDoc, { parameterNames: 'none', varTypes: true, returnTypes: false });
    expect(hints.length).toBe(500);

    const manyClasses = Array.from({ length: 2500 }, (_, i) => `public class Sym${i} { }`).join('\n') + '\npublic class Sym { }';
    const wsDoc = openDoc('file:///Many.cs', `namespace Many;\n${manyClasses}`);
    bigIdx.set(wsDoc.info);
    const tWs = performance.now();
    const wsHits = bigSvc.workspaceSymbols('sym');
    expect(performance.now() - tWs).toBeLessThan(150);
    expect(wsHits.length).toBe(200);
    expect(wsHits[0].name).toBe('Sym');
  });

  it('guards against TFM/property OOM bombs, quadratic obsolete/csproj/baseTypeName scans, unbounded stub candidates, and bad formatter/profile inputs', () => {
    // 1. Extreme TFM version never loops billions of times
    const tTfm = performance.now();
    const hugeTfm = definesForTfm('net999999999.0');
    expect(hugeTfm.has('NET100_0_OR_GREATER')).toBe(true);
    expect(hugeTfm.size).toBeLessThan(120);
    expect(performance.now() - tTfm).toBeLessThan(50);

    // 2. Exponential MSBuild `$(Prop)` expansion and unclosed `<Project ` / `<Sdk ` tags stay bounded & linear
    const tProj = performance.now();
    const bombProps = parseBuildProps(
      `<Project><PropertyGroup><A>${'X'.repeat(3000)}</A><B>${'$(A)'.repeat(40)}</B><C>${'$(B)'.repeat(40)}</C><DefineConstants>$(C)</DefineConstants></PropertyGroup></Project>`,
    );
    expect(bombProps.defineConstants.length).toBeLessThanOrEqual(2);
    const evilCsproj = '<Project ' + '<Project '.repeat(4000) + '<Sdk '.repeat(4000);
    expect(parseCsProj(evilCsproj, 'file:///Evil.csproj', 'Evil.csproj').sdk).toBeUndefined();
    expect(parseSolution('<Solution>' + '<Project '.repeat(4000), true)).toEqual([]);
    expect(performance.now() - tProj).toBeLessThan(200);

    // 3. Linear `baseTypeName` and capped `Index.globalCandidates(undefined)`
    const tBase = performance.now();
    expect(baseTypeName('Foo' + '<a'.repeat(5000))).toBe('Foo' + '<a'.repeat(5000));
    expect(baseTypeName('List<int>?')).toBe('List');
    expect(baseTypeName('int[]')).toBe('int');
    expect(baseTypeName('List<int>[]')).toBe('List<int>');
    expect(performance.now() - tBase).toBeLessThan(50);

    const stubIdx = new Index();
    const stubSrc = `namespace Stubs;\n${Array.from({ length: 350 }, (_, i) => `public class StubType${i} {}`).join('\n')}`;
    stubIdx.set(openDoc('file:///Stubs.cs', stubSrc, true).info);
    expect(stubIdx.globalCandidates().length).toBe(250);

    // 4. Zero-allocation `wordFilter` + `mayMention`, clamped formatter `tabSize`, and sanitized Speedscope frame indices
    const wf = wordFilter('public class CaféWidget { int _count = 42; }');
    expect(mayMention(wf, 'CaféWidget')).toBe(true);
    expect(mayMention(wf, '_count')).toBe(true);
    expect(() => formatCSharp('class A\n{\nint x;\n}\n', { tabSize: -5, insertSpaces: true, braces: 'keep' })).not.toThrow();
    expect(() => formatCSharp('class A\n{\nint x;\n}\n', { tabSize: Number.NaN, insertSpaces: true, braces: 'keep' })).not.toThrow();
    const badFrames = parseSpeedscope(JSON.stringify({
      shared: { frames: [{ name: 'Ok' }] },
      profiles: [{ type: 'sampled', samples: [[-1, 1.5, 0]], weights: [10] }],
    }));
    expect(badFrames?.functions.map((f) => f.name)).toEqual(['Ok']);

    // 5. Cached block locals keep obsolete checking linear on large methods, and bounded speculative `out` parsing stays clean
    const obsLines = Array.from({ length: 250 }, () => 'OldMethod();').join('\n');
    const obsSrc = `using System;\npublic class Obs {\n[Obsolete("old")] public void OldMethod() {}\npublic void Run() {\n${obsLines}\n}\n}`;
    const obsDoc = openDoc('file:///Obs.cs', obsSrc);
    const obsIdx = new Index();
    obsIdx.set(obsDoc.info);
    const obsSvc = new Service(obsIdx);
    const tObs = performance.now();
    const obsProbs = checkDoc(obsDoc, obsSvc, { problems: true });
    expect(performance.now() - tObs).toBeLessThan(200);
    expect(obsProbs.filter((p) => p.code === 'obsolete').length).toBe(250);

    const outDoc = openDoc('file:///OutExpr.cs', `public class T { void M(dynamic a) { Foo(out ${'a.'.repeat(300)}b); } }`);
    expect(outDoc.errors).toEqual([]);
  });

  it('guards against exponential tuple/anonymous type OOMs, nested-block O(N^2) scope walks, oversized code actions, and 32 KB test filters', () => {
    // 1. Chained tuples and anonymous objects never double into multi-GB strings
    const tupleChain = Array.from({ length: 26 }, (_, i) => (i === 0 ? 'var t0 = (1, 1);' : `var t${i} = (t${i - 1}, t${i - 1});`)).join('\n');
    const anonChain = Array.from({ length: 26 }, (_, i) => (i === 0 ? 'var a0 = new { X = 1, Y = 1 };' : `var a${i} = new { X = a${i - 1}, Y = a${i - 1} };`)).join('\n');
    const oomSrc = `public class OomTest {\npublic void Run() {\n${tupleChain}\n${anonChain}\nvar done = t25;\n}\n}`;
    const oomDoc = openDoc('file:///OomTest.cs', oomSrc);
    const oomIdx = new Index();
    oomIdx.set(oomDoc.info);
    const oomSvc = new Service(oomIdx);
    const tOom = performance.now();
    const oomLocals = oomSvc.localsAt(oomDoc, oomSrc.indexOf('var done'));
    for (const loc of oomLocals.values()) {
      expect((loc.type ?? '').length).toBeLessThanOrEqual(512);
    }
    const oomHints = oomSvc.inlayHints(oomDoc, { parameterNames: 'none', varTypes: true, returnTypes: false });
    for (const h of oomHints) {
      expect(h.label.length).toBeLessThanOrEqual(520);
    }
    expect(performance.now() - tOom).toBeLessThan(150);

    // 2. Hierarchical ScopeLocalsCache stays linear across hundreds of sibling if-blocks and keeps if/else pattern narrowing exact
    const outerLocals = Array.from({ length: 150 }, (_, i) => `var v${i} = ${i};`).join('\n');
    const ifBlocks = Array.from({ length: 250 }, () => 'if (flag) { Target(); }').join('\n');
    const nestSrc = [
      'public class User { public string Name { get; set; } }',
      'public class Nest {',
      '  void Target() {}',
      '  public void Run(bool flag, object x) {',
      outerLocals,
      ifBlocks,
      '    if (x is User u) { var a = u.Name; } else { var b = u; }',
      '    if (x is User u3) _ = u3.Name;',
      '  }',
      '}',
    ].join('\n');
    const nestDoc = openDoc('file:///Nest.cs', nestSrc);
    const nestIdx = new Index();
    nestIdx.set(nestDoc.info);
    const nestSvc = new Service(nestIdx);
    const tNest = performance.now();
    const targetHits = nestSvc.highlights(nestDoc, nestSrc.indexOf('void Target') + 5);
    expect(targetHits.length).toBe(251);
    const nameHits = nestSvc.highlights(nestDoc, nestSrc.indexOf('string Name') + 7);
    expect(nameHits.length).toBe(3);
    const scopeCache = new Map();
    const elseU = nestSvc.resolve(nestDoc, nestSrc.indexOf('var b = u') + 8, scopeCache);
    expect(elseU?.local).toBeUndefined();
    const thenU = nestSvc.resolve(nestDoc, nestSrc.indexOf('u.Name'), scopeCache);
    expect(thenU?.local?.type).toBe('User');
    const bracelessU = nestSvc.resolve(nestDoc, nestSrc.indexOf('u3.Name'), scopeCache);
    expect(bracelessU?.local?.type).toBe('User');
    expect(performance.now() - tNest).toBeLessThan(250);

    // 3. Large-span code action guards skip >250 KB whole-file rewrites while keeping lightweight rename, and linear cref parsing
    const padBody = '    public int P() => 1;\n'.repeat(11_000);
    const bigActionSrc = `namespace BigNs\n{\n  public class BigType\n  {\n${padBody}  }\n}\n`;
    const bigActionDoc = openDoc('file:///OtherName.cs', bigActionSrc);
    const nsActions = codeActions(bigActionDoc, { start: 2, end: 2 }, nestSvc);
    expect(nsActions.some((a) => a.title === 'Convert to file-scoped namespace')).toBe(false);
    const clsOff = bigActionSrc.indexOf('BigType');
    const clsActions = codeActions(bigActionDoc, { start: clsOff, end: clsOff }, nestSvc);
    expect(clsActions.some((a) => a.title.startsWith('Move type to'))).toBe(false);
    expect(clsActions.some((a) => a.title === "Rename type to 'OtherName'")).toBe(true);

    const tLinks = performance.now();
    const evilLinkDoc = openDoc('file:///Links.cs', `/// <see cref="Foo${'('.repeat(5000)}"/>\n/// <see cref="M:Bar.Baz(int)"/>\nclass Bar { void Baz(int x) {} }`);
    const links = documentLinks(evilLinkDoc);
    expect(links.some((l) => l.targetName === 'Bar.Baz')).toBe(true);
    expect(performance.now() - tLinks).toBeLessThan(100);

    // 4. Deduplicated paste-using scan, bounded lambda comma lookahead, clean #define comments, and 16 KB test filter cap
    const fromPaste = openDoc('file:///FromPaste.cs', 'using Alpha;\nusing Beta;\npublic class From {}');
    const toPaste = openDoc('file:///ToPaste.cs', 'namespace Dest;\npublic class To {}');
    const pasteIdx = new Index();
    pasteIdx.set(openDoc('file:///Alpha.cs', 'namespace Alpha;\npublic class Order {}').info);
    pasteIdx.set(openDoc('file:///Beta.cs', 'namespace Beta;\npublic class CustomAttribute {}').info);
    pasteIdx.set(fromPaste.info);
    pasteIdx.set(toPaste.info);
    const pasteSvc = new Service(pasteIdx);
    const tPaste = performance.now();
    const pasteEdits = pasteUsingEdits(fromPaste, '[Custom]\n' + 'Order o = new Order();\n'.repeat(1000), toPaste, pasteSvc);
    expect(pasteEdits.length).toBe(1);
    expect(pasteEdits[0].newText).toContain('using Alpha;');
    expect(pasteEdits[0].newText).toContain('using Beta;');
    expect(performance.now() - tPaste).toBeLessThan(150);

    const tCommas = performance.now();
    expect(() => parse(`class T { void M() { var x = a[${','.repeat(4000)}]; } }`)).not.toThrow();
    expect(performance.now() - tCommas).toBeLessThan(150);

    const defLex = lex('#define FOO//inline\n#if FOO\nint ok = 1;\n#endif\n', new Set());
    expect(defLex.tokens.some((t) => t.text === 'ok')).toBe(true);

    expect(buildDotnetTestFilter(['Ns.A.T1', 'Ns.A.T2'])).toBe('FullyQualifiedName~Ns.A.T1|FullyQualifiedName~Ns.A.T2');
    const hugeFilter = buildDotnetTestFilter(Array.from({ length: 1000 }, (_, i) => `Very.Long.Namespace.TestSuiteClass.TestMethodNumber_${i}`));
    expect(hugeFilter).toBe('');
  });

  it('distinguishes real editable workspace schemes from virtual diff/snapshot/chat schemes', () => {
    expect(isRealDocumentScheme('file')).toBe(true);
    expect(isRealDocumentScheme('untitled')).toBe(true);
    expect(isRealDocumentScheme('vscode-remote')).toBe(true);
    expect(isRealDocumentScheme('vscode-vfs', ['vscode-vfs'])).toBe(true);
    expect(isRealDocumentScheme('vscode-vfs')).toBe(false);

    for (const virtualScheme of [
      'chat-editing-snapshot-text-model',
      'chat-editing-text-model',
      'vscode-chat-code-block',
      'git',
      'gitfs',
      'diff',
      'merge-editor',
      'output',
      'walkthrough',
      'vscode-userdata',
      'inmemory',
    ]) {
      expect(isRealDocumentScheme(virtualScheme), `expected ${virtualScheme} to be excluded`).toBe(false);
    }
  });

  it('tracks workspaceSymbolCount separately from bundled BCL/NuGet stub symbols', () => {
    const idx = new Index();
    const stubDoc = openDoc('file:///stubs/System.cs', 'namespace System { public class Object {} public class String {} }', true);
    idx.set(stubDoc.info);
    expect(idx.symbolCount).toBe(2);
    expect(idx.workspaceSymbolCount).toBe(0);
    expect(idx.stubSymbolCount).toBe(2);

    const wsDoc = openDoc('file:///App/Program.cs', 'namespace App; public class Program {} public record Item(int Id);', false);
    idx.set(wsDoc.info);
    expect(idx.symbolCount).toBe(4);
    expect(idx.workspaceSymbolCount).toBe(2);
    expect(idx.stubSymbolCount).toBe(2);

    // Replacing a workspace file updates workspaceSymbolCount without double-counting
    const wsDocUpdated = openDoc('file:///App/Program.cs', 'namespace App; public class Program {}', false);
    idx.set(wsDocUpdated.info);
    expect(idx.symbolCount).toBe(3);
    expect(idx.workspaceSymbolCount).toBe(1);
    expect(idx.stubSymbolCount).toBe(2);

    idx.delete(wsDocUpdated.uri);
    expect(idx.symbolCount).toBe(2);
    expect(idx.workspaceSymbolCount).toBe(0);
    expect(idx.stubSymbolCount).toBe(2);

    idx.clear();
    expect(idx.symbolCount).toBe(0);
    expect(idx.workspaceSymbolCount).toBe(0);
    expect(idx.stubSymbolCount).toBe(0);
  });
});

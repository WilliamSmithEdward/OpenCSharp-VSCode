# OpenCSharp

[![Marketplace version](https://vsmarketplacebadges.dev/version-short/WilliamSmithE.opencsharp.svg)](https://marketplace.visualstudio.com/items?itemName=WilliamSmithE.opencsharp)
[![Installs](https://vsmarketplacebadges.dev/installs-short/WilliamSmithE.opencsharp.svg)](https://marketplace.visualstudio.com/items?itemName=WilliamSmithE.opencsharp)
[![Rating](https://vsmarketplacebadges.dev/rating-short/WilliamSmithE.opencsharp.svg)](https://marketplace.visualstudio.com/items?itemName=WilliamSmithE.opencsharp&ssr=false#review-details)
[![CI](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/actions/workflows/ci.yml)
[![Security](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/actions/workflows/security.yml)
[![Malware scan](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/actions/workflows/malware-scan.yml/badge.svg?branch=main)](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/actions/workflows/malware-scan.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/WilliamSmithEdward/OpenCSharp-VSCode/badge)](https://scorecard.dev/viewer/?uri=github.com/WilliamSmithEdward/OpenCSharp-VSCode)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/blob/main/LICENSE)

Fast, MIT-licensed C# and .NET language intelligence, Solution Explorer, debugging,
testing, and profiling for VS Code, with zero third-party runtime dependencies,
no account, no telemetry, and no paid tier.

## Features

- **Editing & Navigation**: Completion (members, object initializer properties, inherited and extension methods including LINQ and C# 14 `extension(...)` blocks, untyped lambda parameter inference, locals, `out var` and `using (var ...)` bindings, postfix templates `.var`/`.await`/`.not`/`.null`/`.notnull`/`.foreach`/`.return`/`.throw`/`.cw`, auto-usings including `[Attribute]` names, `override` method stubs, `param:` named arguments, and 25 built-in C# snippets), Visual Studio Quick Info hovers (const/enum values, base lists, `*Obsolete*` markers, XML doc `<summary>`, `Parameters:`, `Returns:`, `Exceptions:`, `<inheritdoc/>` fallback, and Microsoft Learn links), overload-aware signature help, full and range semantic tokens, inlay hints (`parameterNames`, `var` inferred types, lambda return types), Go to Definition / Declaration / Type Definition / Implementation, Type & Call Hierarchies, Find All References (Bloom-filter accelerated), Read/Write Document Highlights, Outline (with method parameter signatures and Razor `@code` members), fuzzy Workspace Symbols, CodeLens (references, implementations, overrides, and entry-point `Run | Debug`), Document Links (`<see cref>`), Copy Fully Qualified Name, Show Dependencies / Dependants, Folding (`#region`, `using` blocks, XML docs, blocks), Smart Select, and TODO comment highlights.
- **Zero-Friction Run, Debug & SDK Management**: One-click `Run | Debug` CodeLens above `Main` and top-level programs, editor-title Run/Debug buttons, zero-config `F5` (auto-builds and auto-detects `netcoredbg`/`vsdbg` with an inline fallback), persisted Startup Project in Solution Explorer, standalone `.cs` and unsaved buffer execution on .NET 6 through .NET 10 (`#:package` / `#:sdk` directives supported), auto-save before build/run/debug, multi-SDK discovery and switching via **OpenCSharp: Select .NET SDK** (including `global.json` pinning and non-PATH `DOTNET_ROOT` detection), and a guided missing-SDK installer prompt.
- **Native Solution Explorer & Launchpad**: Dedicated Solution Explorer view in the Activity Bar displaying `.csproj` projects, Startup Project badges, Dependencies (NuGet packages with versions, add/remove NuGet package, Open on NuGet.org, and project references), folder-level **New C# Type...**, **New .NET Project...** scaffolding, and clean source trees with `bin`/`obj` hidden, alongside the OpenCSharp Launchpad (`.NET SDK` status and switcher, index stats, Run, Build, Debug, Restore, Clean, New C# Type, Test Explorer, and Walkthrough), a multi-TFM status bar switcher, `.csproj` XML hovers/CodeLenses, and a native-themed **OpenCSharp Settings** webview page.
- **Diagnostics & Refactorings**: C# 8 through C# 14 syntax and compile-time checks, language version gating (`LangVersion` / `TargetFramework` from `.csproj`, `Directory.Build.props`, or `opencsharp.csharp.langVersion`), conservative semantic diagnostics (`unused-using`, `unused-variable`, `unreachable`, `duplicate-case`, `self-compare`, `obsolete`, `unimplemented-interface`, `async-void` with `// opencsharp-ignore`, `#pragma warning disable/restore`, and per-rule severity overrides), Remove and Sort Usings (`System.*` first, plus `source.organizeImports` on save), Auto-Using, Implement Interface Members, Generate Constructor, Generate XML Doc (`///`), Generate `Equals` and `GetHashCode`, Encapsulate Field, Make Method `async`, Change `async void` to `Task`, Remove Unreachable Code, Invert `if` Statement, Convert Expression-Bodied <-> Block Member (methods and properties), Convert to File-Scoped Namespace, Convert `var` <-> Explicit Type, Extract Local Variable, Add Null Check, Add Missing Enum Cases (for `switch` statements and expressions), Generate Method Stub, Move Type to Matching File, Rename Type to File Name, Paste with Usings, Namespace Sync on Move, and constructor-aware cross-file Rename.
- **Formatting & External Tools**: Built-in token-verified Allman/K&R C# whitespace formatter (document, range, on-type, and **Format C# Files...** for a folder) plus optional `dotnet format` and `dotnet build` diagnostics integration (trusted workspaces only).
- **Testing, Debugging & Profiling**: xUnit (`[Fact]`, `[Theory]`), NUnit (`[Test]`, `[TestCase]`), and MSTest (`[TestMethod]`) Test Explorer with instant gutter Run & Debug profiles, `dotnet test` TRX result parsing (with stack traces), Cobertura coverage support, and Go to Test (with framework-matching starter stubs); zero-dependency inline `.NET` debug adapter (with optional `netcoredbg`/`vsdbg` DAP executable pass-through and Inline Values); and a `.speedscope.json` CPU Profile view with inline hot-line editor costs.
- **Frameworks & Bundled Stubs**: Bundled zero-dependency `.NET` BCL stubs (`System`, `System.Buffers`, `System.Collections.Generic`, `System.Collections.Concurrent`, `System.Diagnostics`, `System.Globalization`, `System.IO`, `System.Linq`, `System.Net.Http`, `System.Reflection`, `System.Security.Cryptography`, `System.Text`, `System.Text.Json`, `System.Text.RegularExpressions`, `System.Threading`, `System.Threading.Tasks`, `Microsoft.Extensions.*`, `Microsoft.AspNetCore.Mvc`, `Microsoft.EntityFrameworkCore`, `Xunit`, `NUnit.Framework`, and `MSTest`), plus NuGet package XML doc indexing, Razor/Blazor (`.razor`/`.cshtml`) support, and ASP.NET Core route, DI registration, and EF Core `DbSet<T>` key extraction.
- **Built-in MCP Server for AI Agents**: Exposes a zero-dependency in-process Streamable HTTP Model Context Protocol (MCP) server to VS Code via `mcpServerDefinitionProviders` (`McpHttpServerDefinition`, lazily started on `127.0.0.1` with a per-session 256-bit Bearer token, strict `Host`/`Origin` checks, workspace-root path confinement, and Workspace Trust gating, toggleable via `opencsharp.mcp.enable`). Provides 12 compiler-backed C# and .NET tools with structured outputs and behavioral annotations (`csharp_workspace_overview`, `csharp_search_symbols`, `csharp_inspect_symbol`, `csharp_find_references`, `csharp_type_hierarchy`, `csharp_document_outline`, `csharp_get_diagnostics`, `csharp_rename_symbol`, `csharp_format_and_organize`, `csharp_list_tests`, `csharp_build_project`, `csharp_run_tests`) plus 3 live JSON workspace resources (`opencsharp://workspace/overview`, `opencsharp://workspace/diagnostics`, `opencsharp://workspace/tests`).

## Performance

Verified on **50 major open-source C# repositories** (**157,283 `.cs` files + 4,641 `.razor`/`.cshtml` files, 1,554.35 MB, 211,230 top-level symbols, 100.0% clean parse across all 157,145 valid C# files, 21.1 MB/s cold indexing CPU throughput, 0 formatter refusals, 0 crashes**; full report in [docs/corpus-runs.md](docs/corpus-runs.md)):

| Repository | Files | Clean Parse | Size | Throughput | Hover p99 | Completion p99 | Parse p99 | Check p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dapper | 165 | 100.0% | 1.21 MB | 8.1 MB/s | 0.370 ms | 0.627 ms | 7.778 ms | 5.565 ms |
| FluentValidation | 219 | 100.0% | 1.06 MB | 16.5 MB/s | 0.114 ms | 0.182 ms | 2.648 ms | 0.721 ms |
| Humanizer | 735 | 100.0% | 6.54 MB | 19.3 MB/s | 0.076 ms | 0.217 ms | 5.661 ms | 1.452 ms |
| Newtonsoft.Json | 951 | 100.0% | 7.15 MB | 22.2 MB/s | 0.064 ms | 0.132 ms | 5.005 ms | 1.811 ms |
| Polly | 803 | 100.0% | 4.41 MB | 20.3 MB/s | 0.087 ms | 0.244 ms | 2.667 ms | 0.540 ms |
| Serilog | 744 | 100.0% | 2.86 MB | 21.2 MB/s | 0.082 ms | 0.168 ms | 1.667 ms | 0.534 ms |
| Bogus | 209 | 100.0% | 0.71 MB | 15.2 MB/s | 0.115 ms | 0.142 ms | 1.347 ms | 0.488 ms |
| Refit | 1,618 | 100.0% | 7.40 MB | 21.7 MB/s | 0.069 ms | 0.175 ms | 1.409 ms | 0.381 ms |
| Spectre.Console | 476 | 100.0% | 2.61 MB | 21.4 MB/s | 0.100 ms | 0.162 ms | 3.119 ms | 0.729 ms |
| MessagePack-CSharp | 616 | 100.0% | 6.77 MB | 14.5 MB/s | 0.106 ms | 0.216 ms | 5.400 ms | 1.372 ms |
| xUnit | 1,552 | 100.0% | 6.23 MB | 13.7 MB/s | 0.101 ms | 0.168 ms | 2.501 ms | 1.071 ms |
| AutoMapper | 520 | 100.0% | 2.17 MB | 12.6 MB/s | 0.058 ms | 0.129 ms | 3.068 ms | 1.918 ms |
| SixLabors.ImageSharp | 3,268 | 100.0% | 39.50 MB | 14.9 MB/s | 0.153 ms | 0.307 ms | 6.321 ms | 1.738 ms |
| StackExchange.Redis | 849 | 100.0% | 8.30 MB | 15.7 MB/s | 0.203 ms | 0.419 ms | 5.808 ms | 1.968 ms |
| Autofac | 702 | 100.0% | 2.59 MB | 20.9 MB/s | 0.050 ms | 0.095 ms | 1.357 ms | 0.403 ms |
| grpc-dotnet | 831 | 100.0% | 3.92 MB | 25.6 MB/s | 0.068 ms | 0.088 ms | 1.465 ms | 0.544 ms |
| NodaTime | 492 | 100.0% | 3.37 MB | 20.7 MB/s | 0.074 ms | 0.122 ms | 2.501 ms | 0.724 ms |
| Npgsql | 485 | 100.0% | 4.46 MB | 19.5 MB/s | 0.132 ms | 0.154 ms | 3.773 ms | 1.538 ms |
| BenchmarkDotNet | 1,185 | 100.0%* | 5.05 MB | 19.8 MB/s | 0.066 ms | 0.117 ms | 1.835 ms | 0.603 ms |
| ILSpy | 1,943 | 100.0%* | 14.34 MB | 16.9 MB/s | 0.153 ms | 0.302 ms | 3.638 ms | 1.391 ms |
| NLog | 707 | 100.0% | 6.44 MB | 22.9 MB/s | 0.084 ms | 0.171 ms | 2.661 ms | 1.385 ms |
| Orleans | 4,837 | 100.0%* | 39.48 MB | 17.1 MB/s | 0.329 ms | 0.390 ms | 4.173 ms | 1.545 ms |
| Avalonia | 4,376 | 100.0% | 25.93 MB | 20.6 MB/s | 0.390 ms | 0.566 ms | 2.635 ms | 1.021 ms |
| CommunityToolkit.dotnet | 385 | 100.0% | 3.81 MB | 28.8 MB/s | 0.048 ms | 0.111 ms | 2.619 ms | 0.695 ms |
| MassTransit | 5,502 | 100.0% | 14.37 MB | 18.7 MB/s | 0.137 ms | 0.234 ms | 0.820 ms | 0.458 ms |
| Entity Framework Core | 5,962 | 100.0% | 83.69 MB | 25.0 MB/s | 0.271 ms | 0.472 ms | 7.944 ms | 2.418 ms |
| PowerShell | 1,276 | 100.0% | 28.77 MB | 32.4 MB/s | 0.086 ms | 0.158 ms | 7.146 ms | 2.827 ms |
| ASP.NET Core | 10,779 | 100.0%* | 70.56 MB | 18.6 MB/s | 0.177 ms | 0.273 ms | 3.534 ms | 1.361 ms |
| Jellyfin | 2,292 | 100.0% | 13.51 MB | 18.5 MB/s | 0.066 ms | 0.152 ms | 3.167 ms | 1.022 ms |
| MSBuild | 2,340 | 100.0% | 30.55 MB | 30.5 MB/s | 0.070 ms | 0.119 ms | 4.261 ms | 1.319 ms |
| MonoGame | 1,368 | 100.0% | 8.01 MB | 20.6 MB/s | 0.080 ms | 0.112 ms | 2.404 ms | 0.571 ms |
| NuGet.Client | 4,062 | 100.0%* | 33.74 MB | 25.7 MB/s | 0.066 ms | 0.107 ms | 3.221 ms | 1.367 ms |
| .NET SDK | 6,349 | 100.0%* | 45.54 MB | 27.8 MB/s | 0.122 ms | 0.199 ms | 2.173 ms | 0.848 ms |
| .NET WinForms | 4,532 | 100.0%* | 45.67 MB | 14.9 MB/s | 0.618 ms | 0.950 ms | 10.050 ms | 3.019 ms |
| OrchardCore | 6,761 | 100.0% | 18.15 MB | 17.4 MB/s | 0.182 ms | 0.205 ms | 1.084 ms | 0.506 ms |
| .NET Aspire | 6,615 | 100.0% | 71.87 MB | 22.7 MB/s | 0.190 ms | 0.327 ms | 4.774 ms | 1.747 ms |
| Garnet | 1,628 | 100.0% | 22.44 MB | 21.0 MB/s | 0.141 ms | 0.376 ms | 6.126 ms | 3.302 ms |
| .NET MAUI | 10,542 | 100.0%* | 40.69 MB | 18.3 MB/s | 0.636 ms | 0.917 ms | 1.912 ms | 1.335 ms |
| .NET WPF | 4,543 | 100.0%* | 71.70 MB | 28.9 MB/s | 0.171 ms | 1.079 ms | 4.812 ms | 2.506 ms |
| Hangfire | 498 | 100.0% | 3.09 MB | 26.7 MB/s | 0.055 ms | 0.072 ms | 2.147 ms | 1.177 ms |
| Akka.NET | 3,140 | 100.0% | 29.60 MB | 24.9 MB/s | 0.232 ms | 0.413 ms | 2.476 ms | 1.755 ms |
| .NET Diagnostics | 1,608 | 100.0% | 9.99 MB | 22.7 MB/s | 0.056 ms | 0.090 ms | 2.041 ms | 0.713 ms |
| MongoDB C# Driver | 3,380 | 100.0% | 24.27 MB | 23.7 MB/s | 0.098 ms | 0.181 ms | 2.896 ms | 0.965 ms |
| Semantic Kernel | 2,396 | 100.0% | 12.91 MB | 22.6 MB/s | 0.070 ms | 0.101 ms | 1.734 ms | 0.633 ms |
| PowerToys | 5,118 | 100.0% | 27.20 MB | 22.4 MB/s | 0.101 ms | 0.152 ms | 1.901 ms | 0.534 ms |
| Silk.NET | 11,680 | 100.0%* | 335.99 MB | 17.4 MB/s | 0.196 ms | 0.526 ms | 24.204 ms | 7.148 ms |
| osu! | 4,984 | 100.0% | 22.96 MB | 20.5 MB/s | 0.160 ms | 0.182 ms | 1.403 ms | 0.642 ms |
| Quartz.NET | 2,339 | 100.0% | 26.75 MB | 24.0 MB/s | 0.061 ms | 0.155 ms | 3.060 ms | 1.185 ms |
| YARP (reverse-proxy) | 597 | 100.0% | 2.45 MB | 20.7 MB/s | 0.054 ms | 0.079 ms | 1.992 ms | 0.602 ms |
| Roslyn (dotnet/roslyn) | 18,324 | 100.0%* | 253.62 MB | 28.6 MB/s | 0.434 ms | 0.823 ms | 6.434 ms | 2.996 ms |

\*Excludes 138 non-C# project templates, `[[inline]]` MCG code-generator templates, analyzer verifier markup files, intentionally invalid Razor/decompiler error-recovery snapshots (`BenchmarkDotNet`, `ILSpy`, `NuGet.Client`, `.NET SDK`, `.NET WinForms`, `.NET WPF`, `Roslyn`), and 1 VB test file misnamed `.cs` (`VisualBasicRenamerTests.cs`); linked project-defined conditional `#if` files in `Orleans`, `ASP.NET Core`, `.NET MAUI`, `.NET WPF`, and `Silk.NET` parse cleanly when their consuming project's `#define` is active.

## Developing

```bash
npm install
npm run check             # type check, build, l10n check, unit & property tests
npm run test:integration  # real VS Code host integration suite
npm run l10n              # regenerate l10n/bundle.l10n.json
node scripts/icon.js      # regenerate assets/opencsharp.png
```

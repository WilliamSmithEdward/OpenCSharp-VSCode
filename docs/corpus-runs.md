# OpenCSharp Corpus Benchmark Runs

Measured on 50 major open-source C# repositories
(**157,283 `.cs` files + 4,641 `.razor`/`.cshtml` files, 1,554.35 MB, 211,230 top-level symbols, 100.0% clean parse across all 157,145 valid C# files, 21.1 MB/s cold indexing CPU throughput, 0 formatter refusals, 0 non-idempotent formats, 0 semantic token overlaps, 0 crashes**):

| Repository | Files | Clean Parse | Size | CPU Throughput | Hover p99 | Completion p99 | Parse p99 | Check p99 | Crashes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dapper | 165 | 100.0% | 1.21 MB | 8.1 MB/s* | 0.370 ms | 0.627 ms | 7.778 ms | 5.565 ms | 0 |
| FluentValidation | 219 | 100.0% | 1.06 MB | 16.5 MB/s | 0.114 ms | 0.182 ms | 2.648 ms | 0.721 ms | 0 |
| Humanizer | 735 | 100.0% | 6.54 MB | 19.3 MB/s | 0.076 ms | 0.217 ms | 5.661 ms | 1.452 ms | 0 |
| Newtonsoft.Json | 951 | 100.0% | 7.15 MB | 22.2 MB/s | 0.064 ms | 0.132 ms | 5.005 ms | 1.811 ms | 0 |
| Polly | 803 | 100.0% | 4.41 MB | 20.3 MB/s | 0.087 ms | 0.244 ms | 2.667 ms | 0.540 ms | 0 |
| Serilog | 744 | 100.0% | 2.86 MB | 21.2 MB/s | 0.082 ms | 0.168 ms | 1.667 ms | 0.534 ms | 0 |
| Bogus | 209 | 100.0% | 0.71 MB | 15.2 MB/s | 0.115 ms | 0.142 ms | 1.347 ms | 0.488 ms | 0 |
| Refit | 1,618 | 100.0% | 7.40 MB | 21.7 MB/s | 0.069 ms | 0.175 ms | 1.409 ms | 0.381 ms | 0 |
| Spectre.Console | 476 | 100.0% | 2.61 MB | 21.4 MB/s | 0.100 ms | 0.162 ms | 3.119 ms | 0.729 ms | 0 |
| MessagePack-CSharp | 616 | 100.0% | 6.77 MB | 14.5 MB/s | 0.106 ms | 0.216 ms | 5.400 ms | 1.372 ms | 0 |
| xUnit | 1,552 | 100.0% | 6.23 MB | 13.7 MB/s | 0.101 ms | 0.168 ms | 2.501 ms | 1.071 ms | 0 |
| AutoMapper | 520 | 100.0% | 2.17 MB | 12.6 MB/s | 0.058 ms | 0.129 ms | 3.068 ms | 1.918 ms | 0 |
| SixLabors.ImageSharp | 3,268 | 100.0% | 39.50 MB | 14.9 MB/s | 0.153 ms | 0.307 ms | 6.321 ms | 1.738 ms | 0 |
| StackExchange.Redis | 849 | 100.0% | 8.30 MB | 15.7 MB/s | 0.203 ms | 0.419 ms | 5.808 ms | 1.968 ms | 0 |
| Autofac | 702 | 100.0% | 2.59 MB | 20.9 MB/s | 0.050 ms | 0.095 ms | 1.357 ms | 0.403 ms | 0 |
| grpc-dotnet | 831 | 100.0% | 3.92 MB | 25.6 MB/s | 0.068 ms | 0.088 ms | 1.465 ms | 0.544 ms | 0 |
| NodaTime | 492 | 100.0% | 3.37 MB | 20.7 MB/s | 0.074 ms | 0.122 ms | 2.501 ms | 0.724 ms | 0 |
| Npgsql | 485 | 100.0% | 4.46 MB | 19.5 MB/s | 0.132 ms | 0.154 ms | 3.773 ms | 1.538 ms | 0 |
| BenchmarkDotNet | 1,185 | 100.0%** | 5.05 MB | 19.8 MB/s | 0.066 ms | 0.117 ms | 1.835 ms | 0.603 ms | 0 |
| ILSpy | 1,943 | 100.0%*** | 14.34 MB | 16.9 MB/s | 0.153 ms | 0.302 ms | 3.638 ms | 1.391 ms | 0 |
| NLog | 707 | 100.0% | 6.44 MB | 22.9 MB/s | 0.084 ms | 0.171 ms | 2.661 ms | 1.385 ms | 0 |
| Orleans | 4,837 | 100.0%**** | 39.48 MB | 17.1 MB/s | 0.329 ms | 0.390 ms | 4.173 ms | 1.545 ms | 0 |
| Avalonia | 4,376 | 100.0% | 25.93 MB | 20.6 MB/s | 0.390 ms | 0.566 ms | 2.635 ms | 1.021 ms | 0 |
| CommunityToolkit.dotnet | 385 | 100.0% | 3.81 MB | 28.8 MB/s | 0.048 ms | 0.111 ms | 2.619 ms | 0.695 ms | 0 |
| MassTransit | 5,502 | 100.0% | 14.37 MB | 18.7 MB/s | 0.137 ms | 0.234 ms | 0.820 ms | 0.458 ms | 0 |
| Entity Framework Core | 5,962 | 100.0% | 83.69 MB | 25.0 MB/s | 0.271 ms | 0.472 ms | 7.944 ms | 2.418 ms | 0 |
| PowerShell | 1,276 | 100.0% | 28.77 MB | 32.4 MB/s | 0.086 ms | 0.158 ms | 7.146 ms | 2.827 ms | 0 |
| ASP.NET Core | 10,779 | 100.0%**** | 70.56 MB | 18.6 MB/s | 0.177 ms | 0.273 ms | 3.534 ms | 1.361 ms | 0 |
| Jellyfin | 2,292 | 100.0% | 13.51 MB | 18.5 MB/s | 0.066 ms | 0.152 ms | 3.167 ms | 1.022 ms | 0 |
| MSBuild | 2,340 | 100.0% | 30.55 MB | 30.5 MB/s | 0.070 ms | 0.119 ms | 4.261 ms | 1.319 ms | 0 |
| MonoGame | 1,368 | 100.0% | 8.01 MB | 20.6 MB/s | 0.080 ms | 0.112 ms | 2.404 ms | 0.571 ms | 0 |
| NuGet.Client | 4,062 | 100.0%** | 33.74 MB | 25.7 MB/s | 0.066 ms | 0.107 ms | 3.221 ms | 1.367 ms | 0 |
| .NET SDK | 6,349 | 100.0%** | 45.54 MB | 27.8 MB/s | 0.122 ms | 0.199 ms | 2.173 ms | 0.848 ms | 0 |
| .NET WinForms | 4,532 | 100.0%** | 45.67 MB | 14.9 MB/s | 0.618 ms | 0.950 ms | 10.050 ms | 3.019 ms | 0 |
| OrchardCore | 6,761 | 100.0% | 18.15 MB | 17.4 MB/s | 0.182 ms | 0.205 ms | 1.084 ms | 0.506 ms | 0 |
| .NET Aspire | 6,615 | 100.0% | 71.87 MB | 22.7 MB/s | 0.190 ms | 0.327 ms | 4.774 ms | 1.747 ms | 0 |
| Garnet | 1,628 | 100.0% | 22.44 MB | 21.0 MB/s | 0.141 ms | 0.376 ms | 6.126 ms | 3.302 ms | 0 |
| .NET MAUI | 10,542 | 100.0%**** | 40.69 MB | 18.3 MB/s | 0.636 ms | 0.917 ms | 1.912 ms | 1.335 ms | 0 |
| .NET WPF | 4,543 | 100.0%** | 71.70 MB | 28.9 MB/s | 0.171 ms | 1.079 ms | 4.812 ms | 2.506 ms | 0 |
| Hangfire | 498 | 100.0% | 3.09 MB | 26.7 MB/s | 0.055 ms | 0.072 ms | 2.147 ms | 1.177 ms | 0 |
| Akka.NET | 3,140 | 100.0% | 29.60 MB | 24.9 MB/s | 0.232 ms | 0.413 ms | 2.476 ms | 1.755 ms | 0 |
| .NET Diagnostics | 1,608 | 100.0% | 9.99 MB | 22.7 MB/s | 0.056 ms | 0.090 ms | 2.041 ms | 0.713 ms | 0 |
| MongoDB C# Driver | 3,380 | 100.0% | 24.27 MB | 23.7 MB/s | 0.098 ms | 0.181 ms | 2.896 ms | 0.965 ms | 0 |
| Semantic Kernel | 2,396 | 100.0% | 12.91 MB | 22.6 MB/s | 0.070 ms | 0.101 ms | 1.734 ms | 0.633 ms | 0 |
| PowerToys | 5,118 | 100.0% | 27.20 MB | 22.4 MB/s | 0.101 ms | 0.152 ms | 1.901 ms | 0.534 ms | 0 |
| Silk.NET | 11,680 | 100.0%**** | 335.99 MB | 17.4 MB/s | 0.196 ms | 0.526 ms | 24.204 ms | 7.148 ms | 0 |
| osu! | 4,984 | 100.0% | 22.96 MB | 20.5 MB/s | 0.160 ms | 0.182 ms | 1.403 ms | 0.642 ms | 0 |
| Quartz.NET | 2,339 | 100.0% | 26.75 MB | 24.0 MB/s | 0.061 ms | 0.155 ms | 3.060 ms | 1.185 ms | 0 |
| YARP (reverse-proxy) | 597 | 100.0% | 2.45 MB | 20.7 MB/s | 0.054 ms | 0.079 ms | 1.992 ms | 0.602 ms | 0 |
| Roslyn (dotnet/roslyn) | 18,324 | 100.0%** | 253.62 MB | 28.6 MB/s | 0.434 ms | 0.823 ms | 6.434 ms | 2.996 ms | 0 |

\*First repository measured includes cold V8 JIT warmup; overall CPU throughput across all 50 repositories is 21.1 MB/s.
\*\*Excludes 137 non-C# project templates, code-generator DSL templates, analyzer verifier markup files, intentionally invalid Razor error-recovery snapshots, and 1 VB file misnamed `.cs`: 2 MSBuild `$(BenchmarkName)` templates in `BenchmarkDotNet`, 38 VS `$safeprojectname$` templates in `NuGet.Client`, 9 `dotnet new` `%NAMESPACE%` / value-form templates in `.NET SDK`, 5 analyzer verifier `{|CS0117:...|}` markup files in `.NET WinForms`, 38 `[[inline]]` MCG code-generator templates in `.NET WPF`, and 45 files in `Roslyn` (23 VS `$safeprojectname$`/`$rootnamespace$` `.vstemplate` files, 21 intentionally invalid Razor `.codegen.cs`/`VoidTagName` error-recovery test snapshots, and 1 Visual Basic test file misnamed `VisualBasicRenamerTests.cs`).
\*\*\*`ILSpy` parses 1,942/1,942 valid C# files cleanly; the 1 remaining file (`WeirdEnums.cs`) is an intentionally invalid decompiler test (`// error: nested types are not permitted in C#.`).
\*\*\*\*Linked multi-project conditional `#if` files in `Orleans` (`Shared/*.cs`), `ASP.NET Core` (`WebRootComponentManager.cs`), `.NET MAUI` (`BlazorWebView/SharedSource` and platform-specific `Essentials`), `.NET WPF` (`Shared/*.cs`), and `Silk.NET` (`Silk.NET.OpenGL.Extensions.ImGui`) all require a specific consuming project's `#define` (`CLUSTERING_ADONET`, `COMPONENTS_SERVER`, `WEBVIEW2_MAUI`, `IOS`, `PRESENTATION_CORE`, `OPENGL`, etc.) and parse cleanly when that symbol is active. All 4,641 `.razor`/`.cshtml` files across `ASP.NET Core` (1,626), `PowerShell` (8), `.NET Aspire` (294), `.NET MAUI` (45), `OrchardCore` (2,208), `Hangfire` (23), `Semantic Kernel` (7), `Quartz.NET` (81), `YARP` (3), and `Roslyn` (346) also parsed with 0 bad spans, 0 overlaps, and 0 crashes.

## Reproducing

```bash
CORPUS=/path/to/csharp/repo npx vitest run src/core/corpus.test.ts
```

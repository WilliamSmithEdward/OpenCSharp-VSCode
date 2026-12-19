# Security policy

## Reporting a vulnerability

Report a vulnerability privately, not in a public issue or pull request:
[open a private report](https://github.com/WilliamSmithEdward/OpenCSharp-VSCode/security/advisories/new).
Only the maintainer sees it. Include the OpenCSharp version, the VS Code version
and the impact you observed, and the smallest file or steps that show it,
with credentials and private data removed.

A confirmed vulnerability is fixed in a release on the Visual Studio
Marketplace, and the advisory is published with it, crediting you unless you
ask otherwise.

## Supported versions

Only the latest release on the Visual Studio Marketplace receives security
fixes. Older releases are not maintained separately; update when a fix ships.

## Scope

OpenCSharp reads the workspace's C# (`.cs`), Razor/Blazor (`.razor`, `.cshtml`),
project and solution (`.csproj`, `.sln`, `.slnx`, `Directory.Build.props`,
`Directory.Packages.props`), `global.json`, NuGet package XML documentation,
MSBuild diagnostic output, `.trx` / Cobertura XML test reports, and
`.speedscope.json` CPU profile files. Its lexer, parser and readers treat all of
it as input they do not control. It ships no third-party runtime code and
changes a file only through an edit you choose, such as a quick fix, a format,
or a `global.json` pin you request.

A way for a workspace's files, or a tool's output, to make OpenCSharp run a
command, write a file or reach the network without you asking is a vulnerability
here.

### Commands OpenCSharp runs

OpenCSharp runs the .NET SDK (`dotnet` for build, run, test, restore, clean,
package management, project scaffolding, and `dotnet format`) and, when
configured or present for debugging, `netcoredbg` or `vsdbg`: discovered on
`PATH` / standard OS install paths, or set in `opencsharp.dotnet.executable`,
`opencsharp.debugger.executable`, `opencsharp.build.command`,
`opencsharp.format.command`, or `opencsharp.test.command`. Each tool invocation
runs directly without a shell (`execFile` / `spawn`), except interactive
terminal tasks you start from Run, Launchpad, or entry-point CodeLens, which
VS Code runs as a task. None of them runs in an untrusted workspace, and VS Code
ignores those command settings from an untrusted workspace's own settings file.
A tool's output is parsed as untrusted input.

### The debugger

In trusted workspaces, the debugger builds the target project with `dotnet` and
launches either a configured or auto-detected DAP adapter (`netcoredbg` /
`vsdbg`) or the built-in inline `.NET` debug adapter running `dotnet` directly
without a shell. Debugging is disabled in untrusted workspaces.

## How the code is checked

Three workflows check every pull request and every push to `main`, and
their gates decide whether a change can merge: **CI passed**,
**Security passed** and **Malware scan passed**. A gate passes only when
every job before it did, and any unexpected finding fails it, whatever its
severity. Security and Malware scan also run daily, in every release, and
by hand. A scanner error or warning, a skipped scanner job, and a missing
or malformed report fail the gate too.

- **Code:** CodeQL with the `security-extended` queries, for
  JavaScript/TypeScript and GitHub Actions, and Semgrep Community Edition
  with `p/security-audit` and `p/secrets`. Semgrep runs with inline
  `nosemgrep` comments disabled and usage metrics off. Tests, fixtures and
  the bundled stubs are scanned; build output and installed dependencies
  are not. Results go to the repository's code scanning; a release scan
  keeps its results with the release instead.
- **Workflows:** zizmor audits the GitHub Actions workflows; a finding fails
  Security.
- **Dependencies:** `npm audit` over the lockfile, development tools
  included. The audit job receives only the lockfile: no source checkout,
  npm configuration, lifecycle scripts or caches.
- **Malware:** ClamAV, with signatures freshclam fetches and verifies on
  every run, and YARA-X, with the YARA Forge rules pinned to a release and
  its SHA-256, scan every file in the checkout except Git history, the
  dependencies `npm ci --ignore-scripts` installs, and the VSIX, packed and
  unpacked. The VSIX is built once from the scanned commit, and in a release
  it is the file the release ships. Each engine must detect the EICAR test
  file, assembled during the run, before its clean result counts.
- **Fuzzing:** fast-check properties in
  `src/core/parsers.properties.test.ts` generate input for the readers listed
  under Scope, and for the reports of the tools OpenCSharp runs. Each must not
  throw, must keep its offsets inside the text, and the formatter must give
  back the same tokens. The unit tests run each property 200 times.
  The Fuzz workflow runs on every change to `src/core` and daily, twenty
  thousand times per property on a change and two hundred thousand daily.
  It is not a gate: a finding becomes a regression test with its fix.
- **OpenSSF Scorecard** rates the repository's security practices on every
  change to `main` and weekly, and the README badge shows the result. One
  of its checks does not fit this project: a single maintainer cannot have a
  second person approve every change.

## Accepted findings

A finding is fixed, or accepted with a written reason in
[semgrep-exceptions.json](.github/security/semgrep-exceptions.json) or
[malware-exceptions.json](.github/security/malware-exceptions.json). An
entry matches the tool, the rule or signature, the path (for Semgrep, the
exact location too) and the file's SHA-256 (for Semgrep, of its contents
with LF line endings), so a changed file needs another review. An entry that
no longer matches any finding fails the report, so remove it in the change
that makes it stale.

An `npm audit` advisory is accepted in
[npm-audit-exceptions.json](.github/security/npm-audit-exceptions.json) by
its advisory ID, the package and the exact version the lockfile installs,
with a `reviewBy` date after which the entry fails the report until it is
reviewed again. CodeQL has no accepted list: every result fails. zizmor
keeps its exceptions in `.github/zizmor.yml` or inline beside the line they
excuse, each with its reason.

Currently, [malware-exceptions.json](.github/security/malware-exceptions.json)
records reviewed YARA-X false positives on `cross-keychain` (a dev-only
transitive dependency of `ovsx`, never bundled in the VSIX); Semgrep and
`npm audit` have no accepted findings.

## Pinning and updates

Everything the workflows run is pinned: actions to full commit SHAs,
runners to named OS releases, scanner images to digests, Python tools to
hash-locked lock files, the project's own dependencies to the npm lockfile
installed with `npm ci`, Node to an exact version, and the YARA-X engine and
YARA Forge rules to a release and its SHA-256. ClamAV's signatures change
too often to pin, so freshclam fetches and verifies them on every run.
Semgrep's registry rules and npm's advisories are also fetched at scan
time, so a later scan can find new problems in unchanged code. The
integration tests run against the current stable VS Code, because the
extension has to work in the editor people run.

Dependabot proposes updates to npm, GitHub Actions and the hash-locked zizmor
requirements once a version is a week old, and at once for a security advisory.
The Update YARA rules workflow proposes new YARA pins each week. The Update
images workflow proposes new ClamAV and Semgrep images once they are a week
old (GitHub refuses Dependabot's image updates). A minor or patch update, and
the YARA and image pull requests, merge themselves once CI, Security and
Malware scan pass; a third-party major version waits for review.

## Releases

Pushing a `vX.Y.Z` tag runs the Publish workflow. It builds the VSIX from
the tagged commit in CI, refusing a tag that is not the extension's version,
runs Security and Malware scan on that commit and that VSIX, and only when
both pass signs the VSIX's build provenance and creates the GitHub release
with:

- `opencsharp-<version>.vsix`, the file published to the Marketplace
- `opencsharp-<version>.sigstore.json`, its signed build provenance
- `security-report.md`, `security-report.json` and `security-results.tar.gz`
- `malware-report.md`, `malware-report.json` and `malware-results.tar.gz`

Each tarball holds the raw scanner results. A report names the scanned
commit, the workflow run, tool versions where reported, finding counts,
failures, and the SHA-256 digests of the raw results. Started by hand,
Publish is a dry run: it builds, scans and assembles the same files as the
`release-preview` artifact and releases nothing.

To check that a VSIX was built by this repository's Publish workflow from a
tagged commit:

```bash
gh attestation verify opencsharp-<version>.vsix --repo WilliamSmithEdward/OpenCSharp-VSCode
```

The Marketplace and Open VSX uploads run in Publish via OIDC trusted
publishing using the VSIX from the release. The reports record the checks
performed; they do not certify that no vulnerability or malware exists.

## Repository settings

<!-- repo-standards:begin security-settings. Copied from WilliamSmithEdward/repo-standards, templates/security/settings-block.md. Change it there; the weekly rescan fails a copy that differs. -->
- `main` accepts changes only through a pull request that passes
  **CI passed**, **Security passed** and **Malware scan passed**. The
  ruleset has no bypass, for the owner either, and refuses force-pushes and
  deleting the branch.
- A `v*` release tag cannot be moved or deleted once pushed, except by a
  repository admin.
- A workflow that uses an action not pinned to a full commit SHA fails to
  run. Workflow tokens are read-only unless a job is granted more for
  itself.
- Secret scanning with push protection, Dependabot alerts and security
  updates, and private vulnerability reporting are on.
<!-- repo-standards:end -->

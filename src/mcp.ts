/**
 * In-process, zero-dependency MCP Streamable HTTP server and VS Code
 * `McpServerDefinitionProvider` exposing OpenCSharp's live workspace index,
 * semantic navigation, diagnostics, refactoring, build, and test tools.
 *
 * Security model:
 * - Bound strictly to `127.0.0.1` on an ephemeral port (`0`) when MCP definitions are provided.
 * - Per-session 256-bit random Bearer token verified in constant time.
 * - Strict `Host` pinning (`127.0.0.1:<port>`) and `Origin` rejection.
 * - Request body cap (1 MB) and strict workspace-root path confinement.
 * - Workspace Trust enforced for mutations and external `dotnet` processes.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { organizeUsings, unusedUsingTargets } from './core/actions';
import { checkDoc } from './core/checks';
import { compileErrors } from './core/compile';
import { isRunnableProject, isTestProject } from './core/csproj';
import { formatCSharp } from './core/format';
import { compileGlob, matchesAny, type GlobMatcher } from './core/glob';
import { KEYWORDS } from './core/lexer';
import {
  DEFAULT_MCP_VERSION, handleMcpPayload, isPathInsideRoots, MAX_MCP_BODY_BYTES,
  negotiateProtocolVersion, sanitizeDotnetTestFilter, validateLoopbackHttpRequest,
  type McpResourceHandlers, type McpToolHandlers,
} from './core/mcp';
import { entryPointSpan, openDoc, type Doc } from './core/service';
import type { Sym } from './core/symbols';
import { buildDotnetTestFilter, discoverTests, parseTrx } from './core/testrunner';
import { parseMsBuildOutput } from './core/tools';
import { versionErrors } from './core/versions';
import {
  activeFolder, detectDotnetVersion, discoverDotnetSdks, dotnetEnvFor, dotnetExecutable,
  killProcessTree, saveDirtyCSharpFiles,
} from './launchpad';
import {
  decodeSource, isRealDocumentUri, offsetOf, rangeOf, readFileBounded, type Text, type Workspace,
} from './workspace';

const MAX_TRX_BYTES = 32 * 1024 * 1024;
const MAX_DIAG_OUTPUT = 500;
const MAX_SYMBOL_MEMBERS = 200;
const MAX_HIERARCHY_ITEMS = 200;
const MAX_INFLIGHT_HTTP = 16;
const MAX_CONCURRENT_DOTNET = 1;
const PROTECTED_WRITE_SEGMENTS = new Set(['bin', 'obj', '.git', 'node_modules', '.vs', 'testresults']);

function hasProtectedWriteSegment(uri: vscode.Uri): boolean {
  const norm = (uri.scheme === 'file' ? uri.fsPath : uri.path).replace(/\\/g, '/').toLowerCase();
  const segments = norm.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (PROTECTED_WRITE_SEGMENTS.has(segments[i])) return true;
  }
  return false;
}

interface McpHttpDefinitionLike {
  readonly label: string;
  readonly uri: vscode.Uri;
  readonly headers?: Record<string, string>;
  readonly version?: string;
}

type McpHttpCtor = new (
  label: string,
  uri: vscode.Uri,
  headers?: Record<string, string>,
  version?: string,
) => McpHttpDefinitionLike;

interface McpProviderLike {
  onDidChangeMcpServerDefinitions?: vscode.Event<void>;
  provideMcpServerDefinitions(token: vscode.CancellationToken): vscode.ProviderResult<McpHttpDefinitionLike[]>;
  resolveMcpServerDefinition?(
    server: McpHttpDefinitionLike,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<McpHttpDefinitionLike>;
}

export interface McpEndpointInfo {
  url: string;
  token: string;
  protocolVersion: string;
}

export interface McpController {
  disposables: vscode.Disposable[];
  ensureEndpoint(): Promise<McpEndpointInfo | undefined>;
  isRegistered(): boolean;
  provideCount(): number;
}

function realOrNormalized(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function workspaceRootPaths(): string[] {
  const roots: string[] = [];
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.scheme === 'file') {
      roots.push(realOrNormalized(f.uri.fsPath));
    }
  }
  return roots;
}

function displayPath(uri: vscode.Uri): string {
  if (uri.scheme === 'file') {
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    return vscode.workspace.asRelativePath(uri, multiRoot).replace(/\\/g, '/');
  }
  return uri.toString();
}

function lineSnippet(src: string, offset: number): string {
  const start = src.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  let end = src.indexOf('\n', offset);
  if (end < 0) end = src.length;
  return src.slice(start, end).replace(/\r$/, '').trim().slice(0, 200);
}

function summarizeSym(sym: Sym, doc?: Text): Record<string, unknown> {
  const uri = vscode.Uri.parse(sym.uri);
  const pos = doc ? rangeOf(doc, sym.nameSpan).start : undefined;
  return {
    name: sym.name,
    fqn: sym.fqn,
    kind: sym.kind,
    ...(sym.type ? { type: sym.type } : {}),
    ...(sym.container ? { container: sym.container } : {}),
    ...(sym.namespace ? { namespace: sym.namespace } : {}),
    ...(sym.modifiers.length > 0 ? { modifiers: sym.modifiers } : {}),
    ...(sym.params ? { params: sym.params.map((p) => (p.type ? `${p.type} ${p.name}` : p.name)) } : {}),
    ...(sym.deprecated ? { deprecated: true } : {}),
    ...(sym.doc?.summary || sym.doc?.value ? { doc: (sym.doc.summary ?? sym.doc.value ?? '').slice(0, 400) } : {}),
    file: displayPath(uri),
    ...(pos ? { line: pos.line + 1, column: pos.character + 1 } : {}),
  };
}

export function registerMcp(
  workspace: Workspace,
  log: vscode.LogOutputChannel,
  extensionVersion: string,
): McpController {
  let disposed = false;
  let server: Server | undefined;
  let boundPort = 0;
  let authToken = '';
  let startPromise: Promise<McpEndpointInfo | undefined> | undefined;
  let inflightHttp = 0;
  let activeDotnetOps = 0;
  const activeChildren = new Set<ChildProcess>();
  const diagExcludeCache = new Map<string, GlobMatcher[]>();
  const changedEmitter = new vscode.EventEmitter<void>();

  const isEnabled = (): boolean => (
    vscode.workspace.getConfiguration('opencsharp').get<boolean>('mcp.enable', true)
  );

  const getDiagExcludes = (cfg: vscode.WorkspaceConfiguration): GlobMatcher[] => {
    const globs = cfg.get<string[]>('diagnostics.exclude', ['**/bin/**', '**/obj/**', '**/*.Designer.cs', '**/*.g.cs', '**/*.g.i.cs']);
    const key = globs.join('\0');
    let list = diagExcludeCache.get(key);
    if (!list) {
      list = globs.map(compileGlob);
      diagExcludeCache.set(key, list);
    }
    return list;
  };

  /** Resolves a user/agent-supplied path strictly inside open workspace folders or open workspace C# editors. */
  const resolveWorkspaceFileUri = (rawPath: string, allowStub = false): vscode.Uri => {
    const trimmed = rawPath.trim();
    if (!trimmed) throw new Error('File path must not be empty.');

    const roots = workspaceRootPaths();
    const normInput = trimmed.replace(/\\/g, '/');
    const normInputLower = normInput.toLowerCase();

    // Direct match against currently open real C# documents confined to workspace roots (or untitled/remote)
    for (const td of vscode.workspace.textDocuments) {
      if (td.isClosed || td.languageId !== 'csharp' || !isRealDocumentUri(td.uri)) continue;
      if (!allowStub && workspace.isStubUri(td.uri)) continue;
      if (td.uri.scheme === 'file' && !isPathInsideRoots(realOrNormalized(td.uri.fsPath), roots)) continue;
      if (
        td.uri.toString() === trimmed
        || (td.uri.scheme === 'file' && (
          displayPath(td.uri).toLowerCase() === normInputLower
          || vscode.workspace.asRelativePath(td.uri, false).replace(/\\/g, '/').toLowerCase() === normInputLower
        ))
      ) {
        return td.uri;
      }
    }

    let candidatePath: string | undefined;
    if (trimmed.startsWith('file://')) {
      candidatePath = vscode.Uri.parse(trimmed).fsPath;
    } else if (isAbsolute(trimmed)) {
      candidatePath = trimmed;
    } else {
      const localFolders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
      if (localFolders.length === 0) {
        throw new Error(`No local workspace folder is open to resolve '${trimmed}'.`);
      }
      // Support multi-root `<folderName>/relative/path` prefixes first
      if (localFolders.length > 1) {
        const slash = normInput.indexOf('/');
        if (slash > 0) {
          const prefix = normInput.slice(0, slash).toLowerCase();
          const rest = normInput.slice(slash + 1);
          const matchedFolder = localFolders.find((f) => f.name.toLowerCase() === prefix);
          if (matchedFolder) {
            candidatePath = resolve(matchedFolder.uri.fsPath, rest);
          }
        }
      }
      // Next try active folder, then other roots where the target exists
      if (!candidatePath) {
        const active = activeFolder();
        const ordered = active && active.uri.scheme === 'file'
          ? [active, ...localFolders.filter((f) => f.uri.toString() !== active.uri.toString())]
          : localFolders;
        for (const f of ordered) {
          const trial = resolve(f.uri.fsPath, trimmed);
          if (isPathInsideRoots(trial, roots) && existsSync(trial)) {
            candidatePath = trial;
            break;
          }
        }
        if (!candidatePath) {
          candidatePath = resolve(ordered[0].uri.fsPath, trimmed);
        }
      }
    }

    // Two-stage confinement: check lexical path BEFORE touching filesystem, then re-verify after realpath
    const lexical = resolve(candidatePath);
    if (!isPathInsideRoots(lexical, roots)) {
      throw new Error(`Path '${trimmed}' is outside the open workspace folders.`);
    }
    const resolvedReal = realOrNormalized(lexical);
    if (!isPathInsideRoots(resolvedReal, roots)) {
      throw new Error(`Path '${trimmed}' resolves outside the open workspace folders.`);
    }
    const uri = vscode.Uri.file(resolvedReal);
    if (!allowStub && workspace.isStubUri(uri)) {
      throw new Error('Bundled stub files cannot be targeted for this operation.');
    }
    return uri;
  };

  const resolveTextForUri = async (uriStr: string, cache?: Map<string, Text | undefined>): Promise<Text | undefined> => {
    if (cache?.has(uriStr)) return cache.get(uriStr);
    const openTd = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uriStr);
    if (openTd) {
      const d = workspace.doc(openTd);
      cache?.set(uriStr, d);
      return d;
    }
    try {
      const uri = vscode.Uri.parse(uriStr);
      const limit = Math.max(workspace.maxFileSize(uri), 2_500_000);
      let src: string;
      if (uri.scheme === 'file') {
        const buf = await readFileBounded(uri.fsPath, limit);
        if (!buf) {
          cache?.set(uriStr, undefined);
          return undefined;
        }
        src = decodeSource(buf);
      } else {
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.byteLength > limit) {
          cache?.set(uriStr, undefined);
          return undefined;
        }
        src = decodeSource(bytes);
      }
      const text: Text = { src };
      cache?.set(uriStr, text);
      return text;
    } catch {
      cache?.set(uriStr, undefined);
      return undefined;
    }
  };

  const loadLiveDoc = async (uri: vscode.Uri): Promise<{ doc: Doc; isOpen: boolean; isDirty: boolean; td?: vscode.TextDocument }> => {
    const uriStr = uri.toString();
    const openTd = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uriStr);
    if (openTd) {
      return { doc: workspace.doc(openTd), isOpen: true, isDirty: openTd.isDirty, td: openTd };
    }
    const limit = Math.max(workspace.maxFileSize(uri), 2_500_000);
    let src: string;
    if (uri.scheme === 'file') {
      const buf = await readFileBounded(uri.fsPath, limit);
      if (!buf) throw new Error(`File '${displayPath(uri)}' could not be read or exceeds the size limit.`);
      src = decodeSource(buf);
    } else {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.byteLength > limit) throw new Error(`File '${displayPath(uri)}' exceeds the size limit.`);
      src = decodeSource(bytes);
    }
    return {
      doc: openDoc(uriStr, src, false, workspace.activeDefines(uri)),
      isOpen: false,
      isDirty: false,
    };
  };

  const resolveSymbolTarget = async (args: Record<string, unknown>): Promise<{
    sym?: Sym;
    overloads?: readonly Sym[];
    localName?: string;
    doc?: Doc;
    offset?: number;
  }> => {
    await workspace.ready;
    workspace.flush();
    const fileArg = typeof args.file === 'string' ? args.file : undefined;
    const symbolArg = typeof args.symbol === 'string' ? args.symbol.trim() : undefined;

    if (fileArg) {
      if (typeof args.line !== 'number' || typeof args.column !== 'number') {
        throw new Error('Both line and column (1-based) are required when specifying file.');
      }
      const uri = resolveWorkspaceFileUri(fileArg);
      const { doc } = await loadLiveDoc(uri);
      if (!doc.src) return {};
      const off = offsetOf(doc, new vscode.Position(args.line - 1, args.column - 1));
      const res = workspace.service.resolve(doc, off);
      if (!res) return { doc, offset: off };
      const overloads = res.sym && (res.sym.kind === 'method' || res.sym.kind === 'constructor')
        ? workspace.index.byFqnAll(res.sym.fqn).filter((s) => s.kind === res.sym!.kind)
        : undefined;
      return { sym: res.sym, overloads, localName: res.local?.name, doc, offset: off };
    }

    if (!symbolArg) {
      throw new Error('Provide either { file, line, column } or { symbol }.');
    }

    const TYPE_KINDS = new Set(['class', 'record', 'struct', 'interface', 'enum', 'delegate']);
    const pickBest = (list: readonly Sym[], preferType = false): Sym | undefined => {
      const nonStub = list.filter((s) => !workspace.index.files.get(s.uri)?.isStub);
      const pool = nonStub.length > 0 ? nonStub : list;
      if (preferType) {
        const typeHit = pool.find((s) => TYPE_KINDS.has(s.kind));
        if (typeHit) return typeHit;
      }
      return pool.find((s) => s.kind !== 'constructor') ?? pool[0];
    };

    const exactAll = workspace.index.byFqnAll(symbolArg);
    const exact = pickBest(exactAll, true);
    if (exact) {
      const overloads = exact.kind === 'method' || exact.kind === 'constructor'
        ? exactAll.filter((s) => s.kind === exact.kind)
        : undefined;
      return { sym: exact, overloads };
    }

    if (symbolArg.includes('.')) {
      const dot = symbolArg.lastIndexOf('.');
      const ownerName = symbolArg.slice(0, dot);
      const memberName = symbolArg.slice(dot + 1);
      const owner = pickBest(workspace.index.byFqnAll(ownerName), true) ?? pickBest(workspace.index.byShortAll(ownerName), true);
      if (owner) {
        const memberAll = workspace.index.membersNamed(owner, memberName, true);
        const member = pickBest(memberAll);
        if (member) {
          const overloads = member.kind === 'method' || member.kind === 'constructor'
            ? memberAll.filter((s) => s.kind === member.kind)
            : undefined;
          return { sym: member, overloads };
        }
      }
    }

    const byShortAll = workspace.index.byShortAll(symbolArg);
    const byShort = pickBest(byShortAll, true);
    if (byShort) {
      const overloads = byShort.kind === 'method' || byShort.kind === 'constructor'
        ? byShortAll.filter((s) => s.fqn === byShort.fqn && s.kind === byShort.kind)
        : undefined;
      return { sym: byShort, overloads };
    }
    return {};
  };

  const evaluateDocDiagnostics = (uri: vscode.Uri, doc: Doc): {
    file: string;
    line: number;
    column: number;
    endLine: number;
    endColumn: number;
    severity: 'error' | 'warning' | 'information' | 'hint';
    code: string;
    source: string;
    message: string;
  }[] => {
    const out: {
      file: string;
      line: number;
      column: number;
      endLine: number;
      endColumn: number;
      severity: 'error' | 'warning' | 'information' | 'hint';
      code: string;
      source: string;
      message: string;
    }[] = [];
    if (!doc.src) return out;
    const file = displayPath(uri);
    const pushRange = (
      span: { start: number; end: number },
      severity: 'error' | 'warning' | 'information' | 'hint',
      code: string,
      message: string,
    ): void => {
      if (out.length >= MAX_DIAG_OUTPUT) return;
      const r = rangeOf(doc, span);
      out.push({
        file,
        line: r.start.line + 1,
        column: r.start.character + 1,
        endLine: r.end.line + 1,
        endColumn: r.end.character + 1,
        severity,
        code,
        source: 'OpenCSharp',
        message,
      });
    };

    for (const e of doc.errors) pushRange(e, 'error', 'syntax', e.message);
    if (doc.errors.length === 0) {
      for (const ce of compileErrors(doc.ast)) pushRange(ce, 'error', 'compile', ce.message);
      const targetVer = workspace.targetVersion(uri);
      if (targetVer) {
        for (const ve of versionErrors(doc.ast, doc.tokens, targetVer)) pushRange(ve, 'error', 'lang-version', ve.message);
      }
      const cfg = vscode.workspace.getConfiguration('opencsharp', uri);
      const problems = checkDoc(doc, workspace.service, {
        problems: cfg.get<boolean>('diagnostics.problems', true),
        severity: cfg.get<Record<string, string>>('diagnostics.severity', {}),
      });
      for (const p of problems) pushRange(p.span, p.severity, p.code, p.message);
    }
    return out;
  };

  const runDotnetProcess = (
    cmd: string,
    args: string[],
    cwd: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    if (activeDotnetOps >= MAX_CONCURRENT_DOTNET) {
      return Promise.reject(new Error('Another dotnet build or test operation is already in progress. Wait for it to complete and retry.'));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Operation cancelled by client disconnect.'));
    }
    activeDotnetOps++;
    const extraEnv = dotnetEnvFor(cmd);
    return new Promise((res) => {
      let child: ChildProcess | undefined;
      const onAbort = (): void => {
        if (child) killProcessTree(child);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child = execFile(
        cmd,
        args,
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
        },
        (err, stdout, stderr) => {
          signal?.removeEventListener('abort', onAbort);
          if (child) activeChildren.delete(child);
          activeDotnetOps = Math.max(0, activeDotnetOps - 1);
          const code = err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : (err ? 1 : 0);
          res({ exitCode: code, stdout: stdout ?? '', stderr: stderr ?? '' });
        },
      );
      activeChildren.add(child);
    });
  };

  const hasSolutionInDir = (dir: string): boolean => {
    try {
      return readdirSync(dir).some((f) => /\.(?:sln|slnx)$/i.test(f));
    } catch {
      return false;
    }
  };

  /**
   * Resolves a build or test target strictly against indexed workspace `.csproj` files,
   * known solution files, or open workspace folders so unvalidated HTTP strings never
   * reach `dotnet` arguments directly.
   */
  const resolveProjectDirOrFile = (
    projectArg: unknown,
    kind: 'build' | 'test',
  ): { cwd: string; projectFile?: string } => {
    const knownProjects = [...workspace.index.projects.values()].map((p) => {
      const fsPath = realOrNormalized(vscode.Uri.parse(p.uri).fsPath);
      return { proj: p, fsPath, dir: realOrNormalized(dirname(fsPath)) };
    });
    const normCmp = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

    if (typeof projectArg === 'string' && projectArg.trim()) {
      const raw = projectArg.trim();
      // Allow direct match by project name (e.g., "SampleApp.Tests")
      const byName = knownProjects.find((p) => p.proj.name.toLowerCase() === raw.toLowerCase());
      if (byName) return { cwd: byName.dir, projectFile: byName.fsPath };

      const uri = resolveWorkspaceFileUri(raw);
      const targetNorm = normCmp(realOrNormalized(uri.fsPath));
      const exactProj = knownProjects.find((p) => normCmp(p.fsPath) === targetNorm);
      if (exactProj) return { cwd: exactProj.dir, projectFile: exactProj.fsPath };
      const exactDir = knownProjects.find((p) => normCmp(p.dir) === targetNorm);
      if (exactDir) return { cwd: exactDir.dir, projectFile: exactDir.fsPath };

      const folderMatch = (vscode.workspace.workspaceFolders ?? [])
        .filter((f) => f.uri.scheme === 'file')
        .find((f) => normCmp(realOrNormalized(f.uri.fsPath)) === targetNorm);
      if (folderMatch) return { cwd: realOrNormalized(folderMatch.uri.fsPath) };

      if (/\.(?:sln|slnx)$/i.test(uri.fsPath) && existsSync(uri.fsPath)) {
        const slnReal = realOrNormalized(uri.fsPath);
        return { cwd: dirname(slnReal), projectFile: slnReal };
      }
      if (existsSync(uri.fsPath) && statSync(uri.fsPath).isDirectory()) {
        const dirReal = realOrNormalized(uri.fsPath);
        if (hasSolutionInDir(dirReal)) return { cwd: dirReal };
      }
      throw new Error(`Project or solution '${raw}' was not found in the indexed workspace.`);
    }

    const folder = activeFolder() ?? vscode.workspace.workspaceFolders?.[0];
    const folderDir = folder && folder.uri.scheme === 'file' ? realOrNormalized(folder.uri.fsPath) : undefined;

    if (kind === 'test') {
      const testProjs = knownProjects.filter((p) => isTestProject(p.proj));
      if (testProjs.length === 1) {
        return { cwd: testProjs[0].dir, projectFile: testProjs[0].fsPath };
      }
      if (folderDir && hasSolutionInDir(folderDir)) {
        return { cwd: folderDir };
      }
      if (testProjs.length > 0) {
        return { cwd: testProjs[0].dir, projectFile: testProjs[0].fsPath };
      }
    } else {
      if (folderDir && knownProjects.length > 1 && hasSolutionInDir(folderDir)) {
        return { cwd: folderDir };
      }
      const startup = workspace.startupProject();
      if (startup) {
        return { cwd: startup.dir, projectFile: vscode.Uri.parse(startup.proj.uri).fsPath };
      }
    }

    if (!folderDir) {
      throw new Error('No local workspace folder is open.');
    }
    return { cwd: folderDir };
  };

  const buildWorkspaceOverview = async (): Promise<Record<string, unknown>> => {
    await workspace.ready;
    workspace.flush();
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({
      name: f.name,
      path: f.uri.scheme === 'file' ? f.uri.fsPath : f.uri.toString(),
    }));
    const sdks = vscode.workspace.isTrusted
      ? (await discoverDotnetSdks(activeFolder()?.uri)).map((s) => ({ version: s.version, major: s.major, executable: s.executable }))
      : [];
    const startup = workspace.startupProject();
    const projects = [...workspace.index.projects.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({
        name: p.name,
        file: displayPath(vscode.Uri.parse(p.uri)),
        sdk: p.sdk,
        outputType: p.outputType,
        runnable: isRunnableProject(p),
        isTestProject: isTestProject(p),
        targetFrameworks: p.targetFrameworks,
        langVersion: p.langVersion,
        nullable: p.nullable,
        implicitUsings: p.implicitUsings,
        defineConstants: p.defineConstants ?? [],
        projectReferences: p.projectRefs.map((r) => r.include),
        packages: p.packages.map((pkg) => ({ name: pkg.name, version: pkg.version })),
      }));
    return {
      trusted: vscode.workspace.isTrusted,
      folders,
      index: {
        workspaceFiles: workspace.workspaceFileCount,
        workspaceSymbols: workspace.workspaceSymbolCount,
        stubSymbols: workspace.index.stubSymbolCount,
        projectCount: workspace.index.projects.size,
      },
      ...(workspace.activeTfm ? { activeTfm: workspace.activeTfm } : {}),
      availableTfms: workspace.availableTfms(),
      ...(startup ? { startupProject: startup.proj.name } : {}),
      sdks,
      projects,
    };
  };

  const buildDiagnosticsSnapshot = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    await workspace.ready;
    workspace.flush();
    const severityFilter = typeof args.severity === 'string' ? args.severity : 'all';
    const includeBuild = args.includeBuild !== false;
    const limit = typeof args.limit === 'number' ? Math.min(500, Math.max(1, args.limit)) : 100;

    type DiagRow = {
      file: string;
      line: number;
      column: number;
      endLine: number;
      endColumn: number;
      severity: 'error' | 'warning' | 'information' | 'hint';
      code: string;
      source: string;
      message: string;
    };

    const all: DiagRow[] = [];
    const seen = new Set<string>();
    const mapVsSeverity = (sev: vscode.DiagnosticSeverity): DiagRow['severity'] => (
      sev === vscode.DiagnosticSeverity.Error ? 'error'
        : sev === vscode.DiagnosticSeverity.Warning ? 'warning'
          : sev === vscode.DiagnosticSeverity.Information ? 'information'
            : 'hint'
    );
    const matchesSeverity = (sev: DiagRow['severity']): boolean => (
      severityFilter === 'all'
        || (severityFilter === 'error' && sev === 'error')
        || (severityFilter === 'warning' && (sev === 'error' || sev === 'warning'))
    );
    const pushUnique = (d: DiagRow): void => {
      if (!matchesSeverity(d.severity)) return;
      const key = `${d.file}|${d.line}|${d.column}|${d.source}|${d.code}|${d.message}`;
      if (seen.has(key)) return;
      seen.add(key);
      all.push(d);
    };

    const pushBuildDiagsForUri = (uri: vscode.Uri): void => {
      if (!includeBuild) return;
      for (const d of vscode.languages.getDiagnostics(uri)) {
        if (d.source !== 'dotnet build') continue;
        const code = typeof d.code === 'object' && d.code !== null ? String(d.code.value) : String(d.code ?? 'build');
        pushUnique({
          file: displayPath(uri),
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          endLine: d.range.end.line + 1,
          endColumn: d.range.end.character + 1,
          severity: mapVsSeverity(d.severity),
          code,
          source: 'dotnet build',
          message: d.message,
        });
      }
    };

    if (typeof args.file === 'string' && args.file.trim()) {
      const uri = resolveWorkspaceFileUri(args.file);
      const { doc } = await loadLiveDoc(uri);
      for (const d of evaluateDocDiagnostics(uri, doc)) pushUnique(d);
      pushBuildDiagsForUri(uri);
    } else {
      const evaluatedUris = new Set<string>();
      for (const td of vscode.workspace.textDocuments) {
        if (td.isClosed || td.languageId !== 'csharp' || !isRealDocumentUri(td.uri) || workspace.isStubUri(td.uri) || workspace.excluded(td.uri)) {
          continue;
        }
        const cfg = vscode.workspace.getConfiguration('opencsharp', td.uri);
        if (!cfg.get<boolean>('diagnostics.enable', true)) continue;
        if (matchesAny(td.uri.fsPath || td.uri.path, getDiagExcludes(cfg))) continue;
        evaluatedUris.add(td.uri.toString());
        for (const d of evaluateDocDiagnostics(td.uri, workspace.doc(td))) pushUnique(d);
        pushBuildDiagsForUri(td.uri);
      }
      for (const [uri, list] of vscode.languages.getDiagnostics()) {
        if (!isRealDocumentUri(uri) || workspace.isStubUri(uri)) continue;
        const uriStr = uri.toString();
        for (const d of list) {
          if (d.source === 'OpenCSharp' && evaluatedUris.has(uriStr)) continue;
          if (d.source !== 'OpenCSharp' && !(includeBuild && d.source === 'dotnet build')) continue;
          const code = typeof d.code === 'object' && d.code !== null ? String(d.code.value) : String(d.code ?? '');
          pushUnique({
            file: displayPath(uri),
            line: d.range.start.line + 1,
            column: d.range.start.character + 1,
            endLine: d.range.end.line + 1,
            endColumn: d.range.end.character + 1,
            severity: mapVsSeverity(d.severity),
            code,
            source: d.source ?? 'OpenCSharp',
            message: d.message,
          });
        }
      }
    }

    const errorCount = all.filter((d) => d.severity === 'error').length;
    const warningCount = all.filter((d) => d.severity === 'warning').length;
    const truncated = all.length > limit;
    const diagnostics = truncated ? all.slice(0, limit) : all;
    return {
      totalReturned: diagnostics.length,
      truncated,
      errorCount,
      warningCount,
      diagnostics,
    };
  };

  const buildTestList = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    await workspace.ready;
    workspace.flush();
    const targetUri = typeof args.file === 'string' && args.file.trim()
      ? resolveWorkspaceFileUri(args.file).toString()
      : undefined;
    const filter = typeof args.filter === 'string' ? args.filter.trim().toLowerCase() : '';
    const textCache = new Map<string, Text | undefined>();
    const tests: Record<string, unknown>[] = [];

    for (const info of workspace.index.files.values()) {
      if (info.isStub) continue;
      if (targetUri && info.uri !== targetUri) continue;
      const discovered = discoverTests(info);
      if (discovered.length === 0) continue;
      const text = await resolveTextForUri(info.uri, textCache);
      const uri = vscode.Uri.parse(info.uri);
      const file = displayPath(uri);
      for (const t of discovered) {
        if (filter && !t.id.toLowerCase().includes(filter) && !t.className.toLowerCase().includes(filter) && !t.methodName.toLowerCase().includes(filter)) {
          continue;
        }
        const pos = text ? rangeOf(text, t.span).start : undefined;
        tests.push({
          id: t.id,
          className: t.className,
          methodName: t.methodName,
          framework: t.framework,
          file,
          ...(pos ? { line: pos.line + 1 } : {}),
        });
      }
    }

    return { totalCount: tests.length, tests };
  };

  const toolHandlers: McpToolHandlers = {
    csharp_workspace_overview: () => buildWorkspaceOverview(),

    csharp_search_symbols: async (args) => {
      await workspace.ready;
      const includeStubs = args.includeStubs === true;
      if (includeStubs) await workspace.ensureStubs();
      workspace.flush();
      const query = String(args.query ?? '').trim().toLowerCase();
      const kind = typeof args.kind === 'string' ? args.kind : undefined;
      const limit = typeof args.limit === 'number' ? Math.min(200, Math.max(1, args.limit)) : 50;

      const matched: Sym[] = [];
      let truncated = false;
      const visit = (sym: Sym): void => {
        if (matched.length > limit) return;
        if ((!kind || sym.kind === kind) && (!query || sym.name.toLowerCase().includes(query) || sym.fqn.toLowerCase().includes(query))) {
          if (matched.length === limit) {
            truncated = true;
            return;
          }
          matched.push(sym);
        }
        if (sym.members) {
          for (const m of sym.members) visit(m);
        }
      };

      for (const info of workspace.index.files.values()) {
        if (info.isStub && !includeStubs) continue;
        for (const s of info.symbols) visit(s);
        if (truncated) break;
      }

      const textCache = new Map<string, Text | undefined>();
      const symbols: Record<string, unknown>[] = [];
      for (const s of matched) {
        const isStub = workspace.index.files.get(s.uri)?.isStub === true;
        const text = isStub ? undefined : await resolveTextForUri(s.uri, textCache);
        symbols.push(summarizeSym(s, text));
      }
      return { totalReturned: symbols.length, truncated, symbols };
    },

    csharp_inspect_symbol: async (args) => {
      await workspace.ensureStubs();
      const target = await resolveSymbolTarget(args);
      const includeInherited = args.includeInherited !== false;
      if (!target.sym && !target.localName) {
        return { found: false };
      }
      const hover = target.doc && target.offset !== undefined
        ? workspace.service.hover(target.doc, target.offset)?.markdown
        : undefined;

      if (!target.sym) {
        return {
          found: true,
          symbol: { name: target.localName, kind: 'local' },
          ...(hover ? { hover } : {}),
        };
      }

      const sym = target.sym;
      const isStub = workspace.index.files.get(sym.uri)?.isStub === true;
      const textCache = new Map<string, Text | undefined>();
      const declText = isStub ? undefined : await resolveTextForUri(sym.uri, textCache);
      const isType = ['class', 'record', 'struct', 'interface', 'enum'].includes(sym.kind);
      const members = isType
        ? workspace.index.membersOf(sym, includeInherited).slice(0, MAX_SYMBOL_MEMBERS).map((m) => ({
          name: m.name,
          kind: m.kind,
          ...(m.type ? { type: m.type } : {}),
          ...(m.container ? { container: m.container } : {}),
          ...(m.modifiers.length > 0 ? { modifiers: m.modifiers } : {}),
          ...(m.params ? { params: m.params.map((p) => (p.type ? `${p.type} ${p.name}` : p.name)) } : {}),
          ...(m.deprecated ? { deprecated: true } : {}),
          ...(m.doc?.summary || m.doc?.value ? { doc: (m.doc.summary ?? m.doc.value ?? '').slice(0, 200) } : {}),
        }))
        : undefined;

      const bases = isType
        ? [...new Set(workspace.index.byFqnAll(sym.fqn).flatMap((p) => p.bases ?? []))]
        : undefined;

      const overloads = target.overloads && target.overloads.length > 1
        ? await Promise.all(target.overloads.slice(0, 32).map(async (ov) => {
          const ovStub = workspace.index.files.get(ov.uri)?.isStub === true;
          const ovText = ovStub ? undefined : await resolveTextForUri(ov.uri, textCache);
          return summarizeSym(ov, ovText);
        }))
        : undefined;

      const effectiveHover = hover ?? (() => {
        const mods = sym.modifiers.length > 0 ? `${sym.modifiers.join(' ')} ` : '';
        const params = sym.params ? `(${sym.params.map((p) => (p.type ? `${p.type} ${p.name}` : p.name)).join(', ')})` : '';
        const sig = sym.kind === 'method'
          ? `${mods}${sym.type ?? 'void'} ${sym.fqn}${params}`
          : sym.kind === 'constructor'
            ? `${mods}${sym.fqn}${params}`
            : sym.type
              ? `${mods}${sym.type} ${sym.fqn}`
              : `${mods}${sym.kind} ${sym.fqn}`;
        const docText = sym.doc?.summary ?? sym.doc?.value;
        return docText ? `\`\`\`csharp\n${sig}\n\`\`\`\n\n${docText}` : `\`\`\`csharp\n${sig}\n\`\`\``;
      })();

      return {
        found: true,
        symbol: summarizeSym(sym, declText),
        hover: effectiveHover,
        ...(bases && bases.length > 0 ? { bases } : {}),
        ...(members ? { members } : {}),
        ...(overloads ? { overloads } : {}),
      };
    },

    csharp_find_references: async (args, signal) => {
      const target = await resolveSymbolTarget(args);
      const includeDeclaration = args.includeDeclaration !== false;
      const limit = typeof args.limit === 'number' ? Math.min(500, Math.max(1, args.limit)) : 100;

      if (!target.sym && !target.localName) {
        return { found: false, totalReturned: 0, truncated: false, references: [] };
      }

      if (target.localName && target.doc && target.offset !== undefined) {
        const hits = workspace.service.highlights(target.doc, target.offset);
        const uri = vscode.Uri.parse(target.doc.uri);
        const file = displayPath(uri);
        const sliced = hits.slice(0, limit);
        return {
          found: true,
          target: target.localName,
          totalReturned: sliced.length,
          truncated: hits.length > limit,
          references: sliced.map((h) => {
            const pos = rangeOf(target.doc!, h.span).start;
            return {
              file,
              line: pos.line + 1,
              column: pos.character + 1,
              write: h.write,
              preview: lineSnippet(target.doc!.src, h.span.start),
            };
          }),
        };
      }

      const sym = target.sym!;
      const allowed = workspace.service.allowedContainersFor(sym);
      const seen = new Set<string>();
      const refs: Record<string, unknown>[] = [];
      let truncated = false;
      const cts = new vscode.CancellationTokenSource();
      const onAbort = (): void => cts.cancel();
      if (signal?.aborted) cts.cancel();
      else signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await workspace.visitCandidateDocs(sym.name, (d) => {
          const uri = vscode.Uri.parse(d.uri);
          const file = displayPath(uri);
          for (const h of workspace.service.referencesInDoc(sym, d, includeDeclaration, allowed, seen)) {
            if (refs.length >= limit) {
              truncated = true;
              cts.cancel();
              return;
            }
            const pos = rangeOf(d, h.span).start;
            refs.push({
              file,
              line: pos.line + 1,
              column: pos.character + 1,
              preview: lineSnippet(d.src, h.span.start),
            });
          }
        }, cts.token);
      } finally {
        signal?.removeEventListener('abort', onAbort);
        cts.dispose();
      }

      return {
        found: true,
        target: sym.fqn,
        totalReturned: refs.length,
        truncated,
        references: refs,
      };
    },

    csharp_type_hierarchy: async (args) => {
      const target = await resolveSymbolTarget(args);
      const sym = target.sym;
      if (!sym || !['class', 'struct', 'interface', 'enum', 'record', 'delegate'].includes(sym.kind)) {
        return { found: false, supertypes: [], subtypes: [] };
      }

      const textCache = new Map<string, Text | undefined>();
      const isStub = (s: Sym): boolean => workspace.index.files.get(s.uri)?.isStub === true;
      const typeText = isStub(sym) ? undefined : await resolveTextForUri(sym.uri, textCache);

      const seenBases = new Set<string>([sym.fqn]);
      const supertypes: Record<string, unknown>[] = [];
      const parts = workspace.index.byFqnAll(sym.fqn);
      for (const p of parts.length > 0 ? parts : [sym]) {
        const pFile = workspace.index.files.get(p.uri);
        for (const rawBase of p.bases ?? []) {
          const base = workspace.index.resolveType(rawBase, pFile, p.container ?? p.namespace);
          if (!base || seenBases.has(base.fqn)) continue;
          seenBases.add(base.fqn);
          const d = isStub(base) ? undefined : await resolveTextForUri(base.uri, textCache);
          supertypes.push(summarizeSym(base, d));
        }
      }

      const subtypes: Record<string, unknown>[] = [];
      for (const sub of workspace.index.subtypesOf(sym)) {
        if (subtypes.length >= MAX_HIERARCHY_ITEMS) break;
        const d = isStub(sub) ? undefined : await resolveTextForUri(sub.uri, textCache);
        subtypes.push(summarizeSym(sub, d));
      }

      return {
        found: true,
        type: summarizeSym(sym, typeText),
        supertypes,
        subtypes,
      };
    },

    csharp_document_outline: async (args) => {
      await workspace.ready;
      workspace.flush();
      const uri = resolveWorkspaceFileUri(String(args.file ?? ''));
      const { doc, isOpen, isDirty } = await loadLiveDoc(uri);
      const mapSym = (s: Sym): Record<string, unknown> => {
        const full = rangeOf(doc, s.span);
        const sel = rangeOf(doc, s.nameSpan);
        return {
          name: s.name,
          fqn: s.fqn,
          kind: s.kind,
          ...(s.type ? { type: s.type } : {}),
          ...(s.modifiers.length > 0 ? { modifiers: s.modifiers } : {}),
          ...(s.params ? { params: s.params.map((p) => (p.type ? `${p.type} ${p.name}` : p.name)) } : {}),
          line: sel.start.line + 1,
          endLine: full.end.line + 1,
          ...(s.members && s.members.length > 0 ? { members: s.members.map(mapSym) } : {}),
        };
      };
      return {
        file: displayPath(uri),
        isOpen,
        isDirty,
        namespaces: doc.info.namespaces,
        usings: doc.info.usings.map((u) => ({
          target: u.target,
          ...(u.alias ? { alias: u.alias } : {}),
          ...(u.isStatic ? { isStatic: true } : {}),
          ...(u.isGlobal ? { isGlobal: true } : {}),
        })),
        hasEntryPoint: entryPointSpan(doc) !== undefined,
        symbols: doc.info.symbols.map(mapSym),
      };
    },

    csharp_get_diagnostics: (args) => buildDiagnosticsSnapshot(args),

    csharp_rename_symbol: async (args) => {
      await workspace.ready;
      workspace.flush();
      const dryRun = args.dryRun === true;
      if (!dryRun && !vscode.workspace.isTrusted) {
        throw new Error('Semantic rename is disabled in untrusted workspaces (use dryRun=true to preview).');
      }
      const newName = String(args.newName ?? '').trim();
      if (!/^@?[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || (!newName.startsWith('@') && KEYWORDS.has(newName))) {
        throw new Error(`'${newName}' is not a valid C# identifier.`);
      }

      const uri = resolveWorkspaceFileUri(String(args.file ?? ''));
      if (workspace.excluded(uri) || hasProtectedWriteSegment(uri)) {
        throw new Error(`Cannot rename symbols inside excluded file '${displayPath(uri)}'.`);
      }
      const openVersions = new Map<string, number>();
      const snapshotOpenVersion = (targetUri: vscode.Uri): void => {
        const key = targetUri.toString();
        if (openVersions.has(key)) return;
        const openTd = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === key);
        if (openTd) openVersions.set(key, openTd.version);
      };
      snapshotOpenVersion(uri);
      const { doc } = await loadLiveDoc(uri);
      if (!doc.src) throw new Error(`File '${displayPath(uri)}' is empty or unreadable.`);
      const off = offsetOf(doc, new vscode.Position(Number(args.line) - 1, Number(args.column) - 1));
      const target = workspace.service.prepareRenameTarget(doc, off, newName);
      if (!target) throw new Error('No renameable C# symbol found at the specified position.');
      if (target.kind === 'sym' && workspace.index.files.get(target.sym.uri)?.isStub) {
        throw new Error('Cannot rename symbols declared in bundled BCL or NuGet stubs.');
      }

      const wsEdit = new vscode.WorkspaceEdit();
      const byFile = new Map<string, { file: string; edits: { line: number; column: number }[] }>();
      let editCount = 0;

      const recordEdit = (targetUri: vscode.Uri, targetDoc: Text, span: { start: number; end: number }): void => {
        if (workspace.excluded(targetUri) || hasProtectedWriteSegment(targetUri)) return;
        snapshotOpenVersion(targetUri);
        const range = rangeOf(targetDoc, span);
        wsEdit.replace(targetUri, range, newName);
        const key = targetUri.toString();
        let entry = byFile.get(key);
        if (!entry) {
          entry = { file: displayPath(targetUri), edits: [] };
          byFile.set(key, entry);
        }
        entry.edits.push({ line: range.start.line + 1, column: range.start.character + 1 });
        editCount++;
      };

      if (target.kind === 'local') {
        for (const h of target.hits) recordEdit(uri, doc, h.span);
      } else {
        const seen = new Set<string>();
        await workspace.visitCandidateDocs(target.sym.name, (d) => {
          const dUri = vscode.Uri.parse(d.uri);
          for (const h of workspace.service.referencesInDoc(target.sym, d, true, target.allowedContainers, seen)) {
            recordEdit(dUri, d, h.span);
          }
        });
      }

      if (!dryRun) {
        for (const [key, ver] of openVersions) {
          const cur = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === key);
          if (!cur || cur.version !== ver) {
            throw new Error(`Aborted rename because '${displayPath(vscode.Uri.parse(key))}' was modified concurrently. Retry the rename.`);
          }
        }
      }
      const applied = dryRun ? false : await vscode.workspace.applyEdit(wsEdit);
      const oldName = target.kind === 'local'
        ? (target.hits[0] ? doc.src.slice(target.hits[0].span.start, target.hits[0].span.end) : '')
        : target.sym.name;
      return {
        applied,
        dryRun,
        oldName,
        newName,
        fileCount: byFile.size,
        editCount,
        files: [...byFile.values()],
      };
    },

    csharp_format_and_organize: async (args) => {
      if (!vscode.workspace.isTrusted) {
        throw new Error('Modifying C# files via MCP is disabled in untrusted workspaces.');
      }
      await workspace.ready;
      workspace.flush();
      const uri = resolveWorkspaceFileUri(String(args.file ?? ''));
      if (workspace.excluded(uri) || hasProtectedWriteSegment(uri)) {
        throw new Error(`Cannot modify excluded file '${displayPath(uri)}'.`);
      }
      const doOrganize = args.organizeUsings !== false;
      const doFormat = args.format !== false;
      const uriKey = uri.toString();
      const openBefore = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uriKey);
      const versionBefore = openBefore?.version;
      const { doc } = await loadLiveDoc(uri);
      if (!doc.src) throw new Error(`File '${displayPath(uri)}' is empty or unreadable.`);

      let text = doc.src;
      let usingsChanged = false;
      let formatted = false;

      if (doOrganize) {
        const edits = organizeUsings(doc, unusedUsingTargets(doc, workspace.service));
        if (edits.length > 0) {
          const sorted = [...edits].sort((a, b) => b.span.start - a.span.start);
          for (const e of sorted) {
            text = text.slice(0, e.span.start) + e.newText + text.slice(e.span.end);
          }
          usingsChanged = text !== doc.src;
        }
      }

      if (doFormat) {
        const cfg = vscode.workspace.getConfiguration('opencsharp', uri);
        const editorCfg = vscode.workspace.getConfiguration('editor', uri);
        const out = formatCSharp(text, {
          tabSize: editorCfg.get<number>('tabSize', 4),
          insertSpaces: editorCfg.get<boolean>('insertSpaces', true),
          braces: cfg.get<'allman' | 'kr' | 'keep'>('format.braces', 'allman'),
        }, workspace.activeDefines(uri));
        if (out && out !== text) {
          text = out;
          formatted = true;
        }
      }

      let changed = text !== doc.src;
      if (changed) {
        if (versionBefore !== undefined) {
          const cur = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uriKey);
          if (!cur || cur.version !== versionBefore) {
            throw new Error(`Aborted formatting because '${displayPath(uri)}' was modified concurrently. Retry the operation.`);
          }
        }
        const wsEdit = new vscode.WorkspaceEdit();
        wsEdit.replace(uri, rangeOf(doc, { start: 0, end: doc.src.length }), text);
        const applied = await vscode.workspace.applyEdit(wsEdit);
        changed = applied;
        if (!applied) {
          usingsChanged = false;
          formatted = false;
        }
      }

      return {
        file: displayPath(uri),
        changed,
        usingsChanged,
        formatted,
      };
    },

    csharp_list_tests: (args) => buildTestList(args),

    csharp_build_project: async (args, signal) => {
      if (!vscode.workspace.isTrusted) {
        throw new Error('Running dotnet build is disabled in untrusted workspaces.');
      }
      await workspace.ready;
      await saveDirtyCSharpFiles();
      const { cwd, projectFile } = resolveProjectDirOrFile(args.project, 'build');
      const exe = dotnetExecutable(vscode.Uri.file(cwd));
      const ver = await detectDotnetVersion(exe, cwd);
      if (!ver) {
        throw new Error(`Could not find a working .NET SDK executable ('${exe}'). Configure opencsharp.dotnet.executable or install the .NET SDK.`);
      }

      const cmdArgs = ['build'];
      if (projectFile) cmdArgs.push(projectFile);
      if (args.restore !== true) cmdArgs.push('--no-restore');
      cmdArgs.push('-v', 'q');

      const { exitCode, stdout, stderr } = await runDotnetProcess(exe, cmdArgs, cwd, signal);
      const combinedOutput = `${stdout}\n${stderr}`.trim();
      const parsed = parseMsBuildOutput(combinedOutput).slice(0, MAX_DIAG_OUTPUT);
      const diagnostics = parsed.map((d) => {
        const baseDir = d.project && isAbsolute(d.project) ? dirname(d.project) : cwd;
        const abs = resolve(baseDir, d.file);
        return {
          file: displayPath(vscode.Uri.file(abs)),
          line: d.line + 1,
          column: d.column + 1,
          severity: d.severity,
          code: d.code,
          message: d.message,
        };
      });
      return {
        succeeded: exitCode === 0,
        exitCode,
        cwd: displayPath(vscode.Uri.file(cwd)),
        errorCount: diagnostics.filter((d) => d.severity === 'error').length,
        warningCount: diagnostics.filter((d) => d.severity === 'warning').length,
        diagnostics,
        ...(exitCode !== 0 && diagnostics.length === 0 && combinedOutput ? { output: combinedOutput.slice(-2000) } : {}),
      };
    },

    csharp_run_tests: async (args, signal) => {
      if (!vscode.workspace.isTrusted) {
        throw new Error('Running dotnet test is disabled in untrusted workspaces.');
      }
      await workspace.ready;
      await saveDirtyCSharpFiles();
      const { cwd, projectFile } = resolveProjectDirOrFile(args.project, 'test');
      const exe = dotnetExecutable(vscode.Uri.file(cwd));
      const ver = await detectDotnetVersion(exe, cwd);
      if (!ver) {
        throw new Error(`Could not find a working .NET SDK executable ('${exe}'). Configure opencsharp.dotnet.executable or install the .NET SDK.`);
      }

      let safeFilter: string | undefined;
      if (typeof args.filter === 'string' && args.filter.trim()) {
        safeFilter = sanitizeDotnetTestFilter(args.filter);
        if (!safeFilter) {
          throw new Error('Invalid test filter: use only identifier, namespace, or method name characters (no filter operators or leading flags).');
        }
      }

      const trxDir = await mkdtemp(join(tmpdir(), 'opencsharp-mcp-trx-'));
      const trxPath = join(trxDir, 'results.trx');
      try {
        const cmdArgs = ['test'];
        if (projectFile) cmdArgs.push(projectFile);
        if (args.noBuild === true) cmdArgs.push('--no-build');
        if (safeFilter) {
          const filterExpr = buildDotnetTestFilter([safeFilter]);
          if (filterExpr) cmdArgs.push('--filter', filterExpr);
        }
        cmdArgs.push('--logger', 'trx;LogFileName=results.trx', '--results-directory', trxDir);

        const { exitCode, stdout, stderr } = await runDotnetProcess(exe, cmdArgs, cwd, signal);
        let parsedResults: ReturnType<typeof parseTrx> = [];
        if (existsSync(trxPath)) {
          const buf = await readFileBounded(trxPath, MAX_TRX_BYTES);
          if (buf) parsedResults = parseTrx(buf.toString('utf8'));
        }
        const passed = parsedResults.filter((r) => r.outcome === 'Passed').length;
        const failed = parsedResults.filter((r) => r.outcome === 'Failed').length;
        const skipped = parsedResults.filter((r) => r.outcome !== 'Passed' && r.outcome !== 'Failed').length;
        const combinedOutput = `${stdout}\n${stderr}`.trim();
        const buildDiagnostics = parsedResults.length === 0 && exitCode !== 0
          ? parseMsBuildOutput(combinedOutput).slice(0, 100).map((d) => {
            const baseDir = d.project && isAbsolute(d.project) ? dirname(d.project) : cwd;
            const abs = resolve(baseDir, d.file);
            return {
              file: displayPath(vscode.Uri.file(abs)),
              line: d.line + 1,
              column: d.column + 1,
              severity: d.severity,
              code: d.code,
              message: d.message,
            };
          })
          : undefined;
        return {
          succeeded: exitCode === 0 && failed === 0,
          exitCode,
          cwd: displayPath(vscode.Uri.file(cwd)),
          passed,
          failed,
          skipped,
          total: parsedResults.length,
          results: parsedResults.slice(0, 200).map((r) => ({
            name: r.testName,
            outcome: r.outcome,
            durationMs: r.durationMs,
            ...(r.message ? { message: r.message.slice(0, 2000) } : {}),
          })),
          ...(buildDiagnostics && buildDiagnostics.length > 0 ? { buildDiagnostics } : {}),
          ...(parsedResults.length === 0 && exitCode !== 0 && combinedOutput ? { output: combinedOutput.slice(-2000) } : {}),
        };
      } finally {
        await rm(trxDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };

  const resourceHandlers: McpResourceHandlers = {
    'opencsharp://workspace/overview': () => buildWorkspaceOverview(),
    'opencsharp://workspace/diagnostics': () => buildDiagnosticsSnapshot({}),
    'opencsharp://workspace/tests': () => buildTestList({}),
  };

  const readJsonBody = (req: IncomingMessage): Promise<{ ok: true; payload: unknown } | { ok: false; status: number; message: string }> => {
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_MCP_BODY_BYTES) {
      req.pause();
      return Promise.resolve({ ok: false, status: 413, message: 'Payload Too Large' });
    }
    return new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      let done = false;
      const onData = (chunk: Buffer): void => {
        if (tooLarge) return;
        total += chunk.length;
        if (total > MAX_MCP_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          req.pause();
          finish({ ok: false, status: 413, message: 'Payload Too Large' });
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = (): void => {
        if (tooLarge) return;
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) {
          finish({ ok: false, status: 400, message: 'Empty JSON body' });
          return;
        }
        try {
          finish({ ok: true, payload: JSON.parse(raw) });
        } catch {
          finish({ ok: false, status: 400, message: 'Parse error: invalid JSON' });
        }
      };
      const onError = (): void => finish({ ok: false, status: 400, message: 'Request stream error' });
      const onClose = (): void => {
        if (!req.complete) finish({ ok: false, status: 400, message: 'Client disconnected' });
      };
      const finish = (res: { ok: true; payload: unknown } | { ok: false; status: number; message: string }): void => {
        if (done) return;
        done = true;
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('close', onClose);
        resolveBody(res);
      };
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('close', onClose);
    });
  };

  const sendJson = (
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
    protocolVersion = DEFAULT_MCP_VERSION,
  ): void => {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'MCP-Protocol-Version': protocolVersion,
      ...extraHeaders,
    });
    res.end(json);
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const headerVer = typeof req.headers['mcp-protocol-version'] === 'string'
      ? negotiateProtocolVersion(req.headers['mcp-protocol-version'])
      : DEFAULT_MCP_VERSION;
    const check = validateLoopbackHttpRequest({
      method: req.method,
      url: req.url,
      host: req.headers.host,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
      boundPort,
      expectedToken: authToken,
    });
    if (!check.ok) {
      const headers: Record<string, string> = {};
      if (check.allow) headers.Allow = check.allow;
      if (check.wwwAuthenticate) headers['WWW-Authenticate'] = check.wwwAuthenticate;
      sendJson(res, check.status, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: check.error ?? 'Request rejected' },
      }, headers, headerVer);
      return;
    }

    if (inflightHttp >= MAX_INFLIGHT_HTTP) {
      sendJson(res, 429, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Too many concurrent MCP requests.' },
      }, { 'Retry-After': '1' }, headerVer);
      return;
    }

    inflightHttp++;
    const abortCtrl = new AbortController();
    const onReqClose = (): void => {
      if (!req.complete && !res.writableEnded) abortCtrl.abort();
    };
    const onResClose = (): void => {
      if (!res.writableEnded) abortCtrl.abort();
    };
    req.on('close', onReqClose);
    res.on('close', onResClose);
    try {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendJson(res, parsed.status, {
          jsonrpc: '2.0',
          id: null,
          error: { code: parsed.status === 400 ? -32700 : -32600, message: parsed.message },
        }, parsed.status === 413 ? { Connection: 'close' } : undefined, headerVer);
        if (parsed.status === 413) {
          res.once('finish', () => req.destroy());
        }
        return;
      }

      const response = await handleMcpPayload(parsed.payload, {
        version: extensionVersion,
        tools: toolHandlers,
        resources: resourceHandlers,
      }, abortCtrl.signal);

      if (res.writableEnded || abortCtrl.signal.aborted) return;

      const negotiated = (
        response !== null
        && !Array.isArray(response)
        && typeof response.result === 'object'
        && response.result !== null
        && typeof (response.result as { protocolVersion?: unknown }).protocolVersion === 'string'
      )
        ? (response.result as { protocolVersion: string }).protocolVersion
        : headerVer;

      if (response === null) {
        res.writeHead(202, {
          'Cache-Control': 'no-store',
          'MCP-Protocol-Version': negotiated,
        });
        res.end();
        return;
      }
      sendJson(res, 200, response, undefined, negotiated);
    } finally {
      req.off('close', onReqClose);
      res.off('close', onResClose);
      inflightHttp = Math.max(0, inflightHttp - 1);
    }
  };

  const stopServer = (): void => {
    const cur = server;
    server = undefined;
    boundPort = 0;
    authToken = '';
    startPromise = undefined;
    if (cur) {
      cur.close();
      if (typeof (cur as Server & { closeAllConnections?: () => void }).closeAllConnections === 'function') {
        (cur as Server & { closeAllConnections: () => void }).closeAllConnections();
      }
    }
  };

  const ensureEndpoint = async (): Promise<McpEndpointInfo | undefined> => {
    if (disposed || !isEnabled()) return undefined;
    if (server && boundPort > 0 && authToken) {
      return {
        url: `http://127.0.0.1:${boundPort}/mcp`,
        token: authToken,
        protocolVersion: DEFAULT_MCP_VERSION,
      };
    }
    if (startPromise) return startPromise;
    startPromise = new Promise<McpEndpointInfo | undefined>((resolveStart) => {
      const nextToken = randomBytes(32).toString('hex');
      const srv = createServer((req, res) => {
        void handleHttpRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32603, message: err instanceof Error ? err.message : 'Internal server error' },
            });
          } else {
            res.end();
          }
        });
      });
      srv.headersTimeout = 10_000;
      srv.requestTimeout = 135_000;
      srv.keepAliveTimeout = 5_000;
      srv.once('error', (err) => {
        log.warn(`OpenCSharp MCP loopback server failed to start: ${err.message}`);
        startPromise = undefined;
        resolveStart(undefined);
      });
      srv.listen(0, '127.0.0.1', () => {
        if (disposed || !isEnabled()) {
          srv.close();
          startPromise = undefined;
          resolveStart(undefined);
          return;
        }
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          srv.close();
          startPromise = undefined;
          resolveStart(undefined);
          return;
        }
        server = srv;
        boundPort = addr.port;
        authToken = nextToken;
        log.info(`OpenCSharp MCP server listening on http://127.0.0.1:${boundPort}/mcp`);
        resolveStart({
          url: `http://127.0.0.1:${boundPort}/mcp`,
          token: authToken,
          protocolVersion: DEFAULT_MCP_VERSION,
        });
      });
    });
    return startPromise;
  };

  const disposables: vscode.Disposable[] = [
    changedEmitter,
    new vscode.Disposable(() => {
      disposed = true;
      stopServer();
      diagExcludeCache.clear();
      for (const c of activeChildren) killProcessTree(c);
      activeChildren.clear();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (disposed) return;
      if (e.affectsConfiguration('opencsharp.diagnostics')) diagExcludeCache.clear();
      if (!e.affectsConfiguration('opencsharp.mcp.enable')) return;
      if (!isEnabled()) stopServer();
      changedEmitter.fire();
    }),
  ];

  // Runtime feature detection for VS Code 1.101+ MCP Server Definition Provider API
  const lm = (vscode as unknown as {
    lm?: {
      registerMcpServerDefinitionProvider?: (id: string, provider: McpProviderLike) => vscode.Disposable;
    };
    McpHttpServerDefinition?: McpHttpCtor;
  });

  let registered = false;
  let provideCalls = 0;
  if (typeof lm.lm?.registerMcpServerDefinitionProvider === 'function' && typeof lm.McpHttpServerDefinition === 'function') {
    const HttpDef = lm.McpHttpServerDefinition;
    const provider: McpProviderLike = {
      onDidChangeMcpServerDefinitions: changedEmitter.event,
      provideMcpServerDefinitions: async (token) => {
        provideCalls++;
        if (disposed || !isEnabled() || token?.isCancellationRequested) return [];
        const ep = await ensureEndpoint();
        if (!ep || disposed || !isEnabled() || token?.isCancellationRequested) return [];
        return [
          new HttpDef(
            'OpenCSharp C# & .NET',
            vscode.Uri.parse(ep.url),
            { Authorization: `Bearer ${ep.token}` },
            extensionVersion,
          ),
        ];
      },
      resolveMcpServerDefinition: async (def, token) => {
        if (token?.isCancellationRequested || disposed || !isEnabled()) {
          return undefined as unknown as McpHttpDefinitionLike;
        }
        const ep = await ensureEndpoint();
        if (!ep || token?.isCancellationRequested) return undefined as unknown as McpHttpDefinitionLike;
        return new HttpDef(
          def.label,
          vscode.Uri.parse(ep.url),
          { Authorization: `Bearer ${ep.token}` },
          def.version ?? extensionVersion,
        );
      },
    };
    disposables.push(lm.lm.registerMcpServerDefinitionProvider('opencsharp.mcp', provider));
    registered = true;
  }

  return {
    disposables,
    ensureEndpoint,
    isRegistered: () => registered,
    provideCount: () => provideCalls,
  };
}

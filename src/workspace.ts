/**
 * Keeps the core C# index synchronized with the workspace, bundled .NET BCL stubs,
 * `.csproj` project files, and open unsaved editors.
 */
import { existsSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';
import type { Span } from './core/ast';
import {
  definesForTfm, inferCSharpVersion, isRunnableProject, mergeBuildProps, parseBuildProps, parseCsProj,
  type BuildProps, type CsProjInfo,
} from './core/csproj';
import { compileGlob, matchesAny, type GlobMatcher } from './core/glob';
import { Index } from './core/index';
import { parseNugetXml } from './core/nuget';
import { isRealDocumentScheme, openDoc, Service, type Doc } from './core/service';
import type { FileInfo } from './core/symbols';
import { mayMention, wordFilter } from './core/words';

const BATCH = 64;
const FOLDER_SETTLE_MS = 1000;
const MAX_OPEN_DOC_BYTES = 2_500_000;
const MAX_PROJECT_BYTES = 2_000_000;
const MAX_NUGET_XML_BYTES = 4_000_000;
const MAX_NUGET_XML_FILES = 48;
const MAX_WATCH_BURST = 500;
const utf8Decoder = new TextDecoder('utf-8');
const utf16LeDecoder = new TextDecoder('utf-16le');

/**
 * Reads a file via a single open file descriptor (`open` -> `fh.stat` -> `fh.readFile`)
 * to avoid TOCTOU races and cap memory usage at `maxBytes`. Returns `undefined` if oversized.
 */
export async function readFileBounded(fsPath: string, maxBytes: number): Promise<Buffer | undefined> {
  const fh = await open(fsPath, 'r');
  try {
    const st = await fh.stat();
    if (st.size > maxBytes) return undefined;
    const buf = await fh.readFile();
    if (buf.byteLength > maxBytes) return undefined;
    return buf;
  } finally {
    await fh.close();
  }
}

/** Decodes raw file bytes handling UTF-16 LE/BE BOMs and UTF-8 BOM cleanly. */
export function decodeSource(buf: Uint8Array): string {
  if (buf.byteLength >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return utf16LeDecoder.decode(buf.subarray(2));
  }
  if (buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = new Uint8Array(buf.byteLength - 2);
    for (let i = 2; i + 1 < buf.byteLength; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return utf16LeDecoder.decode(swapped);
  }
  if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return utf8Decoder.decode(buf.subarray(3));
  }
  return utf8Decoder.decode(buf);
}

/**
 * True for real editable workspace documents (`file`, `untitled`, `vscode-remote`,
 * or any open workspace folder's URI scheme). Excludes virtual diff/snapshot/preview models
 * (such as Copilot Edits `chat-editing-snapshot-text-model:`, `vscode-chat-code-block:`, and `git:`).
 */
export function isRealDocumentUri(uri: vscode.Uri): boolean {
  if (isRealDocumentScheme(uri.scheme)) return true;
  return vscode.workspace.workspaceFolders?.some((f) => f.uri.scheme === uri.scheme) === true;
}

function emptyDoc(uri: string): Doc {
  return {
    uri,
    src: '',
    ast: { kind: 'CompilationUnit', usings: [], attributes: [], members: [], topLevelStmts: [], start: 0, end: 0 },
    tokens: [],
    comments: [],
    errors: [],
    info: { uri, isStub: false, namespaces: [], usings: [], globalUsings: [], symbols: [], keys: [] },
  };
}

export type Text = Pick<Doc, 'src'>;
const lineStarts = new WeakMap<Text, number[]>();

/** Converts a VS Code Position to a character offset in O(1) using the cached line-start table. */
export function offsetOf(doc: Text, pos: vscode.Position): number {
  let starts = lineStarts.get(doc);
  if (!starts) {
    starts = [0];
    for (let i = doc.src.indexOf('\n'); i >= 0; i = doc.src.indexOf('\n', i + 1)) {
      starts.push(i + 1);
    }
    lineStarts.set(doc, starts);
  }
  const line = Math.max(0, Math.min(pos.line, starts.length - 1));
  return Math.min(doc.src.length, starts[line] + pos.character);
}

/** Converts a character-offset span to a VS Code Range using binary search over line starts. */
export function rangeOf(doc: Text, span: Span): vscode.Range {
  let starts = lineStarts.get(doc);
  if (!starts) {
    starts = [0];
    for (let i = doc.src.indexOf('\n'); i >= 0; i = doc.src.indexOf('\n', i + 1)) {
      starts.push(i + 1);
    }
    lineStarts.set(doc, starts);
  }
  const position = (offset: number): vscode.Position => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return new vscode.Position(low, Math.max(0, offset - starts[low]));
  };
  return new vscode.Range(position(span.start), position(span.end));
}

function declarationFingerprint(info: FileInfo): string {
  const parts: string[] = [];
  if (info.globalUsings.length > 0) {
    parts.push(`gu:${info.globalUsings.map((g) => `${g.isStatic ? 's:' : ''}${g.target}`).join(',')}`);
  }
  const visit = (s: FileInfo['symbols'][number]): string => {
    const mods = s.modifiers.join(',');
    const bases = s.bases?.join(',') ?? '';
    const kids = s.members?.map(visit).join(';') ?? '';
    return `${s.kind}:${s.fqn}:${s.type ?? ''}:${mods}:${bases}:${s.params?.length ?? 0}:${s.deprecated ? '1' : '0'}:[${kids}]`;
  };
  for (const s of info.symbols) parts.push(visit(s));
  return parts.join('\n');
}

export class Workspace implements vscode.Disposable {
  readonly index = new Index();
  readonly service = new Service(this.index);
  ready: Promise<void> = Promise.resolve();
  indexing = false;
  indexed = false;
  activeTfm?: string;
  startupProjectUri?: string;

  private disposed = false;
  private bclStubsLoaded = false;
  private bclStubsPromise?: Promise<void>;
  private readSeq = 0;
  private scanSeq = 0;
  private readonly open = new Map<string, { version: number; doc: Doc }>();
  private readonly virtualDocs = new WeakMap<vscode.TextDocument, { version: number; doc: Doc }>();
  private readonly stale = new Set<vscode.TextDocument>();
  private readonly stubs = new Set<string>();
  private readonly nugetStubs = new Set<string>();
  private readonly nugetByPkg = new Map<string, Set<string>>();
  private readonly inflightNuget = new Set<string>();
  private readonly checkedNugetPkgs = new Set<string>();
  private readonly words = new Map<string, Uint32Array>();
  private readonly reads = new Map<string, number>();
  private readonly excludes = new Map<string, GlobMatcher[]>();
  private readonly propsFiles = new Map<string, { dir: string; props: BuildProps }>();
  private projDirCache?: { proj: CsProjInfo; dir: string; normDir: string }[];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly declChanged = new vscode.EventEmitter<string>();
  readonly onDidChangeDeclarations = this.declChanged.event;
  private readonly disposables: vscode.Disposable[] = [this.changed, this.declChanged];

  constructor(
    private readonly stubsFolder: vscode.Uri,
    private readonly log: vscode.LogOutputChannel,
    private readonly workspaceState?: vscode.Memento,
  ) {
    this.startupProjectUri = workspaceState?.get<string>('opencsharp.startupProject');
    const fireChanged = (): void => {
      if (!this.disposed) this.changed.fire();
    };
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.cs');
    const fromDisk = (uri: vscode.Uri): void => {
      if (this.disposed) return;
      void this.ensureStubs();
      const key = uri.toString();
      const openTd = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key && !d.isClosed);
      if (!openTd && this.open.has(key)) {
        this.open.delete(key);
      }
      if (!this.open.has(key) && this.isIndexable(uri) && !this.excluded(uri)) {
        void this.indexFile(uri, this.maxFileSize(uri)).then(fireChanged);
      }
    };

    const projWatcher = vscode.workspace.createFileSystemWatcher('**/*.csproj');
    const onProj = (uri: vscode.Uri): void => {
      if (this.disposed) return;
      void this.ensureStubs();
      void this.indexProject(uri).then(fireChanged);
    };

    const propsWatcher = vscode.workspace.createFileSystemWatcher('**/Directory.{Build,Packages}.props');
    let propsReloadTimer: ReturnType<typeof setTimeout> | undefined;
    const schedulePropsReload = (): void => {
      if (this.disposed) return;
      if (propsReloadTimer) clearTimeout(propsReloadTimer);
      propsReloadTimer = setTimeout(() => {
        propsReloadTimer = undefined;
        if (this.disposed) return;
        void vscode.workspace.findFiles('**/*.csproj', this.excludeGlob()).then(async (projUris) => {
          if (this.disposed) return;
          await this.indexProjectsBatched(projUris);
          if (!this.disposed) fireChanged();
        });
      }, 150);
    };
    const onProps = (uri: vscode.Uri): void => {
      if (this.disposed) return;
      void this.indexPropsFile(uri).then(schedulePropsReload);
    };

    const deleted = new Set<string>();
    const created = new Set<string>();
    let settle: ReturnType<typeof setTimeout> | undefined;
    let burstRescan = false;
    const normUri = (u: string): string => (process.platform === 'win32' ? u.toLowerCase() : u);
    const within = (folders: Set<string>, uri: string): boolean => {
      const target = normUri(uri);
      for (let slash = target.lastIndexOf('/'); slash > 0; slash = target.lastIndexOf('/', slash - 1)) {
        if (folders.has(target.slice(0, slash))) return true;
      }
      return false;
    };

    const settled = async (): Promise<void> => {
      if (this.disposed) return;
      if (burstRescan) {
        burstRescan = false;
        deleted.clear();
        created.clear();
        await this.scan();
        return;
      }
      let dirty = false;
      let projRemoved = false;
      const gone = new Set([...deleted].map(normUri));
      deleted.clear();
      for (const key of [...this.index.files.keys()]) {
        if (!this.stubs.has(key) && within(gone, key) && !this.open.has(key)) {
          this.forget(key);
          dirty = true;
        }
      }
      for (const key of [...this.index.projects.keys()]) {
        if (within(gone, key)) {
          this.index.deleteProject(key);
          this.projDirCache = undefined;
          projRemoved = true;
          dirty = true;
        }
      }
      for (const key of [...this.propsFiles.keys()]) {
        if (within(gone, key)) {
          this.propsFiles.delete(key);
          dirty = true;
        }
      }
      if (projRemoved) this.pruneNugetStubs();
      const uris = new Set(created);
      const urisNorm = new Set([...uris].map(normUri));
      created.clear();
      for (const uri of [...uris].filter((t) => !within(urisNorm, t)).map((t) => vscode.Uri.parse(t))) {
        if (this.disposed) return;
        const st = await Promise.resolve(vscode.workspace.fs.stat(uri)).catch(() => undefined);
        if (this.disposed) return;
        if (st && st.type & vscode.FileType.Directory) {
          const excl = this.excludeGlob();
          const props = await vscode.workspace.findFiles(new vscode.RelativePattern(uri, '**/Directory.{Build,Packages}.props'), excl);
          if (this.disposed) return;
          if (props.length > 0) {
            await Promise.all(props.map((p) => this.indexPropsFile(p)));
            dirty = true;
          }
          const projs = await vscode.workspace.findFiles(new vscode.RelativePattern(uri, '**/*.csproj'), excl);
          if (this.disposed) return;
          if (projs.length > 0) {
            await this.indexProjectsBatched(projs);
            dirty = true;
          }
          const maxSize = this.maxFileSize(uri);
          const files = (await vscode.workspace.findFiles(new vscode.RelativePattern(uri, '**/*.cs'), excl))
            .filter((file) => !this.open.has(file.toString()));
          for (let i = 0; i < files.length; i += BATCH) {
            if (this.disposed) return;
            await Promise.all(files.slice(i, i + BATCH).map((f) => this.indexFile(f, maxSize)));
          }
          if (files.length > 0) dirty = true;
        }
      }
      if (dirty) fireChanged();
    };
    const scheduleSettle = (): void => {
      if (this.disposed) return;
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = undefined;
        void settled();
      }, FOLDER_SETTLE_MS);
    };

    // Ignore file-change events on `**/*` so VS Code's native watcher does not ship IPC traffic for every write in the repo
    const folderWatcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
    this.disposables.push(
      new vscode.Disposable(() => {
        if (settle) { clearTimeout(settle); settle = undefined; }
        if (propsReloadTimer) { clearTimeout(propsReloadTimer); propsReloadTimer = undefined; }
      }),
      watcher,
      projWatcher,
      propsWatcher,
      folderWatcher,
      watcher.onDidChange(fromDisk),
      watcher.onDidCreate(fromDisk),
      watcher.onDidDelete((uri) => {
        const key = uri.toString();
        const openTd = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key && !d.isClosed);
        if (!openTd) {
          this.open.delete(key);
          this.forget(key);
          fireChanged();
        }
      }),
      projWatcher.onDidChange(onProj),
      projWatcher.onDidCreate(onProj),
      projWatcher.onDidDelete((uri) => {
        this.index.deleteProject(uri.toString());
        this.projDirCache = undefined;
        this.pruneNugetStubs();
        fireChanged();
      }),
      propsWatcher.onDidChange(onProps),
      propsWatcher.onDidCreate(onProps),
      propsWatcher.onDidDelete((uri) => {
        if (this.disposed) return;
        this.propsFiles.delete(uri.toString());
        schedulePropsReload();
      }),
      folderWatcher.onDidCreate((uri) => {
        if (this.disposed || uri.path.endsWith('.cs') || this.excluded(uri)) return;
        if (created.size + deleted.size >= MAX_WATCH_BURST) {
          burstRescan = true;
          created.clear();
          deleted.clear();
        } else if (!burstRescan) {
          created.add(uri.toString());
        }
        scheduleSettle();
      }),
      folderWatcher.onDidDelete((uri) => {
        if (this.disposed || uri.path.endsWith('.cs') || this.excluded(uri)) return;
        if (created.size + deleted.size >= MAX_WATCH_BURST) {
          burstRescan = true;
          created.clear();
          deleted.clear();
        } else if (!burstRescan) {
          deleted.add(uri.toString());
        }
        scheduleSettle();
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        if (
          !this.disposed
          && !document.isClosed
          && document.languageId === 'csharp'
          && isRealDocumentUri(document.uri)
          && !this.isStubUri(document.uri)
          && !this.excluded(document.uri)
        ) {
          this.parseOpen(document);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (
          !this.disposed
          && e.contentChanges.length > 0
          && e.document.languageId === 'csharp'
          && isRealDocumentUri(e.document.uri)
          && !this.isStubUri(e.document.uri)
          && !this.excluded(e.document.uri)
        ) {
          this.stale.add(e.document);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        const key = document.uri.toString();
        this.open.delete(key);
        this.stale.delete(document);
        if (this.disposed || !isRealDocumentUri(document.uri) || this.isStubUri(document.uri)) return;
        if (document.languageId === 'csharp' && document.uri.scheme !== 'untitled' && !this.excluded(document.uri)) {
          void this.indexFile(document.uri, this.maxFileSize(document.uri)).then(fireChanged);
        } else if (this.index.files.has(key) || this.words.has(key)) {
          this.forget(key);
          fireChanged();
        }
      }),
      vscode.workspace.onDidRenameFiles((e) => {
        if (this.disposed) return;
        let pruned = false;
        for (const { oldUri, newUri } of e.files) {
          if (this.forgetPrefix(oldUri.toString())) pruned = true;
          const lowerPath = newUri.path.toLowerCase();
          if (this.isIndexable(newUri)) {
            fromDisk(newUri);
          } else if (lowerPath.endsWith('.csproj') && !this.excluded(newUri)) {
            onProj(newUri);
          } else if ((lowerPath.endsWith('/directory.build.props') || lowerPath.endsWith('/directory.packages.props')) && !this.excluded(newUri)) {
            onProps(newUri);
          } else if (!this.excluded(newUri)) {
            if (created.size + deleted.size >= MAX_WATCH_BURST) {
              burstRescan = true;
              created.clear();
              deleted.clear();
            } else if (!burstRescan) {
              created.add(newUri.toString());
            }
            scheduleSettle();
          }
        }
        if (pruned) fireChanged();
      }),
      vscode.workspace.onDidDeleteFiles((e) => {
        if (this.disposed) return;
        let pruned = false;
        for (const uri of e.files) {
          if (this.forgetPrefix(uri.toString())) pruned = true;
        }
        if (pruned) fireChanged();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders((e) => {
        if (this.disposed) return;
        this.excludes.clear();
        for (const f of e.removed) this.forgetPrefix(f.uri.toString());
        void this.scan();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!this.disposed && e.affectsConfiguration('opencsharp.index')) {
          this.excludes.clear();
          void this.scan();
        }
      }),
    );
  }

  dispose(): void {
    this.disposed = true;
    this.bclStubsLoaded = false;
    this.bclStubsPromise = undefined;
    this.scanSeq++;
    for (const d of this.disposables) d.dispose();
    this.open.clear();
    this.stale.clear();
    this.stubs.clear();
    this.nugetStubs.clear();
    this.nugetByPkg.clear();
    this.inflightNuget.clear();
    this.checkedNugetPkgs.clear();
    this.words.clear();
    this.reads.clear();
    this.excludes.clear();
    this.propsFiles.clear();
    this.projDirCache = undefined;
    this.index.clear();
  }

  /** Number of indexed workspace C# files (excluding bundled BCL stubs and NuGet XML docs). */
  get workspaceFileCount(): number {
    return Math.max(0, this.index.files.size - this.stubs.size);
  }

  /** Number of indexed workspace top-level C# symbols (excluding bundled BCL stubs and NuGet XML docs). */
  get workspaceSymbolCount(): number {
    return this.index.workspaceSymbolCount;
  }

  /** True for bundled BCL stubs and NuGet XML doc stubs (never user-editable workspace files). */
  isStubUri(uri: vscode.Uri): boolean {
    const key = uri.toString();
    if (this.stubs.has(key)) return true;
    const stubPrefix = this.stubsFolder.toString().replace(/\/?$/, '/');
    return process.platform === 'win32'
      ? key.toLowerCase().startsWith(stubPrefix.toLowerCase())
      : key.startsWith(stubPrefix);
  }

  private isIndexable(uri: vscode.Uri): boolean {
    return isRealDocumentUri(uri) && uri.path.toLowerCase().endsWith('.cs');
  }

  maxFileSize(uri: vscode.Uri): number {
    return vscode.workspace.getConfiguration('opencsharp', uri).get<number>('index.maxFileSize', 1000000);
  }

  private excludePatterns(uri: vscode.Uri): GlobMatcher[] {
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() ?? '';
    let list = this.excludes.get(folder);
    if (!list) {
      const globs = vscode.workspace.getConfiguration('opencsharp', uri).get<string[]>('index.exclude', [
        '**/bin/**', '**/obj/**', '**/.git/**', '**/node_modules/**', '**/.vs/**', '**/TestResults/**',
      ]);
      list = globs.map(compileGlob);
      this.excludes.set(folder, list);
    }
    return list;
  }

  excludeGlob(): string {
    const globs = vscode.workspace.getConfiguration('opencsharp').get<string[]>('index.exclude', [
      '**/bin/**', '**/obj/**', '**/.git/**', '**/node_modules/**', '**/.vs/**', '**/TestResults/**',
    ]);
    return globs.length > 0 ? `{${globs.join(',')}}` : '';
  }

  excluded(uri: vscode.Uri): boolean {
    return matchesAny(uri.fsPath || uri.path, this.excludePatterns(uri));
  }

  /** All unique target frameworks declared across workspace `.csproj` files. */
  availableTfms(): string[] {
    const tfms = new Set<string>();
    for (const proj of this.index.projects.values()) {
      for (const t of proj.targetFrameworks) tfms.add(t);
    }
    return [...tfms];
  }

  private normalizePath(p: string): string {
    const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  }

  private projectDirs(): readonly { proj: CsProjInfo; dir: string; normDir: string }[] {
    if (!this.projDirCache) {
      const list: { proj: CsProjInfo; dir: string; normDir: string }[] = [];
      for (const proj of this.index.projects.values()) {
        const dir = dirname(vscode.Uri.parse(proj.uri).fsPath);
        list.push({ proj, dir, normDir: this.normalizePath(dir) });
      }
      this.projDirCache = list;
    }
    return this.projDirCache;
  }

  /** All runnable (executable/web/worker) `.csproj` projects in the workspace. */
  runnableProjects(): { proj: CsProjInfo; dir: string }[] {
    const out: { proj: CsProjInfo; dir: string }[] = [];
    for (const entry of this.projectDirs()) {
      if (isRunnableProject(entry.proj)) {
        out.push({ proj: entry.proj, dir: entry.dir });
      }
    }
    return out.sort((a, b) => a.proj.name.localeCompare(b.proj.name));
  }

  /** Returns the explicit Startup Project, or the sole runnable project if unambiguous. */
  startupProject(): { proj: CsProjInfo; dir: string } | undefined {
    if (this.startupProjectUri) {
      const explicit = this.projectDirs().find((e) => e.proj.uri === this.startupProjectUri);
      if (explicit) return { proj: explicit.proj, dir: explicit.dir };
    }
    const runnable = this.runnableProjects();
    return runnable.length === 1 ? runnable[0] : undefined;
  }

  setStartupProject(projUri: string | undefined): void {
    this.startupProjectUri = projUri;
    void this.workspaceState?.update('opencsharp.startupProject', projUri);
    this.changed.fire();
  }

  isStartupProject(projUri: string): boolean {
    return this.startupProject()?.proj.uri === projUri;
  }

  /** Finds the nearest enclosing `.csproj` for a given file or folder URI (longest directory prefix match). */
  projectFor(uri: vscode.Uri): { proj: CsProjInfo; dir: string } | undefined {
    const dirs = this.projectDirs();
    if (dirs.length === 0) return undefined;
    const target = this.normalizePath(uri.fsPath || uri.path);
    let best: { proj: CsProjInfo; dir: string; len: number } | undefined;
    for (const entry of dirs) {
      if (target === entry.normDir || target.startsWith(`${entry.normDir}/`)) {
        if (!best || entry.normDir.length > best.len) {
          best = { proj: entry.proj, dir: entry.dir, len: entry.normDir.length };
        }
      }
    }
    return best ? { proj: best.proj, dir: best.dir } : undefined;
  }

  /** Effective preprocessor defines for the active target framework (or enclosing project's TFM and `<DefineConstants>`). */
  activeDefines(uri?: vscode.Uri): ReadonlySet<string> | undefined {
    const proj = uri ? this.projectFor(uri)?.proj : undefined;
    const tfm = this.activeTfm ?? proj?.targetFramework ?? this.availableTfms()[0];
    const extra = proj?.defineConstants;
    if (!tfm && (!extra || extra.length === 0)) return undefined;
    const defs = definesForTfm(tfm);
    if (extra) {
      for (const c of extra) defs.add(c);
    }
    return defs;
  }

  setActiveTfm(tfm: string): void {
    this.activeTfm = tfm;
    this.open.clear();
    void this.scan();
  }

  /** Effective C# target version for a document (from setting or nearest `.csproj`). */
  targetVersion(uri: vscode.Uri): number | undefined {
    const cfg = vscode.workspace.getConfiguration('opencsharp', uri).get<string>('csharp.langVersion', '').trim();
    if (cfg) return inferCSharpVersion(cfg);
    const nearest = this.projectFor(uri)?.proj;
    if (nearest) {
      const v = inferCSharpVersion(nearest.langVersion, this.activeTfm ?? nearest.targetFramework);
      if (v) return v;
    }
    if (this.activeTfm) {
      const v = inferCSharpVersion(undefined, this.activeTfm);
      if (v) return v;
    }
    for (const proj of this.index.projects.values()) {
      const v = inferCSharpVersion(proj.langVersion, proj.targetFramework);
      if (v) return v;
    }
    return undefined;
  }

  /** Flushes any edited open documents into the index synchronously before answering providers. */
  flush(): void {
    if (this.stale.size === 0) return;
    const toProcess = [...this.stale];
    this.stale.clear();
    for (const document of toProcess) {
      if (
        !document.isClosed
        && document.languageId === 'csharp'
        && isRealDocumentUri(document.uri)
        && !this.isStubUri(document.uri)
        && !this.excluded(document.uri)
      ) {
        const cached = this.open.get(document.uri.toString());
        if (cached && cached.version === document.version) continue;
        this.parseOpen(document);
      }
    }
  }

  doc(document: vscode.TextDocument): Doc {
    const key = document.uri.toString();
    const stub = this.isStubUri(document.uri);
    const excluded = !stub && this.excluded(document.uri);
    if (this.disposed || !isRealDocumentUri(document.uri) || stub || excluded) {
      // Cache virtual/diff/snapshot/chat models, opened bundled stubs, and excluded files on demand without polluting the workspace index
      const vCached = this.virtualDocs.get(document);
      if (vCached && vCached.version === document.version) {
        return vCached.doc;
      }
      const src = document.getText();
      const openLimit = Math.max(this.maxFileSize(document.uri), MAX_OPEN_DOC_BYTES);
      const parsed = src.length > openLimit
        ? emptyDoc(key)
        : openDoc(key, src, stub, stub ? undefined : this.activeDefines(document.uri));
      this.virtualDocs.set(document, { version: document.version, doc: parsed });
      return parsed;
    }
    this.flush();
    const cached = this.open.get(key);
    if (cached && cached.version === document.version) {
      return cached.doc;
    }
    return this.parseOpen(document);
  }

  private parseOpen(document: vscode.TextDocument): Doc {
    const key = document.uri.toString();
    const src = document.getText();
    const openLimit = Math.max(this.maxFileSize(document.uri), MAX_OPEN_DOC_BYTES);
    if (document.isClosed || this.disposed || !isRealDocumentUri(document.uri) || this.isStubUri(document.uri) || this.excluded(document.uri)) {
      return src.length > openLimit ? emptyDoc(key) : openDoc(key, src, this.isStubUri(document.uri), this.activeDefines(document.uri));
    }
    if (src.length > openLimit) {
      // Do not pin a duplicate multi-MB source buffer in Workspace.open alongside VS Code's own TextDocument model
      const empty = emptyDoc(key);
      this.open.set(key, { version: document.version, doc: empty });
      this.forget(key);
      return empty;
    }
    this.reads.delete(key);
    const prev = this.index.files.get(key);
    const prevFp = prev ? declarationFingerprint(prev) : '';
    void this.ensureStubs();
    const d = openDoc(key, src, false, this.activeDefines(document.uri));
    this.open.set(key, { version: document.version, doc: d });
    this.index.set(d.info);
    this.words.set(key, wordFilter(d.src));
    const nextFp = declarationFingerprint(d.info);
    if (prevFp !== nextFp && !this.disposed) {
      this.declChanged.fire(key);
    }
    return d;
  }

  private forget(key: string): void {
    // Deleting the in-flight ticket invalidates any pending `indexFile` read without retaining keys forever
    this.reads.delete(key);
    this.index.delete(key);
    this.words.delete(key);
  }

  /** Removes an exact URI and any nested child URIs (e.g. after a folder rename or delete). */
  private forgetPrefix(uriStr: string): boolean {
    const rawPrefix = uriStr.replace(/\/+$/, '');
    const matchTarget = process.platform === 'win32' ? rawPrefix.toLowerCase() : rawPrefix;
    const matchPrefix = `${matchTarget}/`;
    const matches = (k: string): boolean => {
      const cmp = process.platform === 'win32' ? k.toLowerCase() : k;
      return cmp === matchTarget || cmp.startsWith(matchPrefix);
    };
    let removed = false;
    for (const key of [...this.open.keys()]) {
      if (matches(key)) {
        this.open.delete(key);
        removed = true;
      }
    }
    for (const key of [...this.index.files.keys()]) {
      if (!this.stubs.has(key) && matches(key)) {
        this.forget(key);
        removed = true;
      }
    }
    for (const key of [...this.words.keys()]) {
      if (matches(key)) {
        this.words.delete(key);
        removed = true;
      }
    }
    let projRemoved = false;
    for (const key of [...this.index.projects.keys()]) {
      if (matches(key)) {
        this.index.deleteProject(key);
        this.projDirCache = undefined;
        projRemoved = true;
        removed = true;
      }
    }
    for (const key of [...this.propsFiles.keys()]) {
      if (matches(key)) {
        this.propsFiles.delete(key);
        removed = true;
      }
    }
    if (projRemoved) this.pruneNugetStubs();
    return removed;
  }

  private pruneNugetStubs(): void {
    const livePkgs = new Set<string>();
    for (const proj of this.index.projects.values()) {
      for (const pkg of proj.packages) livePkgs.add(pkg.name.toLowerCase());
    }
    for (const [pkg, xmlUris] of [...this.nugetByPkg.entries()]) {
      if (livePkgs.has(pkg)) continue;
      this.nugetByPkg.delete(pkg);
      for (const xmlUri of xmlUris) {
        this.nugetStubs.delete(xmlUri);
        this.stubs.delete(xmlUri);
        this.index.delete(xmlUri);
      }
    }
    for (const checkedKey of [...this.checkedNugetPkgs]) {
      const pkgName = checkedKey.slice(0, checkedKey.indexOf('@'));
      if (!livePkgs.has(pkgName)) this.checkedNugetPkgs.delete(checkedKey);
    }
  }

  private inheritedPropsFor(uri: vscode.Uri): BuildProps | undefined {
    if (this.propsFiles.size === 0) return undefined;
    const norm = (p: string): string => {
      const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
      return process.platform === 'win32' ? s.toLowerCase() : s;
    };
    const target = norm(dirname(uri.fsPath || uri.path));
    const matches: { len: number; props: BuildProps }[] = [];
    for (const entry of this.propsFiles.values()) {
      if (target === entry.dir || target.startsWith(`${entry.dir}/`)) {
        matches.push({ len: entry.dir.length, props: entry.props });
      }
    }
    if (matches.length === 0) return undefined;
    matches.sort((a, b) => a.len - b.len);
    return mergeBuildProps(matches.map((m) => m.props));
  }

  private async indexPropsFile(uri: vscode.Uri): Promise<void> {
    if (this.disposed) return;
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (this.disposed || bytes.byteLength > MAX_PROJECT_BYTES) return;
      const text = decodeSource(bytes);
      const rawDir = dirname(uri.fsPath || uri.path).replace(/\\/g, '/').replace(/\/+$/, '');
      const dir = process.platform === 'win32' ? rawDir.toLowerCase() : rawDir;
      this.propsFiles.set(uri.toString(), { dir, props: parseBuildProps(text) });
    } catch {
      this.propsFiles.delete(uri.toString());
    }
  }

  private async indexProject(uri: vscode.Uri): Promise<void> {
    if (this.disposed) return;
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (this.disposed || bytes.byteLength > MAX_PROJECT_BYTES) return;
      const text = decodeSource(bytes);
      const uriStr = uri.toString();
      const prev = this.index.projects.get(uriStr);
      const proj = parseCsProj(text, uriStr, basename(uri.fsPath || uri.path), this.inheritedPropsFor(uri));
      this.index.setProject(proj);
      this.projDirCache = undefined;
      if (!this.activeTfm && proj.targetFramework) {
        this.activeTfm = proj.targetFramework;
      }
      const definesChanged = prev
        ? prev.targetFramework !== proj.targetFramework
          || prev.targetFrameworks.join(';') !== proj.targetFrameworks.join(';')
          || (prev.defineConstants?.join(';') ?? '') !== (proj.defineConstants?.join(';') ?? '')
        : this.indexed && Boolean(proj.targetFramework || (proj.defineConstants && proj.defineConstants.length > 0));
      if (definesChanged) {
        this.open.clear();
      }
      void this.indexNugetDocs(proj);
    } catch {
      // Ignore unreadable project file
    }
  }

  private async indexProjectsBatched(uris: readonly vscode.Uri[], aborted?: () => boolean): Promise<void> {
    for (let i = 0; i < uris.length; i += BATCH) {
      if (this.disposed || aborted?.()) return;
      await Promise.all(uris.slice(i, i + BATCH).map((u) => this.indexProject(u)));
    }
  }

  private async indexNugetDocs(proj: CsProjInfo): Promise<void> {
    if (this.disposed || this.nugetStubs.size >= MAX_NUGET_XML_FILES) return;
    const nugetRoot = process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages');
    if (!existsSync(nugetRoot)) return;
    let loaded = 0;
    for (const pkg of proj.packages) {
      if (this.disposed || this.nugetStubs.size >= MAX_NUGET_XML_FILES) break;
      const pkgLower = pkg.name.toLowerCase();
      let ver = pkg.version?.toLowerCase();
      const checkKey = `${pkgLower}@${ver ?? ''}`;
      if (this.checkedNugetPkgs.has(checkKey)) continue;
      this.checkedNugetPkgs.add(checkKey);
      const pkgDir = join(nugetRoot, pkgLower);
      if (!ver) {
        if (!existsSync(pkgDir)) continue;
        try {
          const versions = (await readdir(pkgDir)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
          ver = versions[0]?.toLowerCase();
        } catch {
          continue;
        }
      }
      if (!ver || this.disposed) continue;
      const libDir = join(pkgDir, ver, 'lib');
      if (!existsSync(libDir)) continue;
      try {
        const tfms = await readdir(libDir);
        if (this.disposed) return;
        const netTfms = tfms
          .map((t) => ({ t, m: /^net(\d+)\.(\d+)/i.exec(t) }))
          .filter((x): x is { t: string; m: RegExpExecArray } => x.m !== null)
          .sort((a, b) => Number(b.m[1]) - Number(a.m[1]) || Number(b.m[2]) - Number(a.m[2]));
        const preferred = netTfms[0]?.t
          ?? tfms.find((t) => /^netstandard2\.1/i.test(t))
          ?? tfms.find((t) => /^netstandard2/i.test(t))
          ?? tfms[0];
        if (!preferred) continue;
        const tfmDir = join(libDir, preferred);
        const entries = await readdir(tfmDir);
        for (const f of entries) {
          if (this.disposed || this.nugetStubs.size >= MAX_NUGET_XML_FILES) break;
          if (!f.toLowerCase().endsWith('.xml')) continue;
          const xmlPath = join(tfmDir, f);
          const xmlUri = vscode.Uri.file(xmlPath).toString();
          if (this.stubs.has(xmlUri) || this.inflightNuget.has(xmlUri)) continue;
          this.inflightNuget.add(xmlUri);
          try {
            const buf = await readFileBounded(xmlPath, MAX_NUGET_XML_BYTES);
            if (!buf || this.disposed || this.nugetStubs.size >= MAX_NUGET_XML_FILES) continue;
            const xml = buf.toString('utf8');
            const info = parseNugetXml(xml, xmlUri);
            if (info.symbols.length > 0) {
              this.index.set(info);
              this.stubs.add(xmlUri);
              this.nugetStubs.add(xmlUri);
              let pkgSet = this.nugetByPkg.get(pkgLower);
              if (!pkgSet) {
                pkgSet = new Set();
                this.nugetByPkg.set(pkgLower, pkgSet);
              }
              pkgSet.add(xmlUri);
              loaded++;
            }
          } finally {
            this.inflightNuget.delete(xmlUri);
          }
        }
      } catch {
        // Ignore unreadable NuGet cache directory
      }
    }
    if (loaded > 0 && !this.disposed) this.changed.fire();
  }

  private async indexFile(uri: vscode.Uri, maxSize: number, isStub = false): Promise<void> {
    if (this.disposed) return;
    const key = uri.toString();
    const ticket = ++this.readSeq;
    this.reads.set(key, ticket);
    try {
      let text: string;
      if (uri.scheme === 'file') {
        const buf = await readFileBounded(uri.fsPath, maxSize);
        if (!buf) return;
        text = decodeSource(buf);
      } else {
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.byteLength > maxSize) return;
        text = decodeSource(bytes);
      }
      if (this.disposed || this.reads.get(key) !== ticket) return;
      if (!isStub && this.open.has(key)) return;
      const d = openDoc(key, text, isStub, isStub ? undefined : this.activeDefines(uri));
      this.index.set(d.info);
      if (isStub) {
        this.stubs.add(key);
      } else {
        this.words.set(key, wordFilter(text));
      }
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (!this.disposed && !isStub && (code === 'ENOENT' || code === 'FileNotFound')) {
        this.forget(key);
      }
    } finally {
      if (this.reads.get(key) === ticket) {
        this.reads.delete(key);
      }
    }
  }

  /** Lazily loads the bundled .NET BCL stubs once (avoiding startup work in empty or non-C# workspaces). */
  async ensureStubs(notify = true): Promise<void> {
    if (this.disposed || this.bclStubsLoaded) return;
    if (this.bclStubsPromise) return this.bclStubsPromise;
    this.bclStubsPromise = (async () => {
      try {
        const entries = await vscode.workspace.fs.readDirectory(this.stubsFolder);
        if (this.disposed) return;
        const stubUris = entries
          .filter(([name, type]) => type === vscode.FileType.File && name.endsWith('.cs'))
          .map(([name]) => vscode.Uri.joinPath(this.stubsFolder, name));
        await Promise.all(stubUris.map((u) => this.indexFile(u, 2_000_000, true)));
        if (!this.disposed) {
          this.bclStubsLoaded = true;
          if (notify) this.changed.fire();
        }
      } catch (err) {
        if (!this.disposed) this.log.warn(`Failed to load BCL stubs: ${String(err)}`);
      } finally {
        this.bclStubsPromise = undefined;
      }
    })();
    return this.bclStubsPromise;
  }

  async scan(): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.scanSeq;
    const aborted = (): boolean => this.disposed || seq !== this.scanSeq;
    this.indexing = true;
    const job = (async () => {
      const t0 = Date.now();
      const hasFolders = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
      const excl = hasFolders ? this.excludeGlob() : '';

      // 1. Discover `.csproj` and `.cs` files in parallel (skipping workspace search when no folder is open)
      const [projUris, files] = hasFolders
        ? await Promise.all([
          vscode.workspace.findFiles('**/*.csproj', excl),
          vscode.workspace.findFiles('**/*.cs', excl),
        ])
        : [[] as vscode.Uri[], [] as vscode.Uri[]];
      if (aborted()) return;

      const openCSharpDocs = vscode.workspace.textDocuments.filter(
        (td) => !td.isClosed && td.languageId === 'csharp' && isRealDocumentUri(td.uri) && !this.isStubUri(td.uri) && !this.excluded(td.uri),
      );
      const hasCSharpContent = projUris.length > 0 || files.length > 0 || openCSharpDocs.length > 0;

      // 2. Load bundled BCL stubs once when the workspace actually contains C# files or projects
      if (hasCSharpContent) {
        await this.ensureStubs(false);
        if (aborted()) return;
      }

      // 3. Index `Directory.Build.props`, `Directory.Packages.props`, and `.csproj` files (evicting removed projects)
      this.propsFiles.clear();
      if (projUris.length > 0) {
        const propsUris = await vscode.workspace.findFiles('**/Directory.{Build,Packages}.props', excl);
        if (aborted()) return;
        await Promise.all(propsUris.map((u) => this.indexPropsFile(u)));
        if (aborted()) return;
      }
      const liveProjs = new Set(projUris.map((u) => u.toString()));
      for (const projUri of [...this.index.projects.keys()]) {
        if (!liveProjs.has(projUri)) {
          this.index.deleteProject(projUri);
          this.projDirCache = undefined;
        }
      }
      if (projUris.length > 0) {
        await this.indexProjectsBatched(projUris, aborted);
        if (aborted()) return;
      }
      this.pruneNugetStubs();

      // 4. Index open real C# documents immediately (skipping virtual diff/snapshot/chat models, stubs, and excluded files)
      for (const key of [...this.open.keys()]) {
        if (this.excluded(vscode.Uri.parse(key))) this.open.delete(key);
      }
      for (const td of openCSharpDocs) {
        this.parseOpen(td);
      }

      // 5. Index workspace `.cs` files in batches and evict any previously indexed files now excluded or gone
      const liveSet = new Set(files.map((u) => u.toString()));
      for (const [key, info] of [...this.index.files.entries()]) {
        if (!info.isStub && !this.open.has(key) && !liveSet.has(key)) {
          this.forget(key);
        }
      }
      const folderMaxSizes = new Map<string, number>();
      const cachedMaxSize = (u: vscode.Uri): number => {
        const fKey = vscode.workspace.getWorkspaceFolder(u)?.uri.toString() ?? '';
        let sz = folderMaxSizes.get(fKey);
        if (sz === undefined) {
          sz = this.maxFileSize(u);
          folderMaxSizes.set(fKey, sz);
        }
        return sz;
      };
      for (let i = 0; i < files.length; i += BATCH) {
        if (aborted()) return;
        await Promise.all(
          files.slice(i, i + BATCH).map((u) =>
            this.open.has(u.toString()) ? Promise.resolve() : this.indexFile(u, cachedMaxSize(u))
          ),
        );
      }
      if (aborted()) return;

      this.indexed = true;
      this.indexing = false;
      if (hasCSharpContent) {
        this.log.info(`Indexed ${this.workspaceFileCount} workspace files (${this.workspaceSymbolCount} symbols, ${this.index.stubSymbolCount} stub symbols) in ${Date.now() - t0} ms`);
      }
      this.changed.fire();
    })();
    this.ready = job;
    await job;
  }

  /**
   * Streams parsed `Doc` objects for workspace files whose Bloom filter may contain `word`,
   * releasing each batch immediately after `visitor` runs to prevent multi-hundred-MB AST heap spikes.
   */
  async visitCandidateDocs(
    word: string,
    visitor: (doc: Doc) => void,
    token?: vscode.CancellationToken,
  ): Promise<void> {
    if (this.disposed || token?.isCancellationRequested) return;
    this.flush();
    for (const [key, entry] of this.open) {
      if (this.disposed || token?.isCancellationRequested) return;
      if (entry.doc.src.includes(word) || !this.words.has(key)) {
        visitor(entry.doc);
      }
    }
    const pending: string[] = [];
    for (const [key, filter] of this.words) {
      if (this.open.has(key) || this.stubs.has(key)) continue;
      if (!mayMention(filter, word)) continue;
      pending.push(key);
    }
    const READ_BATCH = 16;
    for (let i = 0; i < pending.length; i += READ_BATCH) {
      if (this.disposed || token?.isCancellationRequested) return;
      const chunk = await Promise.all(
        pending.slice(i, i + READ_BATCH).map(async (key): Promise<Doc | undefined> => {
          if (this.disposed || token?.isCancellationRequested) return undefined;
          try {
            const uri = vscode.Uri.parse(key);
            const limit = this.maxFileSize(uri);
            let text: string;
            if (uri.scheme === 'file') {
              const buf = await readFileBounded(uri.fsPath, limit);
              if (!buf) return undefined;
              text = decodeSource(buf);
            } else {
              const bytes = await vscode.workspace.fs.readFile(uri);
              if (bytes.byteLength > limit) return undefined;
              text = decodeSource(bytes);
            }
            if (this.disposed || token?.isCancellationRequested) return undefined;
            if (!text.includes(word)) return undefined;
            return openDoc(key, text, false, this.activeDefines(uri));
          } catch {
            return undefined;
          }
        }),
      );
      if (this.disposed || token?.isCancellationRequested) return;
      for (const d of chunk) {
        if (d) visitor(d);
      }
    }
  }

  /** Returns parsed Docs for matching workspace files (prefer `visitCandidateDocs` to bound peak AST memory). */
  async candidateDocs(word: string, token?: vscode.CancellationToken): Promise<Doc[]> {
    const out: Doc[] = [];
    await this.visitCandidateDocs(word, (d) => out.push(d), token);
    return out;
  }

  /** Synchronous candidate docs over currently open documents (used for fast CodeLens/in-memory queries). */
  openDocs(): Doc[] {
    this.flush();
    return [...this.open.values()].map((e) => e.doc);
  }
}

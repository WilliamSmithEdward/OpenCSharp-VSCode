/**
 * Keeps the core C# index synchronized with the workspace, bundled .NET BCL stubs,
 * `.csproj` project files, and open unsaved editors.
 */
import { existsSync } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';
import type { Span } from './core/ast';
import {
  definesForTfm, implicitGlobalUsings, inferCSharpVersion, isRunnableProject, mergeBuildProps, parseBuildProps, parseCsProj,
  type BuildProps, type CsProjInfo,
} from './core/csproj';
import { globToRegExp, matchesAny } from './core/glob';
import { Index } from './core/index';
import { parseNugetXml } from './core/nuget';
import { openDoc, Service, type Doc } from './core/service';
import type { FileInfo } from './core/symbols';
import { mayMention, wordFilter } from './core/words';

const BATCH = 64;
const FOLDER_SETTLE_MS = 1000;
const utf8Decoder = new TextDecoder('utf-8');
const utf16LeDecoder = new TextDecoder('utf-16le');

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

  private readonly open = new Map<string, { version: number; doc: Doc }>();
  private readonly stale = new Set<vscode.TextDocument>();
  private readonly stubs = new Set<string>();
  private readonly words = new Map<string, Uint32Array>();
  private readonly reads = new Map<string, number>();
  private readonly excludes = new Map<string, RegExp[]>();
  private readonly propsFiles = new Map<string, { dir: string; props: BuildProps }>();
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
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.cs');
    const fromDisk = (uri: vscode.Uri): void => {
      if (!this.open.has(uri.toString()) && this.isIndexable(uri) && !this.excluded(uri)) {
        void this.indexFile(uri, this.maxFileSize(uri)).then(() => this.changed.fire());
      }
    };

    const projWatcher = vscode.workspace.createFileSystemWatcher('**/*.csproj');
    const onProj = (uri: vscode.Uri): void => {
      void this.indexProject(uri).then(() => this.changed.fire());
    };

    const propsWatcher = vscode.workspace.createFileSystemWatcher('**/Directory.{Build,Packages}.props');
    const onProps = (uri: vscode.Uri): void => {
      void this.indexPropsFile(uri).then(async () => {
        const projUris = await vscode.workspace.findFiles('**/*.csproj', this.excludeGlob());
        await Promise.all(projUris.map((u) => this.indexProject(u)));
        this.changed.fire();
      });
    };

    const deleted = new Set<string>();
    const created = new Set<string>();
    let settle: ReturnType<typeof setTimeout> | undefined;
    const within = (folders: Set<string>, uri: string): boolean => {
      for (let slash = uri.lastIndexOf('/'); slash > 0; slash = uri.lastIndexOf('/', slash - 1)) {
        if (folders.has(uri.slice(0, slash))) return true;
      }
      return false;
    };

    const settled = async (): Promise<void> => {
      let dirty = false;
      const gone = new Set(deleted);
      deleted.clear();
      for (const key of [...this.index.files.keys()]) {
        if (within(gone, key) && !this.open.has(key)) {
          this.forget(key);
          dirty = true;
        }
      }
      const uris = new Set(created);
      created.clear();
      for (const uri of [...uris].filter((t) => !within(uris, t)).map((t) => vscode.Uri.parse(t))) {
        const st = await Promise.resolve(vscode.workspace.fs.stat(uri)).catch(() => undefined);
        if (st && st.type & vscode.FileType.Directory) {
          const maxSize = this.maxFileSize(uri);
          const files = (await vscode.workspace.findFiles(new vscode.RelativePattern(uri, '**/*.cs'), this.excludeGlob()))
            .filter((file) => !this.open.has(file.toString()));
          for (let i = 0; i < files.length; i += BATCH) {
            await Promise.all(files.slice(i, i + BATCH).map((f) => this.indexFile(f, maxSize)));
          }
          if (files.length > 0) dirty = true;
        }
      }
      if (dirty) this.changed.fire();
    };
    const scheduleSettle = (): void => {
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => void settled(), FOLDER_SETTLE_MS);
    };

    const folderWatcher = vscode.workspace.createFileSystemWatcher('**/*');
    this.disposables.push(
      new vscode.Disposable(() => { if (settle) clearTimeout(settle); }),
      watcher,
      projWatcher,
      propsWatcher,
      folderWatcher,
      watcher.onDidChange(fromDisk),
      watcher.onDidCreate(fromDisk),
      watcher.onDidDelete((uri) => {
        if (!this.open.has(uri.toString())) {
          this.forget(uri.toString());
          this.changed.fire();
        }
      }),
      projWatcher.onDidChange(onProj),
      projWatcher.onDidCreate(onProj),
      projWatcher.onDidDelete((uri) => {
        this.index.deleteProject(uri.toString());
        this.changed.fire();
      }),
      propsWatcher.onDidChange(onProps),
      propsWatcher.onDidCreate(onProps),
      propsWatcher.onDidDelete((uri) => {
        this.propsFiles.delete(uri.toString());
        void vscode.workspace.findFiles('**/*.csproj', this.excludeGlob()).then(async (uris) => {
          await Promise.all(uris.map((u) => this.indexProject(u)));
          this.changed.fire();
        });
      }),
      folderWatcher.onDidCreate((uri) => {
        if (!uri.path.endsWith('.cs') && !this.excluded(uri)) {
          created.add(uri.toString());
          scheduleSettle();
        }
      }),
      folderWatcher.onDidDelete((uri) => {
        if (!uri.path.endsWith('.cs') && !this.excluded(uri)) {
          deleted.add(uri.toString());
          scheduleSettle();
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.languageId === 'csharp') {
          this.stale.add(e.document);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        const key = document.uri.toString();
        this.open.delete(key);
        this.stale.delete(document);
        if (document.languageId === 'csharp' && document.uri.scheme === 'file' && !this.excluded(document.uri)) {
          void this.indexFile(document.uri, this.maxFileSize(document.uri)).then(() => this.changed.fire());
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('opencsharp.index')) {
          this.excludes.clear();
          void this.scan();
        }
      }),
    );
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }

  /** Number of indexed workspace C# files (excluding bundled BCL stubs and NuGet XML docs). */
  get workspaceFileCount(): number {
    return Math.max(0, this.index.files.size - this.stubs.size);
  }

  private isIndexable(uri: vscode.Uri): boolean {
    return uri.path.toLowerCase().endsWith('.cs');
  }

  private maxFileSize(uri: vscode.Uri): number {
    return vscode.workspace.getConfiguration('opencsharp', uri).get<number>('index.maxFileSize', 1000000);
  }

  private excludePatterns(uri: vscode.Uri): RegExp[] {
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() ?? '';
    let list = this.excludes.get(folder);
    if (!list) {
      const globs = vscode.workspace.getConfiguration('opencsharp', uri).get<string[]>('index.exclude', [
        '**/bin/**', '**/obj/**', '**/.git/**', '**/node_modules/**', '**/.vs/**', '**/TestResults/**',
      ]);
      list = globs.map(globToRegExp);
      this.excludes.set(folder, list);
    }
    return list;
  }

  private excludeGlob(): string {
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

  /** All runnable (executable/web/worker) `.csproj` projects in the workspace. */
  runnableProjects(): { proj: CsProjInfo; dir: string }[] {
    const out: { proj: CsProjInfo; dir: string }[] = [];
    for (const proj of this.index.projects.values()) {
      if (isRunnableProject(proj)) {
        out.push({ proj, dir: dirname(vscode.Uri.parse(proj.uri).fsPath) });
      }
    }
    return out.sort((a, b) => a.proj.name.localeCompare(b.proj.name));
  }

  /** Returns the explicit Startup Project, or the sole runnable project if unambiguous. */
  startupProject(): { proj: CsProjInfo; dir: string } | undefined {
    if (this.startupProjectUri) {
      const explicit = this.index.projects.get(this.startupProjectUri);
      if (explicit) {
        return { proj: explicit, dir: dirname(vscode.Uri.parse(explicit.uri).fsPath) };
      }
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
    const norm = (p: string): string => {
      const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
      return process.platform === 'win32' ? s.toLowerCase() : s;
    };
    const target = norm(uri.fsPath || uri.path);
    let best: { proj: CsProjInfo; dir: string; len: number } | undefined;
    for (const proj of this.index.projects.values()) {
      const rawDir = dirname(vscode.Uri.parse(proj.uri).fsPath);
      const dir = norm(rawDir);
      if (target === dir || target.startsWith(`${dir}/`)) {
        if (!best || dir.length > best.len) {
          best = { proj, dir: rawDir, len: dir.length };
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
      this.parseOpen(document);
    }
  }

  doc(document: vscode.TextDocument): Doc {
    this.flush();
    const key = document.uri.toString();
    const cached = this.open.get(key);
    if (cached && cached.version === document.version) {
      return cached.doc;
    }
    return this.parseOpen(document);
  }

  private parseOpen(document: vscode.TextDocument): Doc {
    const key = document.uri.toString();
    const prev = this.index.files.get(key);
    const prevFp = prev ? declarationFingerprint(prev) : '';
    const d = openDoc(key, document.getText(), false, this.activeDefines(document.uri));
    this.open.set(key, { version: document.version, doc: d });
    this.index.set(d.info);
    this.words.set(key, wordFilter(d.src));
    const nextFp = declarationFingerprint(d.info);
    if (prevFp !== nextFp) {
      this.declChanged.fire(key);
    }
    return d;
  }

  private forget(key: string): void {
    this.reads.set(key, (this.reads.get(key) ?? 0) + 1);
    this.index.delete(key);
    this.words.delete(key);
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
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const text = decodeSource(bytes);
      const rawDir = dirname(uri.fsPath || uri.path).replace(/\\/g, '/').replace(/\/+$/, '');
      const dir = process.platform === 'win32' ? rawDir.toLowerCase() : rawDir;
      this.propsFiles.set(uri.toString(), { dir, props: parseBuildProps(text) });
    } catch {
      this.propsFiles.delete(uri.toString());
    }
  }

  private async indexProject(uri: vscode.Uri): Promise<void> {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const text = decodeSource(bytes);
      const proj = parseCsProj(text, uri.toString(), basename(uri.fsPath || uri.path), this.inheritedPropsFor(uri));
      this.index.setProject(proj);
      if (!this.activeTfm && proj.targetFramework) {
        this.activeTfm = proj.targetFramework;
      }
      if (proj.implicitUsings) {
        for (const ns of implicitGlobalUsings(proj.sdk)) {
          this.index.addImplicitGlobalUsing(ns);
        }
      }
      void this.indexNugetDocs(proj);
    } catch {
      // Ignore unreadable project file
    }
  }

  private async indexNugetDocs(proj: CsProjInfo): Promise<void> {
    const nugetRoot = process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages');
    if (!existsSync(nugetRoot)) return;
    let loaded = 0;
    for (const pkg of proj.packages) {
      if (loaded >= 32) break;
      const pkgDir = join(nugetRoot, pkg.name.toLowerCase());
      let ver = pkg.version?.toLowerCase();
      if (!ver) {
        if (!existsSync(pkgDir)) continue;
        try {
          const versions = (await readdir(pkgDir)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
          ver = versions[0]?.toLowerCase();
        } catch {
          continue;
        }
      }
      if (!ver) continue;
      const libDir = join(pkgDir, ver, 'lib');
      if (!existsSync(libDir)) continue;
      try {
        const tfms = await readdir(libDir);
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
          if (!f.toLowerCase().endsWith('.xml')) continue;
          const xmlPath = join(tfmDir, f);
          const xmlUri = vscode.Uri.file(xmlPath).toString();
          if (this.stubs.has(xmlUri)) continue;
          const xml = await readFile(xmlPath, 'utf8');
          const info = parseNugetXml(xml, xmlUri);
          if (info.symbols.length > 0) {
            this.index.set(info);
            this.stubs.add(xmlUri);
            loaded++;
          }
        }
      } catch {
        // Ignore unreadable NuGet cache directory
      }
    }
    if (loaded > 0) this.changed.fire();
  }

  private async indexFile(uri: vscode.Uri, maxSize: number, isStub = false): Promise<void> {
    const key = uri.toString();
    const ticket = (this.reads.get(key) ?? 0) + 1;
    this.reads.set(key, ticket);
    try {
      let text: string;
      if (uri.scheme === 'file') {
        const fh = await open(uri.fsPath, 'r');
        let buf: Buffer;
        try {
          const st = await fh.stat();
          if (st.size > maxSize) return;
          buf = await fh.readFile();
        } finally {
          await fh.close();
        }
        if (buf.byteLength > maxSize) return;
        text = decodeSource(buf);
      } else {
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.byteLength > maxSize) return;
        text = decodeSource(bytes);
      }
      if (this.reads.get(key) !== ticket) return;
      if (!isStub && this.open.has(key)) return;
      const d = openDoc(key, text, isStub, isStub ? undefined : this.activeDefines(uri));
      this.index.set(d.info);
      if (isStub) {
        this.stubs.add(key);
      } else {
        this.words.set(key, wordFilter(text));
      }
    } catch (err) {
      if (!isStub && err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
        this.forget(key);
      }
    }
  }

  async scan(): Promise<void> {
    this.indexing = true;
    const job = (async () => {
      const t0 = Date.now();
      // 1. Load bundled BCL stubs
      try {
        const entries = await vscode.workspace.fs.readDirectory(this.stubsFolder);
        const stubUris = entries
          .filter(([name, type]) => type === vscode.FileType.File && name.endsWith('.cs'))
          .map(([name]) => vscode.Uri.joinPath(this.stubsFolder, name));
        await Promise.all(stubUris.map((u) => this.indexFile(u, 2_000_000, true)));
      } catch (err) {
        this.log.warn(`Failed to load BCL stubs: ${String(err)}`);
      }

      // 2. Index `Directory.Build.props`, `Directory.Packages.props`, and `.csproj` files (evicting removed projects)
      this.propsFiles.clear();
      const propsUris = await vscode.workspace.findFiles('**/Directory.{Build,Packages}.props', this.excludeGlob());
      await Promise.all(propsUris.map((u) => this.indexPropsFile(u)));
      const projUris = await vscode.workspace.findFiles('**/*.csproj', this.excludeGlob());
      const liveProjs = new Set(projUris.map((u) => u.toString()));
      for (const projUri of [...this.index.projects.keys()]) {
        if (!liveProjs.has(projUri)) this.index.deleteProject(projUri);
      }
      await Promise.all(projUris.map((u) => this.indexProject(u)));

      // 3. Index open C# documents immediately
      for (const td of vscode.workspace.textDocuments) {
        if (td.languageId === 'csharp') this.parseOpen(td);
      }

      // 4. Index workspace `.cs` files in batches and evict any previously indexed files now excluded or gone
      const files = await vscode.workspace.findFiles('**/*.cs', this.excludeGlob());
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
        await Promise.all(
          files.slice(i, i + BATCH).map((u) =>
            this.open.has(u.toString()) ? Promise.resolve() : this.indexFile(u, cachedMaxSize(u))
          ),
        );
      }

      this.indexed = true;
      this.indexing = false;
      this.log.info(`Indexed ${this.workspaceFileCount} workspace files (${this.index.symbolCount} symbols) in ${Date.now() - t0} ms`);
      this.changed.fire();
    })();
    this.ready = job;
    await job;
  }

  /** Returns parsed Docs for all workspace files whose Bloom filter may contain `word`. */
  async candidateDocs(word: string): Promise<Doc[]> {
    this.flush();
    const out: Doc[] = [];
    for (const [key, entry] of this.open) {
      if (entry.doc.src.includes(word)) out.push(entry.doc);
      else if (!this.words.has(key)) out.push(entry.doc);
    }
    const pending: string[] = [];
    for (const [key, filter] of this.words) {
      if (this.open.has(key) || this.stubs.has(key)) continue;
      if (!mayMention(filter, word)) continue;
      pending.push(key);
    }
    const READ_BATCH = 32;
    for (let i = 0; i < pending.length; i += READ_BATCH) {
      const chunk = await Promise.all(
        pending.slice(i, i + READ_BATCH).map(async (key): Promise<Doc | undefined> => {
          try {
            const uri = vscode.Uri.parse(key);
            const text = uri.scheme === 'file'
              ? decodeSource(await readFile(uri.fsPath))
              : decodeSource(await vscode.workspace.fs.readFile(uri));
            // Reject Bloom-filter false positives before paying for lex+parse
            if (!text.includes(word)) return undefined;
            return openDoc(key, text, false, this.activeDefines(uri));
          } catch {
            return undefined;
          }
        }),
      );
      for (const d of chunk) {
        if (d) out.push(d);
      }
    }
    return out;
  }

  /** Synchronous candidate docs over currently open documents (used for fast CodeLens/in-memory queries). */
  openDocs(): Doc[] {
    this.flush();
    return [...this.open.values()].map((e) => e.doc);
  }
}

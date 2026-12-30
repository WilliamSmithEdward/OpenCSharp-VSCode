/**
 * Workspace and BCL stub symbol index.
 *
 * Maintains O(1) FQN & short-name maps, first-character completion buckets,
 * partial type merging, iterative cycle-safe inheritance linearization,
 * extension method index, O(1) obsolete pre-filter, and project metadata.
 */
import { implicitGlobalUsings, type CsProjInfo } from './csproj';
import { clrNameOf, type FileInfo, type FrameworkKeyKind, type FrameworkKeyUse, type Sym } from './symbols';

export function baseTypeName(raw: string): string {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.endsWith('?')) s = s.slice(0, -1);
  if (s.endsWith('>')) {
    const lt = s.indexOf('<');
    if (lt >= 0) s = s.slice(0, lt);
  }
  if (s.endsWith(']')) {
    const lb = s.indexOf('[');
    if (lb >= 0) s = s.slice(0, lb);
  }
  return s;
}

function extensionKeyOf(raw: string): string {
  const clean = raw.trim().replace(/\?$/, '');
  if (clean.endsWith('[]')) return 'Array';
  const base = baseTypeName(clean);
  const clr = clrNameOf(base);
  return clr.split('.').pop() ?? base;
}

export class Index {
  readonly files = new Map<string, FileInfo>();
  readonly projects = new Map<string, CsProjInfo>();
  private readonly byFqn = new Map<string, Sym[]>();
  private readonly byShort = new Map<string, Sym[]>();
  private readonly byNamespace = new Map<string, Sym[]>();
  private readonly globalsByChar = new Map<string, Sym[]>();
  private readonly workspaceTypesByChar = new Map<string, Sym[]>();
  private readonly extensionMethods = new Map<string, Sym[]>();
  private readonly memberCache = new Map<string, Sym[]>();
  private readonly memberByNameCache = new Map<string, Map<string, Sym[]>>();
  private readonly keyTable = new Map<string, { uri: string; use: FrameworkKeyUse }[]>();
  private readonly deprecatedCounts = new Map<string, number>();
  private readonly implicitGlobalUsings = new Set<string>();
  private cachedGlobalUsings?: Set<string>;
  private cachedGlobalStaticUsings?: Set<string>;
  private children?: Map<string, Sym[]>;
  private _symbolCount = 0;
  private _workspaceSymbolCount = 0;

  get symbolCount(): number {
    return this._symbolCount;
  }

  /** Number of indexed top-level symbols from workspace files (excluding BCL and NuGet stubs). */
  get workspaceSymbolCount(): number {
    return this._workspaceSymbolCount;
  }

  /** Number of indexed top-level symbols from bundled BCL and NuGet stubs. */
  get stubSymbolCount(): number {
    return Math.max(0, this._symbolCount - this._workspaceSymbolCount);
  }

  get globalUsings(): ReadonlySet<string> {
    if (!this.cachedGlobalUsings) {
      this.cachedGlobalUsings = new Set<string>(this.implicitGlobalUsings);
      for (const proj of this.projects.values()) {
        if (proj.implicitUsings) {
          for (const ns of implicitGlobalUsings(proj.sdk)) {
            this.cachedGlobalUsings.add(ns);
          }
        }
      }
      for (const f of this.files.values()) {
        for (const gu of f.globalUsings) {
          if (gu.target && !gu.isStatic && !gu.alias) this.cachedGlobalUsings.add(gu.target);
        }
      }
    }
    return this.cachedGlobalUsings;
  }

  get globalStaticUsings(): ReadonlySet<string> {
    if (!this.cachedGlobalStaticUsings) {
      this.cachedGlobalStaticUsings = new Set<string>();
      for (const f of this.files.values()) {
        for (const gu of f.globalUsings) {
          if (gu.target && gu.isStatic) this.cachedGlobalStaticUsings.add(gu.target);
        }
      }
    }
    return this.cachedGlobalStaticUsings;
  }

  addImplicitGlobalUsing(ns: string): void {
    this.implicitGlobalUsings.add(ns);
    this.cachedGlobalUsings = undefined;
  }

  hasDeprecatedName(name: string): boolean {
    return this.deprecatedCounts.has(name);
  }

  globalCandidates(firstChar?: string): readonly Sym[] {
    if (firstChar) return this.globalsByChar.get(firstChar) ?? [];
    const out: Sym[] = [];
    for (const list of this.globalsByChar.values()) {
      for (const s of list) {
        out.push(s);
        if (out.length >= 250) return out;
      }
    }
    return out;
  }

  workspaceTypeCandidates(firstChar?: string): readonly Sym[] {
    if (firstChar) return this.workspaceTypesByChar.get(firstChar) ?? [];
    const out: Sym[] = [];
    for (const list of this.workspaceTypesByChar.values()) {
      for (const s of list) {
        out.push(s);
        if (out.length >= 250) return out;
      }
    }
    return out;
  }

  keys(kind: FrameworkKeyKind, name: string): readonly { uri: string; use: FrameworkKeyUse }[] {
    return this.keyTable.get(`${kind}:${name}`) ?? [];
  }

  definedKeys(kind: FrameworkKeyKind): string[] {
    const out: string[] = [];
    for (const list of this.keyTable.values()) {
      if (list[0]?.use.kind === kind && list.some((e) => e.use.declares)) {
        out.push(list[0].use.name);
      }
    }
    return out;
  }

  setProject(proj: CsProjInfo): void {
    this.projects.set(proj.uri, proj);
    this.cachedGlobalUsings = undefined;
  }

  deleteProject(uri: string): void {
    this.projects.delete(uri);
    this.cachedGlobalUsings = undefined;
  }

  /** Releases all indexed files, symbols, projects, and caches (called on workspace disposal). */
  clear(): void {
    this.files.clear();
    this.projects.clear();
    this.byFqn.clear();
    this.byShort.clear();
    this.byNamespace.clear();
    this.globalsByChar.clear();
    this.workspaceTypesByChar.clear();
    this.extensionMethods.clear();
    this.memberCache.clear();
    this.memberByNameCache.clear();
    this.keyTable.clear();
    this.deprecatedCounts.clear();
    this.implicitGlobalUsings.clear();
    this.cachedGlobalUsings = undefined;
    this.cachedGlobalStaticUsings = undefined;
    this.children = undefined;
    this._symbolCount = 0;
    this._workspaceSymbolCount = 0;
  }

  set(info: FileInfo): void {
    const prevHadGlobals = (this.files.get(info.uri)?.globalUsings.length ?? 0) > 0;
    this.delete(info.uri);
    this.memberCache.clear();
    this.memberByNameCache.clear();
    this.children = undefined;
    if (prevHadGlobals || info.globalUsings.length > 0) {
      this.cachedGlobalUsings = undefined;
      this.cachedGlobalStaticUsings = undefined;
    }
    this.files.set(info.uri, info);

    const indexSym = (sym: Sym, isTopLevel: boolean): void => {
      const fqnList = this.byFqn.get(sym.fqn);
      if (fqnList) fqnList.push(sym);
      else this.byFqn.set(sym.fqn, [sym]);

      const shortList = this.byShort.get(sym.name);
      if (shortList) shortList.push(sym);
      else this.byShort.set(sym.name, [sym]);

      if (sym.deprecated) {
        this.deprecatedCounts.set(sym.name, (this.deprecatedCounts.get(sym.name) ?? 0) + 1);
      }

      if (isTopLevel) {
        this._symbolCount++;
        if (!info.isStub) this._workspaceSymbolCount++;
        if (sym.namespace) {
          const nsList = this.byNamespace.get(sym.namespace);
          if (nsList) nsList.push(sym);
          else this.byNamespace.set(sym.namespace, [sym]);
        }
        const ch = sym.name[0]?.toLowerCase();
        if (ch) {
          const bucketMap = info.isStub ? this.globalsByChar : this.workspaceTypesByChar;
          const b = bucketMap.get(ch);
          if (b) b.push(sym);
          else bucketMap.set(ch, [sym]);
        }
      }

      if (sym.isExtensionMethod && sym.extensionTarget) {
        const key = extensionKeyOf(sym.extensionTarget);
        const list = this.extensionMethods.get(key);
        if (list) list.push(sym);
        else this.extensionMethods.set(key, [sym]);
      }

      if (sym.members) {
        for (const m of sym.members) indexSym(m, false);
      }
    };

    for (const sym of info.symbols) indexSym(sym, true);

    for (const use of info.keys) {
      const k = `${use.kind}:${use.name}`;
      const list = this.keyTable.get(k);
      if (list) list.push({ uri: info.uri, use });
      else this.keyTable.set(k, [{ uri: info.uri, use }]);
    }
  }

  delete(uri: string): void {
    const info = this.files.get(uri);
    if (!info) return;
    this.files.delete(uri);
    this.memberCache.clear();
    this.memberByNameCache.clear();
    this.children = undefined;
    if (info.globalUsings.length > 0) {
      this.cachedGlobalUsings = undefined;
      this.cachedGlobalStaticUsings = undefined;
    }

    const fqns = new Set<string>();
    const shorts = new Set<string>();
    const namespaces = new Set<string>();
    const chars = new Set<string>();
    const extKeys = new Set<string>();

    const collectSym = (sym: Sym, isTopLevel: boolean): void => {
      fqns.add(sym.fqn);
      shorts.add(sym.name);

      if (sym.deprecated) {
        const c = (this.deprecatedCounts.get(sym.name) ?? 1) - 1;
        if (c > 0) this.deprecatedCounts.set(sym.name, c);
        else this.deprecatedCounts.delete(sym.name);
      }

      if (isTopLevel) {
        this._symbolCount = Math.max(0, this._symbolCount - 1);
        if (!info.isStub) this._workspaceSymbolCount = Math.max(0, this._workspaceSymbolCount - 1);
        if (sym.namespace) namespaces.add(sym.namespace);
        const ch = sym.name[0]?.toLowerCase();
        if (ch) chars.add(ch);
      }

      if (sym.isExtensionMethod && sym.extensionTarget) {
        extKeys.add(extensionKeyOf(sym.extensionTarget));
      }

      if (sym.members) {
        for (const m of sym.members) collectSym(m, false);
      }
    };

    for (const sym of info.symbols) collectSym(sym, true);

    const pruneMap = <T extends { uri: string }>(map: Map<string, T[]>, keys: ReadonlySet<string>): void => {
      for (const k of keys) {
        const rest = map.get(k)?.filter((s) => s.uri !== uri);
        if (rest?.length) map.set(k, rest);
        else map.delete(k);
      }
    };

    pruneMap(this.byFqn, fqns);
    pruneMap(this.byShort, shorts);
    pruneMap(this.byNamespace, namespaces);
    pruneMap(info.isStub ? this.globalsByChar : this.workspaceTypesByChar, chars);
    pruneMap(this.extensionMethods, extKeys);
    pruneMap(this.keyTable, new Set(info.keys.map((u) => `${u.kind}:${u.name}`)));
  }

  byFqnAll(fqn: string): readonly Sym[] {
    return this.byFqn.get(fqn) ?? [];
  }

  byShortAll(name: string): readonly Sym[] {
    return this.byShort.get(name) ?? [];
  }

  inNamespace(ns: string): readonly Sym[] {
    return this.byNamespace.get(ns) ?? [];
  }

  /** Resolves a type name using explicit usings, global usings, and enclosing namespace. */
  resolveType(name: string, file?: FileInfo, currentNs?: string): Sym | undefined {
    const clean = baseTypeName(name);
    if (!clean) return undefined;

    // 1. Direct FQN lookup (qualified names only; bare global-namespace types are checked after explicit usings)
    if (clean.includes('.')) {
      const exact = this.byFqn.get(clean);
      if (exact && exact.length > 0) return exact[0];
    }

    // 2. Alias lookup
    if (file) {
      for (const u of file.usings) {
        if (u.alias === clean) {
          const aliased = this.byFqn.get(baseTypeName(u.target));
          if (aliased?.length) return aliased[0];
        }
      }
    }

    // 3. Enclosing namespace & parent namespaces (or same-file global type)
    if (currentNs) {
      let ns = currentNs;
      while (ns) {
        const found = this.byFqn.get(`${ns}.${clean}`);
        if (found?.length) return found[0];
        const dot = ns.lastIndexOf('.');
        ns = dot > 0 ? ns.slice(0, dot) : '';
      }
    } else if (file) {
      const sameFile = this.byFqn.get(clean)?.find((s) => s.uri === file.uri);
      if (sameFile) return sameFile;
    }

    // 4. File usings
    if (file) {
      for (const u of file.usings) {
        if (!u.alias && !u.isStatic) {
          const found = this.byFqn.get(`${u.target}.${clean}`);
          if (found?.length) return found[0];
        }
      }
    }

    // 5. Global & implicit usings
    for (const gu of this.globalUsings) {
      const found = this.byFqn.get(`${gu}.${clean}`);
      if (found?.length) return found[0];
    }
    const sysDefaults = ['System', 'System.Collections.Generic', 'System.Linq', 'System.Threading.Tasks', 'System.IO'];
    for (const ns of sysDefaults) {
      const found = this.byFqn.get(`${ns}.${clean}`);
      if (found?.length) return found[0];
    }

    // 5b. Global-namespace fallback (top-level types with no namespace)
    const globalExact = this.byFqn.get(clean);
    if (globalExact && globalExact.length > 0) return globalExact[0];

    // 6. Unique short-name fallback (prefer non-stub workspace types first)
    const shorts = this.byShort.get(clean)?.filter((s) =>
      s.kind === 'class' || s.kind === 'struct' || s.kind === 'interface' || s.kind === 'enum' || s.kind === 'record' || s.kind === 'delegate'
    );
    if (shorts && shorts.length > 0) {
      return shorts.find((s) => !this.files.get(s.uri)?.isStub) ?? shorts[0];
    }
    return undefined;
  }

  /** Iterative, cycle-safe lineage (type + partial siblings + base classes + interfaces). */
  lineage(typeSym: Sym): Sym[] {
    const result: Sym[] = [];
    const seen = new Set<string>();
    const queue: Sym[] = [typeSym];

    while (queue.length > 0 && result.length < 64) {
      const cur = queue.shift()!;
      if (seen.has(cur.fqn)) continue;
      seen.add(cur.fqn);

      // Include all partial declarations of `cur.fqn`
      const parts = this.byFqn.get(cur.fqn) ?? [cur];
      for (const p of parts) {
        result.push(p);
        if (p.bases) {
          const file = this.files.get(p.uri);
          for (const b of p.bases) {
            const resolved = this.resolveType(b, file, p.container ?? p.namespace);
            if (resolved && !seen.has(resolved.fqn)) {
              queue.push(resolved);
            }
          }
        }
      }
    }

    // Implicit System.Object base for classes/records/structs
    if (typeSym.fqn !== 'System.Object' && typeSym.kind !== 'interface') {
      const obj = this.byFqn.get('System.Object')?.[0];
      if (obj && !seen.has(obj.fqn)) result.push(obj);
    }
    return result;
  }

  /** Returns all members of `typeSym` (including partial parts, inherited members, and extension methods). */
  membersOf(typeSym: Sym, includeExtensions = true): Sym[] {
    const cacheKey = `${typeSym.fqn}|${includeExtensions ? '1' : '0'}`;
    const cached = this.memberCache.get(cacheKey);
    if (cached) return cached;

    // Concrete base classes precede interfaces so concrete implementations shadow interface declarations
    const lin = this.lineage(typeSym);
    const ordered = [
      ...lin.filter((t) => t.kind !== 'interface'),
      ...lin.filter((t) => t.kind === 'interface'),
    ];
    const out: Sym[] = [];
    const seenMember = new Set<string>();

    for (const t of ordered) {
      for (const m of t.members ?? []) {
        if (m.kind === 'constructor' && t.fqn !== typeSym.fqn) continue;
        const sig = m.params ? m.params.map((p) => (p.type ?? '').replace(/\s+/g, '')).join(',') : '';
        const tpCount = m.typeParams?.length ?? 0;
        const key = `${m.kind}:${m.name}:${tpCount}:${sig}`;
        if (!seenMember.has(key)) {
          seenMember.add(key);
          out.push(m);
        }
      }
    }

    if (includeExtensions) {
      for (const t of lin) {
        for (const ext of this.extensionMethods.get(t.name) ?? []) {
          const sig = ext.params ? ext.params.map((p) => (p.type ?? '').replace(/\s+/g, '')).join(',') : '';
          const tpCount = ext.typeParams?.length ?? 0;
          const key = `ext:${ext.name}:${tpCount}:${sig}`;
          if (!seenMember.has(key)) {
            seenMember.add(key);
            out.push(ext);
          }
        }
      }
    }

    if (this.memberCache.size >= 2048) {
      this.memberCache.clear();
      this.memberByNameCache.clear();
    }
    this.memberCache.set(cacheKey, out);
    return out;
  }

  /** O(1) indexed lookup of members of `typeSym` matching `name` (cached per type alongside `membersOf`). */
  membersNamed(typeSym: Sym, name: string, includeExtensions = true): readonly Sym[] {
    const cacheKey = `${typeSym.fqn}|${includeExtensions ? '1' : '0'}`;
    let byName = this.memberByNameCache.get(cacheKey);
    if (!byName) {
      byName = new Map<string, Sym[]>();
      for (const m of this.membersOf(typeSym, includeExtensions)) {
        let list = byName.get(m.name);
        if (!list) {
          list = [];
          byName.set(m.name, list);
        }
        list.push(m);
      }
      if (this.memberByNameCache.size >= 2048) {
        this.memberByNameCache.clear();
      }
      this.memberByNameCache.set(cacheKey, byName);
    }
    return byName.get(name) ?? [];
  }

  subtypesOf(typeSym: Sym): Sym[] {
    if (!this.children) {
      this.children = new Map();
      for (const file of this.files.values()) {
        for (const sym of file.symbols) {
          for (const b of sym.bases ?? []) {
            const resolved = this.resolveType(b, file, sym.namespace);
            const key = resolved?.fqn ?? baseTypeName(b);
            const list = this.children.get(key);
            if (list) list.push(sym);
            else this.children.set(key, [sym]);
          }
        }
      }
    }
    return this.children.get(typeSym.fqn) ?? this.children.get(typeSym.name) ?? [];
  }

  allSymbols(): Sym[] {
    const out: Sym[] = [];
    for (const file of this.files.values()) {
      if (file.isStub) continue;
      for (const s of file.symbols) {
        out.push(s);
        if (s.members) {
          for (const m of s.members) out.push(m);
        }
      }
    }
    return out;
  }
}

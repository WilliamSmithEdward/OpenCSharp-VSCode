/**
 * Conservative C# semantic diagnostics. Reports only high-confidence problems
 * and respects `// opencsharp-ignore`, `#pragma warning disable/restore`, and per-rule severity overrides.
 */
import type { BlockStmt, Expr, Span, TypeDecl } from './ast';
import { walk } from './ast';
import { baseTypeName } from './index';
import type { Token } from './lexer';
import type { Doc, LocalBinding, Service } from './service';

export type DiagnosticSeverity = 'error' | 'warning' | 'information' | 'hint';

export interface Problem {
  code: string;
  message: string;
  severity: DiagnosticSeverity;
  span: Span;
  unnecessary?: boolean;
  deprecated?: boolean;
}

export interface CheckOptions {
  problems: boolean;
  severity?: Record<string, string>;
}

const PRAGMA_CODE_MAP = new Map<string, string>([
  ['618', 'obsolete'],
  ['cs0618', 'obsolete'],
  ['162', 'unreachable'],
  ['cs0162', 'unreachable'],
  ['168', 'unused-variable'],
  ['cs0168', 'unused-variable'],
  ['219', 'unused-variable'],
  ['cs0219', 'unused-variable'],
  ['8019', 'unused-using'],
  ['cs8019', 'unused-using'],
  ['ide0005', 'unused-using'],
  ['1718', 'self-compare'],
  ['cs1718', 'self-compare'],
]);

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

interface PragmaRange {
  startLine: number;
  endLine: number;
  codes: Set<string> | 'all';
}

function suppressionState(doc: Doc, starts: readonly number[]): {
  byLine: Map<number, Set<string> | 'all'>;
  pragmas: PragmaRange[];
} {
  const byLine = new Map<number, Set<string> | 'all'>();
  const pragmas: PragmaRange[] = [];
  const openPragmas: { startLine: number; codes: Set<string> | 'all' }[] = [];

  for (const c of doc.comments) {
    if (c.kind === 'line') {
      const m = /opencsharp-ignore(?:-next-line)?\b(.*)$/.exec(c.text);
      if (m) {
        const line = lineNumberAt(starts, c.start) + (c.text.includes('next-line') ? 1 : 0);
        const codes = m[1].trim().split(/[\s,]+/).filter(Boolean);
        const prev = byLine.get(line);
        if (codes.length === 0 || prev === 'all') {
          byLine.set(line, 'all');
        } else if (prev) {
          for (const code of codes) prev.add(code);
        } else {
          byLine.set(line, new Set(codes));
        }
      }
    } else if (c.kind === 'directive') {
      const m = /^#\s*pragma\s+warning\s+(disable|restore)\b(.*)$/i.exec(c.text.trim());
      if (!m) continue;
      const action = m[1].toLowerCase();
      const line = lineNumberAt(starts, c.start);
      const rawCodes = m[2].replace(/\/\/.*$/, '').split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      const mapped = rawCodes.length === 0
        ? 'all' as const
        : new Set(rawCodes.map((rc) => PRAGMA_CODE_MAP.get(rc) ?? rc));

      if (action === 'disable') {
        openPragmas.push({ startLine: line, codes: mapped });
      } else {
        for (let i = openPragmas.length - 1; i >= 0; i--) {
          const op = openPragmas[i];
          if (mapped === 'all' || op.codes === 'all') {
            pragmas.push({ startLine: op.startLine, endLine: line, codes: op.codes });
            openPragmas.splice(i, 1);
          } else {
            const restored = new Set<string>();
            for (const code of mapped) {
              if (op.codes.has(code)) {
                restored.add(code);
                op.codes.delete(code);
              }
            }
            if (restored.size > 0) {
              pragmas.push({ startLine: op.startLine, endLine: line, codes: restored });
              if (op.codes.size === 0) openPragmas.splice(i, 1);
            }
          }
        }
      }
    }
  }
  for (const op of openPragmas) {
    pragmas.push({ startLine: op.startLine, endLine: Number.MAX_SAFE_INTEGER, codes: op.codes });
  }
  return { byLine, pragmas };
}

function isSuppressed(
  state: { byLine: Map<number, Set<string> | 'all'>; pragmas: PragmaRange[] },
  line: number,
  code: string,
): boolean {
  const entry = state.byLine.get(line);
  if (entry && (entry === 'all' || entry.has(code))) return true;
  for (const p of state.pragmas) {
    if (line >= p.startLine && line <= p.endLine && (p.codes === 'all' || p.codes.has(code))) {
      return true;
    }
  }
  return false;
}

function exprKey(e: Expr): string | undefined {
  if (e.kind === 'Ident') return `id:${e.name}`;
  if (e.kind === 'Literal') return `lit:${e.litKind}:${e.raw}`;
  if (e.kind === 'Member') {
    const parts: string[] = [];
    let cur: Expr = e;
    while (cur.kind === 'Member') {
      parts.push(cur.member);
      cur = cur.object;
    }
    const base = cur.kind === 'Ident'
      ? `id:${cur.name}`
      : cur.kind === 'Literal'
        ? `lit:${cur.litKind}:${cur.raw}`
        : undefined;
    if (!base) return undefined;
    parts.reverse();
    return `${base}.${parts.join('.')}`;
  }
  return undefined;
}

function collectInterpolatedIdents(raw: string, out: Set<string>): void {
  const c0 = raw.charCodeAt(0);
  const c1 = raw.charCodeAt(1);
  // $, $@, @$, $$, ...
  if (c0 !== 36 && !(c0 === 64 && c1 === 36)) return;
  if (!raw.includes('{')) return;
  let depth = 0;
  let exprStart = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch === 123 /* { */) {
      if (depth === 0 && raw.charCodeAt(i + 1) === 123 && raw.charCodeAt(0) === 36 && raw.charCodeAt(1) !== 36) {
        i++; // escaped {{ in single-$ interpolated string
        continue;
      }
      if (depth === 0) exprStart = i + 1;
      depth++;
    } else if (ch === 125 /* } */) {
      if (depth > 0) {
        depth--;
        if (depth === 0 && exprStart >= 0) {
          const seg = raw.slice(exprStart, i);
          for (const m of seg.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
            out.add(m[0]);
          }
          exprStart = -1;
        }
      }
    }
  }
}

function tokenIndexAtOrAfter(tokens: readonly Token[], offset: number): number {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tokens[mid].start < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function checkDoc(doc: Doc, service: Service, opts: CheckOptions): Problem[] {
  if (doc.info.isStub || !opts.problems || doc.errors.length > 0) return [];
  const raw: Problem[] = [];
  const starts = buildLineStarts(doc.src);
  const suppressed = suppressionState(doc, starts);
  const overrides = opts.severity ?? {};

  const emit = (p: Problem) => {
    const ov = Object.prototype.hasOwnProperty.call(overrides, p.code) ? overrides[p.code]?.toLowerCase() : undefined;
    if (ov === 'off') return;
    if (isSuppressed(suppressed, lineNumberAt(starts, p.span.start), p.code)) return;
    const sev: DiagnosticSeverity =
      ov === 'error' || ov === 'warning' || ov === 'information' || ov === 'hint' ? ov : p.severity;
    raw.push({ ...p, severity: sev });
  };

  // Collect all identifier texts used outside using directives (code tokens, interpolated strings, XML doc crefs)
  const usedIdents = new Set<string>();
  const usingSpans = doc.info.usings
    .map((u) => [u.start, u.end] as const)
    .sort((a, b) => a[0] - b[0]);
  let usingIdx = 0;
  for (const tok of doc.tokens) {
    if (tok.kind === 'ident') {
      while (usingIdx < usingSpans.length && usingSpans[usingIdx][1] < tok.start) usingIdx++;
      if (usingIdx < usingSpans.length && tok.start >= usingSpans[usingIdx][0] && tok.end <= usingSpans[usingIdx][1]) continue;
      usedIdents.add(tok.text);
    } else if (tok.kind === 'string') {
      collectInterpolatedIdents(tok.text, usedIdents);
    }
  }
  let hasIfDirective = false;
  for (const c of doc.comments) {
    if (c.kind === 'doc' && c.text.includes('cref')) {
      for (const m of c.text.matchAll(/cref\s*=\s*"([^"]+)"/gi)) {
        for (const id of m[1].matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
          usedIdents.add(id[0]);
        }
      }
    } else if (c.kind === 'directive' && /^#\s*if\b/.test(c.text.trim())) {
      hasIfDirective = true;
    }
  }
  let rawConditionalIdents: Set<string> | undefined;
  const getRawConditionalIdents = (): Set<string> => {
    if (rawConditionalIdents) return rawConditionalIdents;
    rawConditionalIdents = new Set<string>();
    const nonUsing = doc.src.replace(/^\s*(?:global\s+)?using\b[^;\r\n]*;?/gm, '');
    for (const m of nonUsing.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
      rawConditionalIdents.add(m[0]);
    }
    return rawConditionalIdents;
  };

  // 1. Unused usings (only for pure workspace namespaces; never flag partial System.*/Microsoft.*/stub namespaces)
  for (const u of doc.info.usings) {
    if (u.isStatic) continue;
    if (u.alias) {
      if (!usedIdents.has(u.alias) && !(hasIfDirective && getRawConditionalIdents().has(u.alias))) {
        emit({
          code: 'unused-using',
          message: `Using alias '${u.alias}' is unnecessary.`,
          severity: 'hint',
          span: u,
          unnecessary: true,
        });
      }
      continue;
    }
    if (u.target === 'System' || u.target.startsWith('System.') || u.target === 'Microsoft' || u.target.startsWith('Microsoft.')) {
      continue;
    }
    const nsTypes = service.index.inNamespace(u.target);
    if (nsTypes.length === 0 || nsTypes.some((s) => service.index.files.get(s.uri)?.isStub)) {
      continue;
    }
    const matchesSet = (idSet: Set<string>) =>
      nsTypes.some((s) => {
        if (idSet.has(s.name)) return true;
        if (s.name.endsWith('Attribute') && idSet.has(s.name.slice(0, -'Attribute'.length))) return true;
        if (s.members?.some((m) => m.isExtensionMethod && idSet.has(m.name))) return true;
        return false;
      });
    const used = matchesSet(usedIdents) || (hasIfDirective && matchesSet(getRawConditionalIdents()));
    if (!used) {
      emit({
        code: 'unused-using',
        message: `Using directive '${u.target}' is unnecessary.`,
        severity: 'hint',
        span: u,
        unnecessary: true,
      });
    }
  }

  // 2. AST walk checks
  const checkBlock = (block: BlockStmt): void => {
    let terminated = false;
    for (const s of block.stmts) {
      if (s.labeled) {
        terminated = false;
      }
      if (terminated) {
        if (s.kind === 'LocalFunc' || s.kind === 'Empty') continue;
        emit({
          code: 'unreachable',
          message: 'Unreachable code detected.',
          severity: 'hint',
          span: s,
          unnecessary: true,
        });
        break;
      }
      if (s.kind === 'Return' || s.kind === 'Throw' || s.kind === 'Break' || s.kind === 'Continue') {
        terminated = true;
      }
    }
  };

  let baseObsoleteScope: Set<string> | undefined;
  const scopeLocalsCache = new Map<number, Map<string, LocalBinding>>();
  const getBaseObsoleteScope = (): Set<string> => {
    if (!baseObsoleteScope) {
      baseObsoleteScope = new Set<string>([
        ...doc.info.usings.filter((u) => !u.alias && !u.isStatic).map((u) => u.target),
        ...service.index.globalUsings,
        'System',
        'System.Collections.Generic',
        'System.Linq',
        'System.Threading.Tasks',
        'System.IO',
      ]);
    }
    return baseObsoleteScope;
  };

  walk(doc.ast, (node) => {
    if (node.kind === 'Block') {
      checkBlock(node);
    } else if (node.kind === 'Binary' && ['==', '!=', '<', '>', '<=', '>='].includes(node.op)) {
      const lk = exprKey(node.left);
      const rk = exprKey(node.right);
      if (lk && lk === rk && !lk.startsWith('lit:')) {
        emit({
          code: 'self-compare',
          message: `Comparison made to same variable on both sides of '${node.op}'.`,
          severity: 'warning',
          span: node,
        });
      }
    } else if (node.kind === 'Switch') {
      const seen = new Set<string>();
      for (const sec of node.sections) {
        if (sec.hasWhen) continue;
        for (const lbl of sec.labels) {
          if (lbl !== null && lbl.kind !== 'Literal' && lbl.kind !== 'Member') continue;
          const key = lbl === null ? 'default' : exprKey(lbl);
          if (!key) continue;
          if (seen.has(key)) {
            emit({
              code: 'duplicate-case',
              message: `The switch statement contains multiple cases with the same label.`,
              severity: 'error',
              span: lbl ?? sec,
            });
          }
          seen.add(key);
        }
      }
    } else if (node.kind === 'Method') {
      if (node.modifiers.includes('async') && node.returnType === 'void') {
        const isEventHandler = node.params.length === 2 && /EventArgs/i.test(node.params[1].type ?? '');
        if (!isEventHandler) {
          emit({
            code: 'async-void',
            message: `Avoid 'async void' methods; prefer returning 'Task' so exceptions can be observed.`,
            severity: 'warning',
            span: node.nameSpan,
          });
        }
      }
      if (node.body) {
        checkUnusedLocals(doc, node.body, hasIfDirective, emit);
      }
    } else if (node.kind === 'Type') {
      checkUnimplementedInterfaces(doc, node, service, hasIfDirective, emit);
    } else if (node.kind === 'Ident' && service.index.hasDeprecatedName(node.name)) {
      const ctx = service.enclosingContext(doc, node.start);
      // C# never emits CS0618 inside `nameof(...)`
      if (ctx.path.some((n) => n.kind === 'NameOf')) return;
      // C# CS0618: obsolete warnings are suppressed inside [Obsolete] methods or types
      const inObsoleteType = ctx.type?.attributes.some((a) => a.name.endsWith('Obsolete') || a.name.endsWith('ObsoleteAttribute'));
      const inObsoleteMethod = ctx.method && 'attributes' in ctx.method
        && ctx.method.attributes.some((a) => a.name.endsWith('Obsolete') || a.name.endsWith('ObsoleteAttribute'));
      if (inObsoleteType || inObsoleteMethod) return;
      const res = service.resolve(doc, node.start, scopeLocalsCache);
      if (res?.sym?.deprecated && res.sym.name === node.name && !(res.sym.uri === doc.uri && res.sym.nameSpan.start === node.start)) {
        // Respect `#pragma warning disable <DiagnosticId>` for `[Obsolete(..., DiagnosticId = "...")]` (literal or const ref)
        if (res.sym.obsoleteId) {
          let diagId = res.sym.obsoleteId;
          if (diagId.startsWith('ref:')) {
            const refPath = diagId.slice(4);
            const dot = refPath.lastIndexOf('.');
            const typeSym = dot > 0 ? service.index.resolveType(refPath.slice(0, dot), service.index.files.get(res.sym.uri), res.sym.namespace) : undefined;
            const constMem = typeSym?.members?.find((m) => m.name === refPath.slice(dot + 1) && m.value);
            diagId = constMem?.value ? constMem.value.replace(/^["@]+|"$/g, '').toLowerCase() : '';
          }
          if (diagId && isSuppressed(suppressed, lineNumberAt(starts, node.start), diagId)) return;
        }
        const parentNode = ctx.path.length >= 2 ? ctx.path[ctx.path.length - 2] : undefined;
        // A method group cannot be the receiver of `.Member` (e.g. generic type `SizeOf<T>.Get()` shadowed by `[Obsolete]` method `SizeOf`)
        if (parentNode?.kind === 'Member' && parentNode.object === node && res.sym.kind === 'method') return;
        // For type references (`Activity.Current`), skip if a member access targets a member that does not exist on the
        // resolved obsolete type, if the type came from an un-imported namespace fallback (external BCL/NuGet shadow),
        // or if a non-obsolete same-arity type exists under the same FQN.
        if (res.sym.kind === 'class' || res.sym.kind === 'struct' || res.sym.kind === 'interface' || res.sym.kind === 'enum' || res.sym.kind === 'record' || res.sym.kind === 'delegate') {
          if (parentNode?.kind === 'Member' && parentNode.object === node) {
            if (service.index.membersNamed(res.sym, parentNode.member).length === 0) return;
          }
          const isExplicitMember = parentNode?.kind === 'Member' && parentNode.memberSpan.start === node.start;
          const isAliased = doc.info.usings.some((u) => u.alias === node.name);
          if (!isExplicitMember && !isAliased && res.sym.namespace) {
            const baseScope = getBaseObsoleteScope();
            let nsInScope = baseScope.has(res.sym.namespace);
            if (!nsInScope) {
              let curNs = ctx.ns ?? doc.info.namespaces[0] ?? '';
              while (curNs) {
                if (curNs === res.sym.namespace) {
                  nsInScope = true;
                  break;
                }
                const dot = curNs.lastIndexOf('.');
                curNs = dot > 0 ? curNs.slice(0, dot) : '';
              }
            }
            if (!nsInScope) return;
          }
          const sameFqn = service.index.byFqnAll(res.sym.fqn);
          if (sameFqn.length > 1) {
            const nextTok = doc.tokens[tokenIndexAtOrAfter(doc.tokens, node.end)];
            const hasTypeArgs = nextTok?.text === '<';
            const sameArity = sameFqn.filter((s) => ((s.typeParams?.length ?? 0) > 0) === hasTypeArgs);
            if (sameArity.length === 0 || sameArity.some((s) => !s.deprecated)) return;
          }
        }
        // When calling an overloaded method, do not warn if a non-obsolete overload can accept the argument count
        if (parentNode?.kind === 'Call' && res.sym.kind === 'method' && res.sym.container) {
          const owner = service.index.byFqnAll(res.sym.container)[0];
          const overloads = owner ? service.index.membersNamed(owner, res.sym.name).filter((m) => m.kind === 'method') : [];
          if (overloads.length > 1) {
            const argCount = parentNode.args.length;
            const accepts = (m: typeof overloads[number]): boolean => {
              const ps = m.params ?? [];
              const hasParams = ps.length > 0 && ps[ps.length - 1].modifiers.includes('params');
              let minReq = 0;
              for (const p of ps) {
                if (p.hasDefault || p.modifiers.includes('params')) break;
                minReq++;
              }
              return argCount >= minReq && (hasParams || argCount <= ps.length);
            };
            const matching = overloads.filter(accepts);
            if (matching.length > 0 && matching.some((m) => !m.deprecated)) return;
            if (matching.length === 0 && overloads.some((m) => !m.deprecated)) return;
          }
        }
        emit({
          code: 'obsolete',
          message: `'${node.name}' is obsolete.`,
          severity: 'warning',
          span: node,
          deprecated: true,
        });
      }
    }
  });

  return raw;
}

function checkUnusedLocals(doc: Doc, body: BlockStmt, hasIfDirective: boolean, emit: (p: Problem) => void): void {
  const decls: { name: string; span: Span }[] = [];
  for (const s of body.stmts) {
    if (s.kind === 'LocalVar') {
      for (const d of s.decls) {
        if (d.name !== '_' && d.initializer && d.initializer.kind === 'Literal') {
          decls.push({ name: d.name, span: d.nameSpan });
        }
      }
    }
  }
  if (decls.length === 0) return;

  const declStarts = new Set(decls.map((d) => d.span.start));
  const reads = new Set<string>();
  const startIdx = tokenIndexAtOrAfter(doc.tokens, body.start);
  for (let i = startIdx; i < doc.tokens.length; i++) {
    const tok = doc.tokens[i];
    if (tok.start >= body.end) break;
    if (tok.kind === 'ident') {
      if (!declStarts.has(tok.start)) reads.add(tok.text);
    } else if (tok.kind === 'string') {
      collectInterpolatedIdents(tok.text, reads);
    }
  }

  let bodyConditionalCounts: Map<string, number> | undefined;
  for (const d of decls) {
    if (!reads.has(d.name)) {
      if (hasIfDirective) {
        if (!bodyConditionalCounts) {
          bodyConditionalCounts = new Map();
          const slice = doc.src.slice(body.start, body.end);
          if (/^\s*#\s*if\b/m.test(slice)) {
            for (const m of slice.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
              bodyConditionalCounts.set(m[0], (bodyConditionalCounts.get(m[0]) ?? 0) + 1);
            }
          }
        }
        if ((bodyConditionalCounts.get(d.name) ?? 0) > 1) continue;
      }
      emit({
        code: 'unused-variable',
        message: `The variable '${d.name}' is assigned but its value is never used.`,
        severity: 'warning',
        span: d.span,
        unnecessary: true,
      });
    }
  }
}

function genericArityOf(raw: string): number {
  const lt = raw.indexOf('<');
  const gt = raw.lastIndexOf('>');
  if (lt < 0 || gt <= lt) return 0;
  let depth = 0;
  let count = 1;
  for (let i = lt + 1; i < gt; i++) {
    const ch = raw[i];
    if (ch === '<' || ch === '(') depth++;
    else if (ch === '>' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) count++;
  }
  return count;
}

function checkUnimplementedInterfaces(doc: Doc, td: TypeDecl, service: Service, hasIfDirective: boolean, emit: (p: Problem) => void): void {
  if (td.typeKind === 'interface' || td.typeKind === 'enum' || td.modifiers.includes('abstract') || td.modifiers.includes('partial')) {
    return;
  }
  const ctx = service.enclosingContext(doc, td.nameSpan.start);
  const ns = ctx.ns ?? doc.info.namespaces[0];
  const enclosingTypes: string[] = [];
  for (const n of ctx.path) {
    if (n.kind === 'Type' && n !== td) enclosingTypes.push(n.name);
  }
  const scopePrefix = [ns, ...enclosingTypes].filter(Boolean).join('.');
  const exactFqn = scopePrefix ? `${scopePrefix}.${td.name}` : td.name;
  const typeSym = service.index.byFqnAll(exactFqn).find((s) => s.uri === doc.uri && s.nameSpan.start === td.nameSpan.start)
    ?? service.index.resolveType(td.name, doc.info, scopePrefix || ns);
  if (!typeSym) return;

  const buildScope = (file: Doc['info'] | undefined, prefix: string | undefined): Set<string> => {
    const s = new Set<string>([
      ...(file?.usings.filter((u) => !u.alias && !u.isStatic).map((u) => u.target) ?? []),
      ...service.index.globalUsings,
      'System',
      'System.Collections.Generic',
      'System.Linq',
      'System.Threading.Tasks',
      'System.IO',
    ]);
    let cur = prefix;
    while (cur) {
      s.add(cur);
      const dot = cur.lastIndexOf('.');
      cur = dot > 0 ? cur.slice(0, dot) : '';
    }
    return s;
  };
  const inScopeNs = buildScope(doc.info, scopePrefix || ns);
  const resolvesInScope = (rawBase: string, file: Doc['info'] | undefined, prefix: string | undefined, scopeSet: Set<string>): boolean => {
    const clean = baseTypeName(rawBase);
    const arity = genericArityOf(rawBase);
    const sym = service.index.resolveType(clean, file, prefix);
    if (!sym) return false;
    if (!clean.includes('.')) {
      const symScope = sym.container ?? sym.namespace;
      if (symScope && !scopeSet.has(symScope)) return false;
    }
    return service.index.byFqnAll(sym.fqn).some((s) => (s.typeParams?.length ?? 0) === arity);
  };

  // Conservative guard: if any direct or transitive base class/interface is not resolved in scope with matching arity,
  // we cannot prove an interface member is missing (it may be inherited from an external NuGet base type).
  for (const b of td.bases) {
    if (!resolvesInScope(b.name, doc.info, scopePrefix || ns, inScopeNs)) return;
  }
  for (const anc of service.index.lineage(typeSym)) {
    if (anc.kind === 'interface' || anc.fqn === 'System.Object') continue;
    const ancFile = service.index.files.get(anc.uri);
    const ancPrefix = anc.container ?? anc.namespace;
    const ancScope = buildScope(ancFile, ancPrefix);
    for (const ab of anc.bases ?? []) {
      if (!resolvesInScope(ab, ancFile, ancPrefix, ancScope)) return;
    }
  }

  const ownAndInherited = new Set<string>([
    'Equals', 'GetHashCode', 'GetType', 'ToString',
    ...service.index
      .membersOf(typeSym, false)
      .filter((m) => m.container !== undefined && service.index.byFqnAll(m.container)[0]?.kind !== 'interface')
      .map((m) => m.name.split('.').pop() ?? m.name),
  ]);
  for (const m of td.members) {
    if ('name' in m && typeof m.name === 'string') ownAndInherited.add(m.name.split('.').pop() ?? m.name);
  }

  for (const b of td.bases) {
    const baseClean = baseTypeName(b.name);
    const arity = genericArityOf(b.name);
    const baseSym = service.index.resolveType(baseClean, doc.info, scopePrefix || ns);
    if (!baseSym || baseSym.kind !== 'interface') continue;
    // Require exact namespace/enclosing-type scope (or qualified base name) to avoid cross-version/cross-project false matches
    const isQualified = baseClean.includes('.');
    const symScope = baseSym.container ?? baseSym.namespace;
    if (!isQualified && symScope && !inScopeNs.has(symScope)) continue;
    // Match generic arity (e.g. `IFoo` vs `IFoo<T>`) and skip ambiguous multi-definition interfaces
    const sameArity = service.index.byFqnAll(baseSym.fqn).filter((s) => s.kind === 'interface' && (s.typeParams?.length ?? 0) === arity);
    if (sameArity.length === 0) continue;
    if (sameArity.length > 1 && sameArity.some((s) => !s.isPartial)) continue;
    const iface = sameArity[0];
    let bodyConditionalIdents: Set<string> | undefined;
    const isConditionalMember = (memberName: string): boolean => {
      if (!hasIfDirective || !td.bodySpan) return false;
      if (!bodyConditionalIdents) {
        bodyConditionalIdents = new Set();
        const bodySlice = doc.src.slice(td.bodySpan.start, td.bodySpan.end);
        if (/^\s*#\s*if\b/m.test(bodySlice)) {
          for (const m of bodySlice.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
            bodyConditionalIdents.add(m[0]);
          }
        }
      }
      return bodyConditionalIdents.has(memberName);
    };
    const missing = (iface.members ?? []).filter(
      (m) => (m.kind === 'method' || m.kind === 'property')
        && !m.hasBody
        && !m.modifiers.includes('private')
        && !(m.modifiers.includes('static') && !m.modifiers.includes('abstract'))
        && !m.name.startsWith('operator ')
        && !m.name.startsWith('implicit ')
        && !m.name.startsWith('explicit ')
        && !ownAndInherited.has(m.name)
        && !isConditionalMember(m.name),
    );
    if (missing.length > 0) {
      emit({
        code: 'unimplemented-interface',
        message: `'${td.name}' does not implement interface member '${iface.name}.${missing[0].name}'.`,
        severity: 'error',
        span: b.span,
      });
    }
  }
}

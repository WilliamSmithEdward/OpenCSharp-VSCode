/**
 * C# code actions, quick fixes, and refactorings as pure character-offset edits.
 */
import type { Span, TypeDecl } from './ast';
import { pathAt, walk } from './ast';
import { checkDoc } from './checks';
import { baseTypeName } from './index';
import { KEYWORDS } from './lexer';
import type { Doc, Service, TextEdit } from './service';

export interface Action {
  title: string;
  kind: 'quickfix' | 'refactor' | 'source.organizeImports' | 'source.fixAll';
  edits: TextEdit[];
  isPreferred?: boolean;
  createFile?: { fileName: string; content: string };
}

/** Sorts usings (`System` and `System.*` first, then alphabetical) and removes unused ones if provided. */
const escIdent = (name: string): string => (KEYWORDS.has(name) ? `@${name}` : name);

const indentOfLine = (src: string, offset: number): string => {
  const lineStart = src.lastIndexOf('\n', offset) + 1;
  return /^[ \t]*/.exec(src.slice(lineStart, offset))?.[0] ?? '';
};

function splitBaseArgs(raw: string): string[] {
  const lt = raw.indexOf('<');
  const gt = raw.lastIndexOf('>');
  if (lt < 0 || gt <= lt) return [];
  const inner = raw.slice(lt + 1, gt);
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '<' || ch === '(') depth++;
    else if (ch === '>' || ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const MAX_SUB_TYPE_LEN = 512;
const MAX_REWRITE_SPAN = 250_000;
const MAX_INVERT_IF_SPAN = 100_000;
const MAX_PROP_EXPR_BODY_SPAN = 4096;
const STMT_KINDS = new Set([
  'ExprStmt', 'LocalVar', 'Return', 'Throw', 'If', 'For', 'ForEach', 'While',
  'Do', 'Switch', 'Try', 'Break', 'Continue', 'UsingStmt', 'Lock',
]);
const EXTRACTABLE = new Set([
  'Literal', 'Ident', 'Member', 'Call', 'Index', 'New', 'Unary', 'Binary',
  'Ternary', 'Cast', 'Await', 'TypeOf', 'NameOf', 'Default', 'Collection',
  'Tuple', 'SwitchExpr', 'Query',
]);
const VALUE_TYPES = new Set([
  'int', 'long', 'short', 'byte', 'sbyte', 'uint', 'ulong', 'ushort', 'bool', 'char', 'float', 'double', 'decimal',
]);
const RESERVED_CALLS = new Set([
  'nameof', 'typeof', 'sizeof', 'default', 'checked', 'unchecked', 'unsafe', 'switch', 'delegate',
]);
const NON_IGNORABLE = new Set(['syntax', 'compile', 'lang-version', 'source.organizeImports']);

function subTypeParams(raw: string | undefined, typeParams: readonly string[] | undefined, typeArgs: readonly string[]): string | undefined {
  if (!raw || !typeParams?.length || !typeArgs.length) return raw;
  if (raw.length > MAX_SUB_TYPE_LEN) return raw;
  const map = new Map<string, string>();
  const n = Math.min(typeParams.length, typeArgs.length);
  for (let i = 0; i < n; i++) {
    if (typeArgs[i].length <= MAX_SUB_TYPE_LEN) map.set(typeParams[i], typeArgs[i]);
  }
  const out = raw.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (id) => map.get(id) ?? id);
  return out.length <= MAX_SUB_TYPE_LEN ? out : raw;
}

export function organizeUsings(doc: Doc, unusedTargets?: ReadonlySet<string>): TextEdit[] {
  const usings = doc.ast.usings.filter((u) => !u.isGlobal);
  if (usings.length === 0) return [];
  const start = usings[0].start;
  const end = usings[usings.length - 1].end;
  // Never smash across preprocessor directives (#if/#region), comments, or interleaved global usings
  const existing = doc.src.slice(start, end);
  if (/(?:^\s*#|\/\/|\/\*|\bglobal\s+using\b)/m.test(existing)) return [];

  const kept = usings.filter((u) => !unusedTargets?.has(u.alias ?? u.target));
  const seen = new Set<string>();
  const unique = kept.filter((u) => {
    const k = `${u.isStatic ? 's:' : ''}${u.alias ? `${u.alias}=` : ''}${u.target}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  unique.sort((a, b) => {
    const aSys = a.target === 'System' || a.target.startsWith('System.') ? 0 : 1;
    const bSys = b.target === 'System' || b.target.startsWith('System.') ? 0 : 1;
    if (aSys !== bSys) return aSys - bSys;
    return a.target.localeCompare(b.target);
  });

  const formatted = unique
    .map((u) => `using ${u.isStatic ? 'static ' : ''}${u.alias ? `${u.alias} = ` : ''}${u.target};`)
    .join('\n');

  if (doc.src.slice(start, end) === formatted) return [];
  return [{ span: { start, end }, newText: formatted }];
}

/** Returns a TextEdit that inserts `using <namespace>;` in the right place if not already present. */
export function addUsingEdit(doc: Doc, namespace: string): TextEdit | undefined {
  if (!namespace) return undefined;
  if (doc.info.usings.some((u) => !u.alias && !u.isStatic && u.target === namespace)) return undefined;
  if (doc.info.namespaces.includes(namespace)) return undefined;
  const line = `using ${namespace};\n`;
  if (doc.ast.usings.length > 0) {
    const last = doc.ast.usings[doc.ast.usings.length - 1];
    const nl = doc.src.indexOf('\n', last.end);
    const insertAt = nl >= 0 ? nl + 1 : last.end;
    return { span: { start: insertAt, end: insertAt }, newText: nl >= 0 ? line : `\n${line}` };
  }
  // Respect leading file-header comments and `#nullable` / `#pragma` directives before inserting first `using`
  let headerEnd = 0;
  for (const c of doc.comments) {
    if (c.kind === 'doc') break;
    if (c.kind === 'directive' && !/^#\s*(?:nullable|pragma)\b/.test(c.text.trim())) break;
    if (/^\s*$/.test(doc.src.slice(headerEnd, c.start))) {
      headerEnd = c.end;
    } else {
      break;
    }
  }
  if (headerEnd > 0) {
    const nl = doc.src.indexOf('\n', headerEnd);
    let insertAt = nl >= 0 ? nl + 1 : headerEnd;
    const after = doc.src.slice(insertAt, insertAt + 256);
    const blankMatch = /^[ \t]*\r?\n/.exec(after);
    if (blankMatch) {
      insertAt += blankMatch[0].length;
      return { span: { start: insertAt, end: insertAt }, newText: `${line}\n` };
    }
    return { span: { start: insertAt, end: insertAt }, newText: `${nl >= 0 ? '\n' : '\n\n'}${line}\n` };
  }
  return { span: { start: 0, end: 0 }, newText: `${line}\n` };
}

function negateCondition(cond: string): string {
  const c = cond.trim();
  if (c.startsWith('!(') && c.endsWith(')')) return c.slice(2, -1).trim();
  if (c.startsWith('!') && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(c.slice(1))) return c.slice(1);
  if (!c.includes('"') && !c.includes("'") && !c.includes('&&') && !c.includes('||')) {
    const flips: [string, string][] = [
      ['==', '!='],
      ['!=', '=='],
      ['<=', '>'],
      ['>=', '<'],
      ['<', '>='],
      ['>', '<='],
    ];
    for (const [op, inv] of flips) {
      const parts = c.split(op);
      if (parts.length === 2 && !/[<>!=]/.test(parts[0].slice(-1)) && !/[<>!=]/.test(parts[1][0] ?? '')) {
        return `${parts[0]}${inv}${parts[1]}`;
      }
    }
  }
  if (/\bis\s+not\s+null\b/.test(c)) return c.replace(/\bis\s+not\s+null\b/, 'is null');
  if (/\bis\s+null\b/.test(c)) return c.replace(/\bis\s+null\b/, 'is not null');
  return `!(${c})`;
}

function safeLineDeleteSpan(src: string, span: Span): Span {
  const lineStart = src.lastIndexOf('\n', span.start) + 1;
  const leadOnlyWs = /^[ \t]*$/.test(src.slice(lineStart, span.start));
  const nlAfter = src.indexOf('\n', span.end);
  const trailEnd = nlAfter >= 0 ? nlAfter : src.length;
  const trailOnlyWs = /^[ \t\r]*$/.test(src.slice(span.end, trailEnd));
  if (leadOnlyWs && trailOnlyWs) {
    return { start: lineStart, end: nlAfter >= 0 ? nlAfter + 1 : src.length };
  }
  return span;
}

/** Computes unused `using` targets conservatively for `Remove and Sort Usings`. */
export function unusedUsingTargets(doc: Doc, service: Service): Set<string> {
  const unused = new Set<string>();
  const probs = checkDoc(doc, service, { problems: true });
  for (const p of probs) {
    if (p.code === 'unused-using') {
      const match = doc.info.usings.find((u) => u.start === p.span.start && u.end === p.span.end);
      if (match) unused.add(match.alias ?? match.target);
    }
  }
  return unused;
}

export function codeActions(doc: Doc, range: Span, service: Service, diagnosticCodes: readonly string[] = []): Action[] {
  const len = doc.src.length;
  const clampedStart = Math.max(0, Math.min(range.start, len));
  const clampedEnd = Math.max(clampedStart, Math.min(range.end, len));
  range = { start: clampedStart, end: clampedEnd };
  const actions: Action[] = [];
  const path = pathAt(doc.ast, range.start);

  // 1. Organize Usings (sorts System.* first AND removes conservative unused usings)
  const checkUnused = diagnosticCodes.includes('unused-using') || diagnosticCodes.includes('source.organizeImports');
  const unusedSet = checkUnused ? unusedUsingTargets(doc, service) : undefined;
  const orgEdits = organizeUsings(doc, unusedSet);
  if (orgEdits.length > 0) {
    actions.push({
      title: 'Remove and Sort Usings',
      kind: 'source.organizeImports',
      isPreferred: diagnosticCodes.includes('unused-using'),
      edits: orgEdits,
    });
  }
  if (diagnosticCodes.includes('unused-using')) {
    const hitUsing = doc.info.usings.find((u) => range.start >= u.start && range.start <= u.end);
    if (hitUsing) {
      actions.push({
        title: `Remove unnecessary using '${hitUsing.target}'`,
        kind: 'quickfix',
        isPreferred: true,
        edits: [{ span: safeLineDeleteSpan(doc.src, hitUsing), newText: '' }],
      });
    }
  }

  // 2. Auto-using quick fix for unimported type name under cursor (binary-searched, preferring identifier at boundaries)
  let lo = 0;
  let hi = doc.tokens.length - 1;
  let tokIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const t = doc.tokens[mid];
    if (range.start < t.start) hi = mid - 1;
    else if (range.start >= t.end) lo = mid + 1;
    else { tokIdx = mid; break; }
  }
  if (tokIdx >= 0 && doc.tokens[tokIdx].kind !== 'ident' && doc.tokens[tokIdx].start === range.start && tokIdx > 0 && doc.tokens[tokIdx - 1].end === range.start && doc.tokens[tokIdx - 1].kind === 'ident') {
    tokIdx--;
  } else if (tokIdx < 0 && hi >= 0 && doc.tokens[hi].end === range.start) {
    tokIdx = hi;
  }
  const tok = tokIdx >= 0 ? doc.tokens[tokIdx] : undefined;
  const prevTok = tokIdx > 0 ? doc.tokens[tokIdx - 1] : undefined;
  if (tok && tok.kind === 'ident' && prevTok?.text !== '.' && prevTok?.text !== '?.' && prevTok?.text !== '::') {
    const isTypeSym = (s: { kind: string; namespace: string }): boolean =>
      (s.kind === 'class' || s.kind === 'struct' || s.kind === 'interface' || s.kind === 'enum' || s.kind === 'record' || s.kind === 'delegate') && Boolean(s.namespace);
    let candidates = service.index.byShortAll(tok.text).filter(isTypeSym);
    if (candidates.length === 0 && (prevTok?.text === '[' || path.some((n) => n.kind === 'Attribute'))) {
      candidates = service.index.byShortAll(`${tok.text}Attribute`).filter(isTypeSym);
    }
    if (candidates.length > 0) {
      const ctx = service.enclosingContext(doc, tok.start);
      const isLocalOrMember = service.localsAt(doc, tok.start).has(tok.text)
        || (ctx.type !== undefined && ctx.type.name === tok.text)
        || (ctx.type !== undefined && (service.index.resolveType(ctx.type.name, doc.info, ctx.ns)?.members?.some((m) => m.name === tok.text) ?? false));
      if (!isLocalOrMember) {
        const inScope = new Set<string>([
          ...doc.info.usings.filter((u) => !u.alias && !u.isStatic).map((u) => u.target),
          ...service.index.globalUsings,
        ]);
        if (ctx.ns) {
          let nsCur = ctx.ns;
          while (nsCur) {
            inScope.add(nsCur);
            const dot = nsCur.lastIndexOf('.');
            nsCur = dot > 0 ? nsCur.slice(0, dot) : '';
          }
        }
        const alreadyImported = candidates.some((c) => inScope.has(c.namespace));
        if (!alreadyImported) {
          const seenNs = new Set<string>();
          for (const c of candidates) {
            if (!c.namespace || seenNs.has(c.namespace)) continue;
            seenNs.add(c.namespace);
            const edit = addUsingEdit(doc, c.namespace);
            if (edit) {
              actions.push({
                title: `using ${c.namespace};`,
                kind: 'quickfix',
                edits: [edit],
                isPreferred: candidates.length === 1,
              });
            }
          }
        }
      }
    }
  }

  // 3. Implement missing interface members on a class/struct/record
  const typeNode = [...path].reverse().find((n): n is TypeDecl => n.kind === 'Type');
  const typeIndent = typeNode ? indentOfLine(doc.src, typeNode.start) : '';
  const memberIndent = `${typeIndent}    `;
  const bodyIndent = `${memberIndent}    `;
  if (typeNode && typeNode.typeKind !== 'interface' && typeNode.typeKind !== 'enum' && typeNode.bodySpan) {
    const typeCtx = service.enclosingContext(doc, typeNode.nameSpan.start);
    const ns = typeCtx.ns ?? doc.info.namespaces[0];
    const typeSym = service.index.resolveType(typeNode.name, doc.info, ns);
    const ownNames = new Set<string>([
      'Equals', 'GetHashCode', 'GetType', 'ToString',
      ...typeNode.members.map((m) => ('name' in m ? String(m.name).split('.').pop() ?? '' : '')),
    ]);
    if (typeSym) {
      for (const m of service.index.membersOf(typeSym, false)) {
        if (m.container && service.index.byFqnAll(m.container)[0]?.kind !== 'interface') {
          ownNames.add(m.name.split('.').pop() ?? m.name);
        }
      }
    }
    const stubs: string[] = [];
    const seenStub = new Set<string>();
    const visitedIface = new Set<string>();
    for (const b of typeNode.bases) {
      const baseSym = service.index.resolveType(baseTypeName(b.name), doc.info, ns);
      if (!baseSym || baseSym.kind !== 'interface') continue;
      const queue: { iface: typeof baseSym; args: string[] }[] = [{ iface: baseSym, args: splitBaseArgs(b.name) }];
      let steps = 0;
      while (queue.length > 0 && steps++ < 48) {
        const { iface, args: ifaceArgs } = queue.shift()!;
        if (visitedIface.has(iface.fqn)) continue;
        visitedIface.add(iface.fqn);
        const parts = service.index.byFqnAll(iface.fqn);
        for (const part of parts.length > 0 ? parts : [iface]) {
          for (const m of part.members ?? []) {
            if (
              m.hasBody
              || m.modifiers.includes('private')
              || (m.modifiers.includes('static') && !m.modifiers.includes('abstract'))
              || m.name.startsWith('operator ')
              || m.name.startsWith('implicit ')
              || m.name.startsWith('explicit ')
              || ownNames.has(m.name)
              || seenStub.has(m.name)
            ) continue;
            seenStub.add(m.name);
            const resolvedRet = subTypeParams(m.type, part.typeParams ?? iface.typeParams, ifaceArgs);
            if (m.kind === 'method') {
              const ps = (m.params ?? []).map((p) => `${subTypeParams(p.type, part.typeParams ?? iface.typeParams, ifaceArgs) ?? 'object'} ${escIdent(p.name)}`).join(', ');
              stubs.push(`${memberIndent}public ${resolvedRet ?? 'void'} ${escIdent(m.name)}(${ps})\n${memberIndent}{\n${bodyIndent}throw new NotImplementedException();\n${memberIndent}}`);
            } else if (m.kind === 'property') {
              stubs.push(`${memberIndent}public ${resolvedRet ?? 'object'} ${escIdent(m.name)} { get; set; }`);
            }
          }
          const partFile = service.index.files.get(part.uri);
          for (const rawParent of part.bases ?? []) {
            const parentSym = service.index.resolveType(baseTypeName(rawParent), partFile, part.container ?? part.namespace);
            if (!parentSym || parentSym.kind !== 'interface' || visitedIface.has(parentSym.fqn)) continue;
            const mappedArgs = splitBaseArgs(rawParent).map((a) => subTypeParams(a, part.typeParams ?? iface.typeParams, ifaceArgs) ?? a);
            queue.push({ iface: parentSym, args: mappedArgs });
          }
        }
      }
    }
    if (stubs.length > 0) {
      const insertAt = typeNode.bodySpan.end - 1;
      actions.push({
        title: 'Implement interface members',
        kind: 'quickfix',
        isPreferred: diagnosticCodes.includes('unimplemented-interface'),
        edits: [{ span: { start: insertAt, end: insertAt }, newText: `\n${stubs.join('\n\n')}\n${typeIndent}` }],
      });
    }

    // 4. Generate Constructor from fields/properties
    const hasCtor = typeNode.members.some((m) => m.kind === 'Constructor') || Boolean(typeNode.primaryParams?.length);
    const assignable = typeNode.members.filter((m): m is Extract<typeof m, { kind: 'Property' | 'Field' }> =>
      (m.kind === 'Property' || m.kind === 'Field')
      && !m.modifiers.includes('static')
      && !m.modifiers.includes('const')
      && /^[A-Za-z_][A-Za-z0-9_]*$/.test(m.name)
      && !(m.kind === 'Property' && (m.isIndexer || m.exprBody))
    );
    if (!hasCtor && assignable.length > 0 && range.start <= typeNode.nameSpan.end + 40) {
      const usedParams = new Set<string>();
      const paramNames = assignable.map((m, idx) => {
        const pName = m.name.replace(/^_+/, '') || `arg${idx + 1}`;
        const rawCamel = pName[0].toLowerCase() + pName.slice(1);
        let candidate = KEYWORDS.has(rawCamel) ? `@${rawCamel}` : rawCamel;
        let suffix = 2;
        while (usedParams.has(candidate)) {
          candidate = `${rawCamel}${suffix++}`;
        }
        usedParams.add(candidate);
        return candidate;
      });
      const params = assignable.map((m, idx) => `${m.type} ${paramNames[idx]}`);
      const assigns = assignable.map((m, idx) => {
        const camel = paramNames[idx];
        const safeField = escIdent(m.name);
        const lhs = safeField === camel ? `this.${safeField}` : safeField;
        return `${bodyIndent}${lhs} = ${camel};`;
      });
      const ctorText = `\n${memberIndent}public ${typeNode.name}(${params.join(', ')})\n${memberIndent}{\n${assigns.join('\n')}\n${memberIndent}}\n${typeIndent}`;
      const insertAt = typeNode.bodySpan.end - 1;
      actions.push({
        title: `Generate constructor '${typeNode.name}(...)'`,
        kind: 'refactor',
        edits: [{ span: { start: insertAt, end: insertAt }, newText: ctorText }],
      });
    }
  }

  // 5. Generate XML Doc comment (`///`) on method or type
  const docTarget = [...path].reverse().find((n) => n.kind === 'Method' || n.kind === 'Type');
  if (docTarget && (docTarget.kind === 'Method' || docTarget.kind === 'Type') && range.start >= docTarget.start && range.start <= docTarget.nameSpan.end) {
    const lineStart = doc.src.lastIndexOf('\n', docTarget.start) + 1;
    const indent = /^[ \t]*/.exec(doc.src.slice(lineStart, docTarget.start))?.[0] ?? '';
    const lines = [`${indent}/// <summary>`, `${indent}/// ${docTarget.name}`, `${indent}/// </summary>`];
    if (docTarget.kind === 'Method') {
      for (const p of docTarget.params) {
        lines.push(`${indent}/// <param name="${p.name}"></param>`);
      }
      if (docTarget.returnType !== 'void') {
        lines.push(`${indent}/// <returns></returns>`);
      }
    }
    actions.push({
      title: 'Generate XML documentation comment',
      kind: 'refactor',
      edits: [{ span: { start: lineStart, end: lineStart }, newText: `${lines.join('\n')}\n` }],
    });
  }

  // 6. Convert block namespace to file-scoped namespace (C# 10+, only when file has a single namespace)
  const nsNode = [...path].reverse().find((n) => n.kind === 'Namespace');
  if (
    nsNode
    && nsNode.kind === 'Namespace'
    && !nsNode.fileScoped
    && nsNode.end - nsNode.start <= MAX_REWRITE_SPAN
    && range.start <= nsNode.nameSpan.end + 5
    && doc.ast.members.filter((m) => m.kind === 'Namespace').length === 1
  ) {
    const openBrace = doc.src.indexOf('{', nsNode.nameSpan.end);
    if (openBrace > 0 && nsNode.end > openBrace) {
      const inner = doc.src.slice(openBrace + 1, nsNode.end - 1).replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      const dedented = inner.split('\n').map((l) => l.replace(/^(?: {4}|\t)/, '')).join('\n');
      actions.push({
        title: 'Convert to file-scoped namespace',
        kind: 'refactor',
        edits: [{ span: nsNode, newText: `namespace ${nsNode.name};\n\n${dedented}` }],
      });
    }
  }

  // 7. Convert `var` <-> explicit type on local variable (and remove unused variable quickfix)
  const localVar = [...path].reverse().find((n) => n.kind === 'LocalVar');
  if (localVar && localVar.kind === 'LocalVar' && localVar.typeSpan && localVar.decls.length === 1) {
    const d = localVar.decls[0];
    if (diagnosticCodes.includes('unused-variable') && d.initializer?.kind === 'Literal') {
      actions.push({
        title: `Remove unused variable '${d.name}'`,
        kind: 'quickfix',
        isPreferred: true,
        edits: [{ span: safeLineDeleteSpan(doc.src, localVar), newText: '' }],
      });
    }
    if (localVar.type === 'var' && d.initializer) {
      const ctx = service.enclosingContext(doc, d.start);
      const locals = service.localsAt(doc, d.start);
      const inferred = service.inferExprType(doc, d.initializer, locals, ctx.type, ctx.ns);
      if (inferred && inferred !== 'var' && !inferred.startsWith('{')) {
        actions.push({
          title: `Use explicit type '${inferred}'`,
          kind: 'refactor',
          edits: [{ span: localVar.typeSpan, newText: inferred }],
        });
      }
    } else if (localVar.type !== 'var' && !localVar.isConst && d.initializer) {
      const init = d.initializer;
      const varIncompatible = (init.kind === 'Literal' && init.litKind === 'null')
        || (init.kind === 'New' && !init.type)
        || (init.kind === 'Default' && !init.type)
        || init.kind === 'Collection'
        || init.kind === 'Lambda';
      if (!varIncompatible) {
        actions.push({
          title: "Use 'var' instead of explicit type",
          kind: 'refactor',
          edits: [{ span: localVar.typeSpan, newText: 'var' }],
        });
      }
    }
  }

  // 8. Encapsulate field (Visual Studio C# refactoring)
  const fieldNode = [...path].reverse().find((n) => n.kind === 'Field');
  if (fieldNode && fieldNode.kind === 'Field' && !fieldNode.isConst && !fieldNode.modifiers.includes('public')) {
    const clean = fieldNode.name.replace(/^_+/, '');
    if (clean) {
      const propName = clean[0].toUpperCase() + clean.slice(1);
      if (propName !== fieldNode.name) {
        const lineStart = doc.src.lastIndexOf('\n', fieldNode.start) + 1;
        const indent = /^[ \t]*/.exec(doc.src.slice(lineStart, fieldNode.start))?.[0] ?? '    ';
        const isReadonly = fieldNode.modifiers.includes('readonly');
        const safeField = escIdent(fieldNode.name);
        const safeProp = escIdent(propName);
        const accessor = isReadonly ? `=> ${safeField};` : `{ get => ${safeField}; set => ${safeField} = value; }`;
        const propText = `\n${indent}public ${fieldNode.type} ${safeProp} ${accessor}`;
        const semiPos = doc.src.indexOf(';', fieldNode.end - 1);
        const insertAt = semiPos >= 0 && semiPos <= fieldNode.end + 2 ? semiPos + 1 : fieldNode.end;
        actions.push({
          title: `Encapsulate field: '${fieldNode.name}' (and use property '${propName}')`,
          kind: 'refactor',
          edits: [{ span: { start: insertAt, end: insertAt }, newText: propText }],
        });
      }
    }
  }

  // 9. Convert single-return method <-> expression-bodied member
  const methodNode = [...path].reverse().find((n) => n.kind === 'Method');
  if (methodNode && methodNode.kind === 'Method' && methodNode.body && methodNode.body.stmts.length === 1) {
    const only = methodNode.body.stmts[0];
    if (only.kind === 'Return' && only.expr) {
      const exprText = doc.src.slice(only.expr.start, only.expr.end).trim();
      actions.push({
        title: 'Use expression body for method',
        kind: 'refactor',
        edits: [{ span: methodNode.body, newText: `=> ${exprText};` }],
      });
    }
  } else if (methodNode && methodNode.kind === 'Method' && methodNode.exprBody && !methodNode.body) {
    const arrowIdx = doc.src.lastIndexOf('=>', methodNode.exprBody.start);
    if (arrowIdx >= methodNode.start) {
      const lineStart = doc.src.lastIndexOf('\n', methodNode.start) + 1;
      const indent = /^[ \t]*/.exec(doc.src.slice(lineStart, methodNode.start))?.[0] ?? '    ';
      const exprText = doc.src.slice(methodNode.exprBody.start, methodNode.exprBody.end).trim();
      const semiPos = doc.src.indexOf(';', methodNode.exprBody.end);
      const endPos = semiPos >= 0 && semiPos <= methodNode.end ? semiPos + 1 : methodNode.end;
      const bodyStmt = methodNode.returnType === 'void' ? `${exprText};` : `return ${exprText};`;
      actions.push({
        title: 'Use block body for method',
        kind: 'refactor',
        edits: [{ span: { start: arrowIdx, end: endPos }, newText: `\n${indent}{\n${indent}    ${bodyStmt}\n${indent}}` }],
      });
    }
  }

  // 9a. Convert expression-bodied property <-> single-getter block property
  const propNode = [...path].reverse().find((n) => n.kind === 'Property');
  if (propNode && propNode.kind === 'Property' && propNode.exprBody && !propNode.body && !propNode.isIndexer) {
    const arrowIdx = doc.src.lastIndexOf('=>', propNode.exprBody.start);
    if (arrowIdx >= propNode.start) {
      const pIndent = indentOfLine(doc.src, propNode.start);
      const exprText = doc.src.slice(propNode.exprBody.start, propNode.exprBody.end).trim();
      const semiPos = doc.src.indexOf(';', propNode.exprBody.end);
      const endPos = semiPos >= 0 && semiPos <= propNode.end ? semiPos + 1 : propNode.end;
      actions.push({
        title: 'Use block body for property',
        kind: 'refactor',
        edits: [{ span: { start: arrowIdx, end: endPos }, newText: `\n${pIndent}{\n${pIndent}    get\n${pIndent}    {\n${pIndent}        return ${exprText};\n${pIndent}    }\n${pIndent}}` }],
      });
    }
  } else if (propNode && propNode.kind === 'Property' && propNode.body && !propNode.exprBody && !propNode.isIndexer && !propNode.initializer && propNode.body.end - propNode.body.start <= MAX_PROP_EXPR_BODY_SPAN) {
    const bodySrc = doc.src.slice(propNode.body.start, propNode.body.end);
    const singleGet = /^\{\s*get\s*(?:\{\s*return\s+([^;{}]+);\s*\}|=>\s*([^;{}]+);)\s*\}$/.exec(bodySrc);
    const retExpr = (singleGet?.[1] ?? singleGet?.[2])?.trim();
    if (retExpr) {
      actions.push({
        title: 'Use expression body for property',
        kind: 'refactor',
        edits: [{ span: propNode.body, newText: `=> ${retExpr};` }],
      });
    }
  }

  // 9b. Make method `async` when `await` is used in a non-async method, or fix `async void` -> `async Task`
  if (methodNode && methodNode.kind === 'Method' && methodNode.returnTypeSpan && !methodNode.isOperator) {
    const awaitPos = !methodNode.modifiers.includes('async') && (methodNode.body || methodNode.exprBody)
      ? doc.src.indexOf('await', methodNode.start)
      : -1;
    if (awaitPos >= 0 && awaitPos < methodNode.end) {
      let hasDirectAwait = false;
      walk(methodNode.body ?? methodNode.exprBody!, (nd) => {
        if (hasDirectAwait) return false;
        if (nd.kind === 'Lambda' && nd.isAsync) return false;
        if (nd.kind === 'LocalFunc' && nd.modifiers.includes('async')) return false;
        if (nd.kind === 'Await') { hasDirectAwait = true; return false; }
      });
      if (hasDirectAwait) {
        const ret = methodNode.returnType;
        const nextRet = ret === 'void'
          ? 'async Task'
          : (ret.startsWith('Task') || ret.startsWith('ValueTask') || ret.startsWith('System.Threading.Tasks.Task'))
            ? `async ${ret}`
            : `async Task<${ret}>`;
        actions.push({
          title: `Make method '${methodNode.name}' async`,
          kind: 'quickfix',
          isPreferred: diagnosticCodes.includes('compile'),
          edits: [{ span: methodNode.returnTypeSpan, newText: nextRet }],
        });
      }
    } else if (methodNode.modifiers.includes('async') && methodNode.returnType === 'void') {
      actions.push({
        title: "Change return type to 'Task'",
        kind: 'quickfix',
        isPreferred: diagnosticCodes.includes('async-void'),
        edits: [{ span: methodNode.returnTypeSpan, newText: 'Task' }],
      });
    }
  }

  // 9c. Invert `if (...) { A } else { B }` statement (only for block `else`, never `else if` or pattern-var conditions)
  const ifNode = [...path].reverse().find((n) => n.kind === 'If');
  if (ifNode && ifNode.kind === 'If' && ifNode.elseBranch?.kind === 'Block' && ifNode.end - ifNode.start <= MAX_INVERT_IF_SPAN && range.start <= ifNode.cond.end + 4) {
    let declaresPatternVar = false;
    walk(ifNode.cond, (nd) => {
      if (nd.kind === 'Is' && nd.varName) {
        declaresPatternVar = true;
        return false;
      }
    });
    if (!declaresPatternVar) {
      const openParen = doc.src.indexOf('(', ifNode.start);
      const closeParen = doc.src.lastIndexOf(')', ifNode.thenBranch.start);
      const condText = openParen >= 0 && closeParen > openParen
        ? doc.src.slice(openParen + 1, closeParen).trim()
        : doc.src.slice(ifNode.cond.start, ifNode.cond.end);
      const thenText = doc.src.slice(ifNode.thenBranch.start, ifNode.thenBranch.end);
      const elseText = doc.src.slice(ifNode.elseBranch.start, ifNode.elseBranch.end);
      const lineStart = doc.src.lastIndexOf('\n', ifNode.start) + 1;
      const indent = /^[ \t]*/.exec(doc.src.slice(lineStart, ifNode.start))?.[0] ?? '        ';
      const inverted = `if (${negateCondition(condText)})\n${indent}${elseText.trimStart()}\n${indent}else\n${indent}${thenText.trimStart()}`;
      actions.push({
        title: "Invert 'if' statement",
        kind: 'refactor',
        edits: [{ span: ifNode, newText: inverted }],
      });
    }
  }

  // 9d. Remove unreachable statement when cursor is on an `unreachable` diagnostic
  if (diagnosticCodes.includes('unreachable')) {
    const stmtToDel = [...path].reverse().find((n) => STMT_KINDS.has(n.kind));
    if (stmtToDel) {
      actions.push({
        title: 'Remove unreachable code',
        kind: 'quickfix',
        isPreferred: true,
        edits: [{ span: safeLineDeleteSpan(doc.src, stmtToDel), newText: '' }],
      });
    }
  }

  // 10. Extract local variable for non-empty expression selection
  if (range.end > range.start) {
    let selStart = range.start;
    let selEnd = range.end;
    while (selStart < selEnd && /\s/.test(doc.src[selStart])) selStart++;
    while (selEnd > selStart && /\s/.test(doc.src[selEnd - 1])) selEnd--;
    const selected = doc.src.slice(selStart, selEnd);
    const stmtIdx = path.reduce((found, n, i) => (n.kind === 'ExprStmt' || n.kind === 'Return' || n.kind === 'LocalVar' ? i : found), -1);
    const stmtNode = stmtIdx >= 0 ? path[stmtIdx] : undefined;
    const stmtParent = stmtIdx > 0 ? path[stmtIdx - 1] : undefined;
    const inBlockLike = stmtParent !== undefined && (stmtParent.kind === 'Block' || stmtParent.kind === 'SwitchSection' || stmtParent.kind === 'CompilationUnit');
    const exprPath = selStart < selEnd ? pathAt(doc.ast, selStart) : [];
    const exprIdx = exprPath.findIndex((n) => n.start === selStart && n.end === selEnd && EXTRACTABLE.has(n.kind));
    const exprNode = exprIdx >= 0 ? exprPath[exprIdx] : undefined;
    const parentNode = exprIdx > 0 ? exprPath[exprIdx - 1] : undefined;
    const unsafeParent = parentNode !== undefined && (
      (parentNode.kind === 'Assign' && parentNode.left === exprNode)
      || (parentNode.kind === 'Unary' && (parentNode.op === '++' || parentNode.op === '--' || parentNode.op === '&' || parentNode.op === 'ref'))
      || (parentNode.kind === 'Arg' && (parentNode.modifier === 'out' || parentNode.modifier === 'ref'))
      || (parentNode.kind === 'Call' && parentNode.callee === exprNode)
    );
    if (exprNode && !unsafeParent && inBlockLike && selected && !selected.includes('\n') && !selected.includes(';') && stmtNode && selStart > stmtNode.start) {
      const existingLocals = service.localsAt(doc, stmtNode.start);
      let varName = 'value';
      let n = 1;
      while (existingLocals.has(varName)) varName = `value${n++}`;
      const lineStart = doc.src.lastIndexOf('\n', stmtNode.start) + 1;
      const indent = /^[ \t]*/.exec(doc.src.slice(lineStart, stmtNode.start))?.[0] ?? '        ';
      actions.push({
        title: 'Extract local variable',
        kind: 'refactor',
        edits: [
          { span: { start: lineStart, end: lineStart }, newText: `${indent}var ${varName} = ${selected};\n` },
          { span: { start: selStart, end: selEnd }, newText: varName },
        ],
      });
    }
  }

  // 11. Move top-level type to matching file (`Move 'Order' to Order.cs`) or rename type to match file name
  const isTopLevelType = typeNode !== undefined && path.filter((n) => n.kind === 'Type').length === 1;
  if (typeNode && isTopLevelType && range.start >= typeNode.start && range.start <= typeNode.nameSpan.end) {
    let rawStem = doc.uri.split('/').pop()?.replace(/\.cs$/i, '') ?? '';
    try { rawStem = decodeURIComponent(rawStem); } catch { /* keep raw */ }
    const fileStem = rawStem;
    if (fileStem && fileStem.toLowerCase() !== typeNode.name.toLowerCase()) {
      if (typeNode.end - typeNode.start <= MAX_REWRITE_SPAN) {
        const usingsBlock = doc.ast.usings.map((u) => doc.src.slice(u.start, u.end)).join('\n');
        const ns = doc.info.namespaces[0];
        const typeText = doc.src.slice(typeNode.start, typeNode.end);
        const newContent = `${usingsBlock ? `${usingsBlock}\n\n` : ''}${ns ? `namespace ${ns};\n\n` : ''}${typeText}\n`;
        actions.push({
          title: `Move type to ${typeNode.name}.cs`,
          kind: 'refactor',
          edits: [{ span: { start: typeNode.start, end: typeNode.end }, newText: '' }],
          createFile: { fileName: `${typeNode.name}.cs`, content: newContent },
        });
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(fileStem) && !KEYWORDS.has(fileStem)) {
        const renameEdits: TextEdit[] = [{ span: typeNode.nameSpan, newText: fileStem }];
        for (const m of typeNode.members) {
          if (m.kind === 'Constructor' && m.name === typeNode.name) {
            renameEdits.push({ span: m.nameSpan, newText: fileStem });
          }
        }
        actions.push({
          title: `Rename type to '${fileStem}'`,
          kind: 'refactor',
          edits: renameEdits,
        });
      }
    }
  }

  // 12. Add null check (`ArgumentNullException.ThrowIfNull(param);`)
  const paramNode = [...path].reverse().find((n) => n.kind === 'Param');
  const ownerFn = [...path].reverse().find((n) => n.kind === 'Method' || n.kind === 'Constructor');
  if (paramNode && paramNode.kind === 'Param' && ownerFn && (ownerFn.kind === 'Method' || ownerFn.kind === 'Constructor') && ownerFn.body) {
    const pt = (paramNode.type ?? '').replace(/\?$/, '');
    const safeParam = escIdent(paramNode.name);
    const existingCheck = doc.src.indexOf(`ThrowIfNull(${safeParam})`, ownerFn.body.start);
    if (pt && !VALUE_TYPES.has(pt) && (existingCheck < 0 || existingCheck >= ownerFn.body.end)) {
      const insertAt = ownerFn.body.start + 1;
      const fnIndent = indentOfLine(doc.src, ownerFn.start);
      actions.push({
        title: `Add null check for '${paramNode.name}'`,
        kind: 'refactor',
        edits: [{ span: { start: insertAt, end: insertAt }, newText: `\n${fnIndent}    ArgumentNullException.ThrowIfNull(${safeParam});` }],
      });
    }
  }

  // 13. Add missing enum switch cases (`switch` statements and C# 8+ `switch` expressions)
  const swNode = [...path].reverse().find((n) => n.kind === 'Switch');
  if (swNode && swNode.kind === 'Switch') {
    const ctx = service.enclosingContext(doc, swNode.start);
    const locals = service.localsAt(doc, swNode.start);
    const swType = service.inferExprType(doc, swNode.expr, locals, ctx.type, ctx.ns);
    if (swType) {
      const enumSym = service.index.resolveType(baseTypeName(swType), doc.info, ctx.ns);
      if (enumSym && enumSym.kind === 'enum') {
        const covered = new Set<string>();
        for (const sec of swNode.sections) {
          for (const lbl of sec.labels) {
            if (lbl?.kind === 'Member') covered.add(lbl.member);
          }
        }
        const missing = (enumSym.members ?? []).filter((m) => m.kind === 'enumMember' && !covered.has(m.name));
        if (missing.length > 0) {
          const swIndent = indentOfLine(doc.src, swNode.start);
          const caseIndent = `${swIndent}    `;
          const caseBodyIndent = `${caseIndent}    `;
          const insertAt = swNode.end - 1;
          const cases = missing.map((m) => `${caseIndent}case ${enumSym.name}.${escIdent(m.name)}:\n${caseBodyIndent}break;`).join('\n');
          actions.push({
            title: `Add missing enum cases (${missing.length})`,
            kind: 'quickfix',
            edits: [{ span: { start: insertAt, end: insertAt }, newText: `\n${cases}\n${swIndent}` }],
          });
        }
      }
    }
  }

  const swExprNode = [...path].reverse().find((n) => n.kind === 'SwitchExpr');
  if (swExprNode && swExprNode.kind === 'SwitchExpr') {
    const ctx = service.enclosingContext(doc, swExprNode.start);
    const locals = service.localsAt(doc, swExprNode.start);
    const swType = service.inferExprType(doc, swExprNode.expr, locals, ctx.type, ctx.ns);
    if (swType) {
      const enumSym = service.index.resolveType(baseTypeName(swType), doc.info, ctx.ns);
      if (enumSym && enumSym.kind === 'enum') {
        const covered = new Set<string>();
        let hasDiscard = false;
        for (const arm of swExprNode.arms) {
          const arrowPos = doc.src.indexOf('=>', arm.start);
          const rawPat = (arrowPos > arm.start && arrowPos < arm.end ? doc.src.slice(arm.start, arrowPos) : '').trim();
          if (rawPat === '_' || /^_\s+when\b/.test(rawPat)) {
            hasDiscard = true;
            break;
          }
          for (const m of rawPat.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
            if (m[1] === enumSym.name) covered.add(m[2]);
          }
        }
        const missing = hasDiscard ? [] : (enumSym.members ?? []).filter((m) => m.kind === 'enumMember' && !covered.has(m.name));
        if (missing.length > 0) {
          const swIndent = indentOfLine(doc.src, swExprNode.start);
          const armIndent = `${swIndent}    `;
          const insertAt = swExprNode.end - 1;
          const lastArm = swExprNode.arms[swExprNode.arms.length - 1];
          const needsComma = lastArm !== undefined && !doc.src.slice(lastArm.end, insertAt).includes(',');
          const edits: TextEdit[] = [];
          if (needsComma) {
            edits.push({ span: { start: lastArm.end, end: lastArm.end }, newText: ',' });
          }
          const armsText = missing.map((m) => `${armIndent}${enumSym.name}.${escIdent(m.name)} => throw new NotImplementedException(),`).join('\n');
          edits.push({ span: { start: insertAt, end: insertAt }, newText: `\n${armsText}\n${swIndent}` });
          actions.push({
            title: `Add missing enum arms (${missing.length})`,
            kind: 'quickfix',
            edits,
          });
        }
      }
    }
  }

  // 14. Generate Equals and GetHashCode
  if (typeNode && (typeNode.typeKind === 'class' || typeNode.typeKind === 'struct') && typeNode.bodySpan && range.start <= typeNode.nameSpan.end + 40) {
    const hasEquals = typeNode.members.some((m) => m.kind === 'Method' && m.name === 'Equals');
    const props = typeNode.members.filter((m): m is Extract<typeof m, { kind: 'Property' | 'Field' }> =>
      (m.kind === 'Property' || m.kind === 'Field')
      && !m.modifiers.includes('static')
      && !m.modifiers.includes('const')
      && /^[A-Za-z_][A-Za-z0-9_]*$/.test(m.name)
      && !(m.kind === 'Property' && m.isIndexer)
    );
    if (!hasEquals && props.length > 0) {
      const cmp = props.map((p) => `${escIdent(p.name)} == other.${escIdent(p.name)}`).join(' && ');
      // HashCode.Combine accepts at most 8 arguments in .NET; fall back to HashCode struct for 9+
      const hashBody = props.length <= 8
        ? `=> HashCode.Combine(${props.map((p) => escIdent(p.name)).join(', ')});`
        : `\n${memberIndent}{\n${bodyIndent}var hash = new HashCode();\n${props.map((p) => `${bodyIndent}hash.Add(${escIdent(p.name)});`).join('\n')}\n${bodyIndent}return hash.ToHashCode();\n${memberIndent}}`;
      const block = `\n${memberIndent}public override bool Equals(object? obj) => obj is ${typeNode.name} other && ${cmp};\n\n${memberIndent}public override int GetHashCode() ${hashBody}\n${typeIndent}`;
      const insertAt = typeNode.bodySpan.end - 1;
      actions.push({
        title: 'Generate Equals and GetHashCode',
        kind: 'refactor',
        edits: [{ span: { start: insertAt, end: insertAt }, newText: block }],
      });
    }
  }

  // 15. Generate missing method stub on unresolved call inside class (infers arg types, param names, static & async)
  const callNode = [...path].reverse().find((n) => n.kind === 'Call');
  if (callNode && callNode.kind === 'Call' && typeNode && typeNode.bodySpan) {
    const targetName = callNode.callee.kind === 'Ident'
      ? callNode.callee.name
      : (callNode.callee.kind === 'Member' && callNode.callee.object.kind === 'Ident' && callNode.callee.object.name === 'this')
        ? callNode.callee.member
        : undefined;
    const calleeOff = callNode.callee.kind === 'Member' ? callNode.callee.memberSpan.start : callNode.callee.start;
    if (
      targetName &&
      !RESERVED_CALLS.has(targetName) &&
      !typeNode.members.some((m) => m.kind === 'Method' && m.name === targetName) &&
      !service.resolve(doc, calleeOff)
    ) {
      const ctx = service.enclosingContext(doc, callNode.start);
      const locals = service.localsAt(doc, callNode.start);
      const isStaticCall = ctx.method !== undefined && 'modifiers' in ctx.method && ctx.method.modifiers.includes('static');
      const callIdx = path.indexOf(callNode);
      const isAwaited = callIdx > 0 && path[callIdx - 1]?.kind === 'Await';
      const usedArgNames = new Set<string>();
      const argParams = callNode.args.map((a, idx) => {
        const inferred = service.inferExprType(doc, a.expr, locals, ctx.type, ctx.ns);
        const paramType = inferred && !inferred.startsWith('{') ? inferred : 'object';
        const rawBase = a.name
          ?? (a.expr.kind === 'Ident' ? a.expr.name : a.expr.kind === 'Member' ? a.expr.member : undefined);
        const cleaned = rawBase ? rawBase.replace(/^_+/, '') : '';
        const baseName = cleaned && /^[A-Za-z_]/.test(cleaned) ? cleaned[0].toLowerCase() + cleaned.slice(1) : `arg${idx + 1}`;
        let pName = escIdent(baseName);
        let suf = 2;
        while (usedArgNames.has(pName)) pName = `${baseName}${suf++}`;
        usedArgNames.add(pName);
        return `${paramType} ${pName}`;
      }).join(', ');
      const mods = `${isStaticCall ? 'static ' : ''}${isAwaited ? 'async ' : ''}`;
      const retType = isAwaited ? 'Task' : 'void';
      const stub = `\n${memberIndent}private ${mods}${retType} ${escIdent(targetName)}(${argParams})\n${memberIndent}{\n${bodyIndent}throw new NotImplementedException();\n${memberIndent}}\n${typeIndent}`;
      const insertAt = typeNode.bodySpan.end - 1;
      actions.push({
        title: `Generate method '${targetName}'`,
        kind: 'quickfix',
        edits: [{ span: { start: insertAt, end: insertAt }, newText: stub }],
      });
    }
  }

  // 16. Ignore semantic diagnostic on line (do not offer for syntax/compile/lang-version/source actions)
  for (const code of new Set(diagnosticCodes)) {
    if (NON_IGNORABLE.has(code)) continue;
    const lineStart = doc.src.lastIndexOf('\n', range.start) + 1;
    const indent = /^[ \t]*/.exec(doc.src.slice(lineStart, range.start))?.[0] ?? '';
    actions.push({
      title: `Ignore '${code}' on this line`,
      kind: 'quickfix',
      edits: [{ span: { start: lineStart, end: lineStart }, newText: `${indent}// opencsharp-ignore-next-line ${code}\n` }],
    });
  }

  return actions;
}

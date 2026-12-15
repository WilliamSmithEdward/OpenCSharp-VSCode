/**
 * Extracts declarations, namespaces, usings, attributes, and framework keys from a parsed C# file.
 */
import type {
  AttributeNode, CompilationUnit, Decl, ParamNode, Span, TypeDecl, UsingDecl,
} from './ast';
import { walk } from './ast';
import type { Comment } from './lexer';
import { docCommentBefore, type XmlDoc } from './xmldoc';

export type SymKind =
  | 'namespace'
  | 'class'
  | 'struct'
  | 'interface'
  | 'enum'
  | 'record'
  | 'delegate'
  | 'method'
  | 'constructor'
  | 'property'
  | 'field'
  | 'const'
  | 'event'
  | 'enumMember';

export interface ParamSym {
  name: string;
  type?: string;
  hasDefault: boolean;
  modifiers: string[];
}

export interface Sym {
  kind: SymKind;
  name: string;
  fqn: string;
  namespace: string;
  container?: string;
  uri: string;
  span: Span;
  nameSpan: Span;
  modifiers: string[];
  type?: string;
  value?: string;
  typeParams?: string[];
  params?: ParamSym[];
  bases?: string[];
  members?: Sym[];
  doc?: XmlDoc;
  deprecated?: boolean;
  /** Custom diagnostic ID from `[Obsolete(..., DiagnosticId = "...")]` (lowercase). */
  obsoleteId?: string;
  isPartial?: boolean;
  hasBody?: boolean;
  isExtensionMethod?: boolean;
  extensionTarget?: string;
  attributes: string[];
  isTest?: boolean;
  testFramework?: 'xunit' | 'nunit' | 'mstest';
}

export type FrameworkKeyKind = 'route' | 'di' | 'dbset';

export interface FrameworkKeyUse {
  kind: FrameworkKeyKind;
  name: string;
  span: Span;
  declares: boolean;
  target?: string;
}

export interface FileInfo {
  uri: string;
  isStub: boolean;
  namespaces: string[];
  usings: UsingDecl[];
  globalUsings: UsingDecl[];
  symbols: Sym[];
  keys: FrameworkKeyUse[];
}

const PRIMITIVE_TO_CLR = new Map<string, string>([
  ['bool', 'System.Boolean'],
  ['byte', 'System.Byte'],
  ['sbyte', 'System.SByte'],
  ['char', 'System.Char'],
  ['decimal', 'System.Decimal'],
  ['double', 'System.Double'],
  ['float', 'System.Single'],
  ['int', 'System.Int32'],
  ['uint', 'System.UInt32'],
  ['long', 'System.Int64'],
  ['ulong', 'System.UInt64'],
  ['short', 'System.Int16'],
  ['ushort', 'System.UInt16'],
  ['object', 'System.Object'],
  ['string', 'System.String'],
  ['void', 'System.Void'],
]);

export function clrNameOf(typeName: string): string {
  const clean = typeName.trim().replace(/\?$/, '');
  return PRIMITIVE_TO_CLR.get(clean) ?? clean;
}

/**
 * Detaches a V8 SlicedString so `Index` never pins multi-MB source buffers in heap.
 * Strings shorter than V8's SlicedString minimum (13 chars) are returned as-is.
 */
export function detach(s: string): string {
  if (s.length < 13) return s;
  const parts: string[] = [];
  for (let i = 0; i < s.length; i += 12) parts.push(s.slice(i, i + 12));
  return parts.join('');
}

export function detachOpt(s: string | undefined): string | undefined {
  return s !== undefined ? detach(s) : undefined;
}

function spanOf(s: Span): Span {
  return { start: s.start, end: s.end };
}

export function detachDoc(doc: XmlDoc | undefined): XmlDoc | undefined {
  if (!doc) return undefined;
  if (doc.summary) doc.summary = detach(doc.summary);
  if (doc.value) doc.value = detach(doc.value);
  if (doc.remarks) doc.remarks = detach(doc.remarks);
  if (doc.returns) doc.returns = detach(doc.returns);
  if (doc.params.size > 0) {
    const next = new Map<string, string>();
    for (const [k, v] of doc.params) next.set(detach(k), detach(v));
    doc.params = next;
  }
  if (doc.typeParams.size > 0) {
    const next = new Map<string, string>();
    for (const [k, v] of doc.typeParams) next.set(detach(k), detach(v));
    doc.typeParams = next;
  }
  for (const ex of doc.exceptions) {
    ex.type = detach(ex.type);
    ex.desc = detach(ex.desc);
  }
  return doc;
}

const EMPTY_STRS: string[] = [];

function shortAttrName(name: string): string {
  const last = name.split('.').pop() ?? name;
  return detach(last.endsWith('Attribute') ? last.slice(0, -'Attribute'.length) : last);
}

function toParamSyms(params: readonly ParamNode[]): ParamSym[] {
  return params.map((p) => ({
    name: detach(p.name),
    type: detachOpt(p.type),
    hasDefault: p.defaultValue !== undefined,
    modifiers: p.modifiers.length > 0 ? p.modifiers : EMPTY_STRS,
  }));
}

function detachUsing(u: UsingDecl): UsingDecl {
  return {
    kind: 'Using',
    target: detach(u.target),
    targetSpan: spanOf(u.targetSpan),
    alias: detachOpt(u.alias),
    aliasSpan: u.aliasSpan ? spanOf(u.aliasSpan) : undefined,
    isGlobal: u.isGlobal,
    isStatic: u.isStatic,
    start: u.start,
    end: u.end,
  };
}

function isObsolete(attrs: readonly AttributeNode[]): boolean {
  return attrs.some((a) => shortAttrName(a.name) === 'Obsolete');
}

const MAX_OBSOLETE_ATTR_LEN = 4096;
const MAX_FRAMEWORK_KEYS = 512;
const MAX_KEY_NAME_LEN = 256;

function obsoleteIdOf(attrs: readonly AttributeNode[], src: string): string | undefined {
  for (const a of attrs) {
    if (shortAttrName(a.name) !== 'Obsolete') continue;
    if (a.end - a.start > MAX_OBSOLETE_ATTR_LEN) continue;
    const raw = src.slice(a.start, a.end);
    const lit = /\bDiagnosticId\s*=\s*"([^"]+)"/.exec(raw);
    if (lit) return detach(lit[1].toLowerCase());
    const ref = /\bDiagnosticId\s*=\s*([A-Za-z_][A-Za-z0-9_.]*\.[A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
    if (ref) return detach(`ref:${ref[1]}`);
  }
  return undefined;
}

function detectTestAttr(attrs: readonly AttributeNode[]): 'xunit' | 'nunit' | 'mstest' | undefined {
  for (const a of attrs) {
    const n = shortAttrName(a.name);
    if (n === 'Fact' || n === 'Theory') return 'xunit';
    if (n === 'Test' || n === 'TestCase' || n === 'TestCaseSource') return 'nunit';
    if (n === 'TestMethod' || n === 'DataTestMethod') return 'mstest';
  }
  return undefined;
}

function extractRouteAttr(attrs: readonly AttributeNode[], keys: FrameworkKeyUse[]): void {
  if (keys.length >= MAX_FRAMEWORK_KEYS) return;
  for (const a of attrs) {
    if (keys.length >= MAX_FRAMEWORK_KEYS) break;
    const n = shortAttrName(a.name);
    if (n === 'Route' || n === 'HttpGet' || n === 'HttpPost' || n === 'HttpPut' || n === 'HttpDelete' || n === 'HttpPatch') {
      const first = a.args[0];
      if (first && first.kind === 'Literal' && first.litKind === 'string' && first.raw.length <= MAX_KEY_NAME_LEN + 8) {
        const val = detach(first.raw.replace(/^[$@"]+|"$/g, '').slice(0, MAX_KEY_NAME_LEN));
        if (val) {
          keys.push({ kind: 'route', name: val, span: spanOf(first), declares: true });
        }
      }
    }
  }
}

export function extractSymbols(uri: string, src: string, ast: CompilationUnit, comments: readonly Comment[], isStub = false): FileInfo {
  const namespaces: string[] = [];
  const usings: UsingDecl[] = ast.usings.filter((u) => !u.isGlobal).map(detachUsing);
  const globalUsings: UsingDecl[] = ast.usings.filter((u) => u.isGlobal).map(detachUsing);
  const symbols: Sym[] = [];
  const keys: FrameworkKeyUse[] = [];

  function extractType(td: TypeDecl, ns: string, container?: string): Sym {
    const tdName = detach(td.name);
    const prefix = container ?? ns;
    const fqn = detach(prefix ? `${prefix}.${tdName}` : tdName);
    const symKind: SymKind = td.typeKind.startsWith('record') ? 'record' : td.typeKind as SymKind;
    const attrNames = td.attributes.length > 0 ? td.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS;
    extractRouteAttr(td.attributes, keys);

    const members: Sym[] = [];

    // Record primary constructor parameters become public properties + constructor
    if (td.primaryParams && td.primaryParams.length > 0) {
      members.push({
        kind: 'constructor',
        name: tdName,
        fqn: `${fqn}..ctor`,
        namespace: ns,
        container: fqn,
        uri,
        span: spanOf(td.nameSpan),
        nameSpan: spanOf(td.nameSpan),
        modifiers: ['public'],
        params: toParamSyms(td.primaryParams),
        attributes: EMPTY_STRS,
      });
      if (td.typeKind.startsWith('record')) {
        for (const p of td.primaryParams) {
          const pName = detach(p.name);
          members.push({
            kind: 'property',
            name: pName,
            fqn: `${fqn}.${pName}`,
            namespace: ns,
            container: fqn,
            uri,
            span: spanOf(p),
            nameSpan: spanOf(p.nameSpan),
            modifiers: ['public'],
            type: detachOpt(p.type),
            attributes: p.attributes.length > 0 ? p.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
          });
        }
      }
    }

    for (const m of td.members) {
      if (m.kind === 'Type') {
        const nested = extractType(m, ns, fqn);
        members.push(nested);
      } else if (m.kind === 'Method') {
        const mName = detach(m.name);
        const testFw = detectTestAttr(m.attributes);
        extractRouteAttr(m.attributes, keys);
        const isExt = m.modifiers.includes('static') && m.params.length > 0 && m.params[0].modifiers.includes('this');
        members.push({
          kind: 'method',
          name: mName,
          fqn: `${fqn}.${mName}`,
          namespace: ns,
          container: fqn,
          uri,
          span: spanOf(m),
          nameSpan: spanOf(m.nameSpan),
          modifiers: m.modifiers.length > 0 ? m.modifiers : EMPTY_STRS,
          type: detach(m.returnType),
          typeParams: m.typeParams.length > 0 ? m.typeParams.map((tp) => detach(tp.name)) : EMPTY_STRS,
          params: toParamSyms(m.params),
          doc: detachDoc(docCommentBefore(comments, src, m.start)),
          deprecated: isObsolete(m.attributes),
          obsoleteId: obsoleteIdOf(m.attributes, src),
          hasBody: m.body !== undefined || m.exprBody !== undefined,
          isExtensionMethod: isExt,
          extensionTarget: isExt ? detachOpt(m.params[0].type) : undefined,
          attributes: m.attributes.length > 0 ? m.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
          isTest: testFw !== undefined,
          testFramework: testFw,
        });
      } else if (m.kind === 'Constructor') {
        const mName = detach(m.name);
        members.push({
          kind: 'constructor',
          name: mName,
          fqn: `${fqn}..ctor`,
          namespace: ns,
          container: fqn,
          uri,
          span: spanOf(m),
          nameSpan: spanOf(m.nameSpan),
          modifiers: m.modifiers.length > 0 ? m.modifiers : EMPTY_STRS,
          params: toParamSyms(m.params),
          doc: detachDoc(docCommentBefore(comments, src, m.start)),
          deprecated: isObsolete(m.attributes),
          obsoleteId: obsoleteIdOf(m.attributes, src),
          attributes: m.attributes.length > 0 ? m.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
        });
      } else if (m.kind === 'Property') {
        const mName = detach(m.name);
        const mType = detach(m.type);
        // EF Core DbSet<T> detection
        const dbMatch = /^DbSet<([^>]+)>$/.exec(mType);
        if (dbMatch) {
          keys.push({ kind: 'dbset', name: mName, span: spanOf(m.nameSpan), declares: true, target: detach(dbMatch[1]) });
        }
        members.push({
          kind: 'property',
          name: mName,
          fqn: `${fqn}.${mName}`,
          namespace: ns,
          container: fqn,
          uri,
          span: spanOf(m),
          nameSpan: spanOf(m.nameSpan),
          modifiers: m.modifiers.length > 0 ? m.modifiers : EMPTY_STRS,
          type: mType,
          doc: detachDoc(docCommentBefore(comments, src, m.start)),
          deprecated: isObsolete(m.attributes),
          obsoleteId: obsoleteIdOf(m.attributes, src),
          hasBody: m.exprBody !== undefined || (m.body !== undefined && m.body.stmts.length > 0),
          isExtensionMethod: m.extensionTarget !== undefined ? true : undefined,
          extensionTarget: detachOpt(m.extensionTarget),
          attributes: m.attributes.length > 0 ? m.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
        });
      } else if (m.kind === 'Field') {
        const mName = detach(m.name);
        const valText = m.isConst && m.initializer && m.initializer.end - m.initializer.start <= 48
          ? detach(src.slice(m.initializer.start, m.initializer.end).trim())
          : undefined;
        members.push({
          kind: m.isConst ? 'const' : 'field',
          name: mName,
          fqn: `${fqn}.${mName}`,
          namespace: ns,
          container: fqn,
          uri,
          span: spanOf(m),
          nameSpan: spanOf(m.nameSpan),
          modifiers: m.modifiers.length > 0 ? m.modifiers : EMPTY_STRS,
          type: detach(m.type),
          value: valText,
          doc: detachDoc(docCommentBefore(comments, src, m.start)),
          deprecated: isObsolete(m.attributes),
          obsoleteId: obsoleteIdOf(m.attributes, src),
          attributes: m.attributes.length > 0 ? m.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
        });
      } else if (m.kind === 'Event') {
        const mName = detach(m.name);
        members.push({
          kind: 'event',
          name: mName,
          fqn: `${fqn}.${mName}`,
          namespace: ns,
          container: fqn,
          uri,
          span: spanOf(m),
          nameSpan: spanOf(m.nameSpan),
          modifiers: m.modifiers.length > 0 ? m.modifiers : EMPTY_STRS,
          type: detach(m.type),
          doc: detachDoc(docCommentBefore(comments, src, m.start)),
          deprecated: isObsolete(m.attributes),
          obsoleteId: obsoleteIdOf(m.attributes, src),
          attributes: m.attributes.length > 0 ? m.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
        });
      } else if (m.kind === 'EnumMember') {
        const mName = detach(m.name);
        const valText = m.value && m.value.end - m.value.start <= 32
          ? detach(src.slice(m.value.start, m.value.end).trim())
          : undefined;
        members.push({
          kind: 'enumMember',
          name: mName,
          fqn: `${fqn}.${mName}`,
          namespace: ns,
          container: fqn,
          uri,
          span: spanOf(m),
          nameSpan: spanOf(m.nameSpan),
          modifiers: ['public', 'static'],
          type: tdName,
          value: valText,
          doc: detachDoc(docCommentBefore(comments, src, m.start)),
          deprecated: isObsolete(m.attributes),
          obsoleteId: obsoleteIdOf(m.attributes, src),
          attributes: m.attributes.length > 0 ? m.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
        });
      }
    }

    return {
      kind: symKind,
      name: tdName,
      fqn,
      namespace: ns,
      container,
      uri,
      span: spanOf(td),
      nameSpan: spanOf(td.nameSpan),
      modifiers: td.modifiers.length > 0 ? td.modifiers : EMPTY_STRS,
      typeParams: td.typeParams.length > 0 ? td.typeParams.map((tp) => detach(tp.name)) : EMPTY_STRS,
      bases: td.bases.length > 0 ? td.bases.map((b) => detach(b.name)) : EMPTY_STRS,
      members,
      doc: detachDoc(docCommentBefore(comments, src, td.start)),
      deprecated: isObsolete(td.attributes),
      obsoleteId: obsoleteIdOf(td.attributes, src),
      isPartial: td.modifiers.includes('partial'),
      attributes: attrNames,
    };
  }

  function visitDecl(decl: Decl, ns: string): void {
    if (decl.kind === 'Namespace') {
      const fullNs = detach(ns ? `${ns}.${decl.name}` : decl.name);
      namespaces.push(fullNs);
      for (const u of decl.usings) {
        if (u.isGlobal) globalUsings.push(detachUsing(u));
        else usings.push(detachUsing(u));
      }
      for (const m of decl.members) visitDecl(m, fullNs);
    } else if (decl.kind === 'Type') {
      symbols.push(extractType(decl, ns));
    } else if (decl.kind === 'Delegate') {
      const dName = detach(decl.name);
      const fqn = detach(ns ? `${ns}.${dName}` : dName);
      symbols.push({
        kind: 'delegate',
        name: dName,
        fqn,
        namespace: ns,
        uri,
        span: spanOf(decl),
        nameSpan: spanOf(decl.nameSpan),
        modifiers: decl.modifiers.length > 0 ? decl.modifiers : EMPTY_STRS,
        type: detach(decl.returnType),
        typeParams: decl.typeParams.length > 0 ? decl.typeParams.map((tp) => detach(tp.name)) : EMPTY_STRS,
        params: toParamSyms(decl.params),
        doc: detachDoc(docCommentBefore(comments, src, decl.start)),
        deprecated: isObsolete(decl.attributes),
        obsoleteId: obsoleteIdOf(decl.attributes, src),
        attributes: decl.attributes.length > 0 ? decl.attributes.map((a) => shortAttrName(a.name)) : EMPTY_STRS,
      });
    }
  }

  for (const m of ast.members) visitDecl(m, '');

  // Framework call-site keys: ASP.NET Minimal APIs (`MapGet("/path", ...)`), DI (`AddScoped<IFoo, Foo>()`)
  if (keys.length < MAX_FRAMEWORK_KEYS && /(?:Map(?:Get|Post|Put|Delete|Patch)|Add(?:Scoped|Singleton|Transient))\b/.test(src)) {
    walk(ast, (node) => {
      if (keys.length >= MAX_FRAMEWORK_KEYS) return false;
      if (node.kind === 'Call' && node.callee.kind === 'Member') {
        const m = node.callee.member;
        if (m === 'MapGet' || m === 'MapPost' || m === 'MapPut' || m === 'MapDelete' || m === 'MapPatch') {
          const arg0 = node.args[0]?.expr;
          if (arg0 && arg0.kind === 'Literal' && arg0.litKind === 'string' && arg0.raw.length <= MAX_KEY_NAME_LEN + 8) {
            const val = detach(arg0.raw.replace(/^[$@"]+|"$/g, '').slice(0, MAX_KEY_NAME_LEN));
            if (val) keys.push({ kind: 'route', name: val, span: spanOf(arg0), declares: true });
          }
        } else if ((m === 'AddScoped' || m === 'AddSingleton' || m === 'AddTransient') && node.typeArgs && node.typeArgs.length >= 1) {
          keys.push({
            kind: 'di',
            name: detach(node.typeArgs[0].slice(0, MAX_KEY_NAME_LEN)),
            span: spanOf(node.callee.memberSpan),
            declares: true,
            target: detach((node.typeArgs[1] ?? node.typeArgs[0]).slice(0, MAX_KEY_NAME_LEN)),
          });
        }
      }
    });
  }

  return { uri, isStub, namespaces, usings, globalUsings, symbols, keys };
}

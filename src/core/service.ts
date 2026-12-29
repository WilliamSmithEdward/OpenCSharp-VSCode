/**
 * Core C# semantic engine: type inference, resolution, Visual Studio Quick Info hover,
 * completion, signature help, navigation, hierarchies, references, semantic tokens,
 * inlay hints, CodeLens, and cross-file rename. Zero `vscode` imports.
 */
import type {
  CallExpr, CompilationUnit, Decl, Expr, MethodDecl, Node,
  ParamNode, ParseError, Span, Stmt, TypeDecl,
} from './ast';
import { pathAt, walk } from './ast';
import { baseTypeName, Index } from './index';
import { KEYWORDS, PRIMITIVE_TYPES, type Comment, type Token } from './lexer';
import { parse } from './parser';
import { clrNameOf, extractSymbols, type FileInfo, type Sym, type SymKind } from './symbols';
import type { XmlDoc } from './xmldoc';

export interface Doc {
  uri: string;
  src: string;
  ast: CompilationUnit;
  tokens: Token[];
  comments: Comment[];
  errors: ParseError[];
  info: FileInfo;
}

const REAL_DOCUMENT_SCHEMES = new Set(['file', 'untitled', 'vscode-remote']);

/**
 * True for real editable workspace document schemes (`file`, `untitled`, `vscode-remote`,
 * or any active workspace folder scheme). Excludes virtual diff, snapshot, and preview models
 * (such as Copilot Edits `chat-editing-snapshot-text-model:`, `chat-editing-text-model:`,
 * `vscode-chat-code-block:`, `git:`, `gitfs:`, and diff panes) so pre-edit snapshots never
 * pollute the workspace index or emit duplicate/stale diagnostics alongside the working file.
 */
export function isRealDocumentScheme(scheme: string, workspaceSchemes?: Iterable<string>): boolean {
  if (REAL_DOCUMENT_SCHEMES.has(scheme)) return true;
  if (workspaceSchemes) {
    for (const s of workspaceSchemes) {
      if (s === scheme) return true;
    }
  }
  return false;
}

export function openDoc(uri: string, src: string, isStub = false, defines?: ReadonlySet<string>): Doc {
  const { ast, tokens, comments, errors } = parse(src, defines);
  const info = extractSymbols(uri, src, ast, comments, isStub);
  return { uri, src, ast, tokens, comments, errors, info };
}

/** Returns the declaration span of a C# entry point (`static Main` method or first top-level statement), if any. */
export function entryPointSpan(doc: Doc): Span | undefined {
  let mainSpan: Span | undefined;
  const MAIN_RETURNS = new Set(['void', 'int', 'Task', 'Task<int>', 'System.Threading.Tasks.Task', 'System.Threading.Tasks.Task<int>']);
  walk(doc.ast, (node) => {
    if (mainSpan) return false;
    if (
      node.kind === 'Method'
      && node.name === 'Main'
      && node.modifiers.includes('static')
      && node.params.length <= 1
      && MAIN_RETURNS.has(node.returnType.replace(/\s+/g, ''))
    ) {
      mainSpan = node.nameSpan;
      return false;
    }
  });
  if (mainSpan) return mainSpan;
  if (doc.ast.topLevelStmts.length > 0) {
    const first = doc.ast.topLevelStmts[0];
    return { start: first.start, end: first.start };
  }
  return undefined;
}

export interface LocalBinding {
  name: string;
  type?: string;
  span: Span;
  kind: 'local' | 'param' | 'foreach' | 'catch' | 'lambdaParam' | 'pattern' | 'localFunc';
  params?: { name: string; type?: string; hasDefault?: boolean; modifiers?: string[] }[];
}

export type ScopeLocalsCache = Map<Node, Map<string, LocalBinding>>;

export interface HoverInfo {
  markdown: string;
  span: Span;
}

export interface CompletionEntry {
  label: string;
  kind: 'class' | 'struct' | 'interface' | 'enum' | 'method' | 'property' | 'field' | 'const' | 'event' | 'variable' | 'param' | 'keyword' | 'namespace' | 'enumMember' | 'snippet';
  detail?: string;
  doc?: string;
  insertText?: string;
  isSnippet?: boolean;
  autoUsing?: string;
  additionalEdits?: TextEdit[];
  deprecated?: boolean;
  sortText?: string;
}

export interface SignatureEntry {
  label: string;
  doc?: string;
  params: { label: string; doc?: string }[];
  activeParam: number;
}

export interface SignatureHelpResult {
  signatures: SignatureEntry[];
  activeSignature: number;
  activeParam: number;
}

export interface LocationHit {
  uri: string;
  span: Span;
}

export interface HighlightHit {
  span: Span;
  write: boolean;
}

export interface SemanticTokenEntry {
  start: number;
  length: number;
  type: number;
  modifiers: number;
}

export const SEMANTIC_TOKEN_TYPES = [
  'namespace', 'class', 'struct', 'interface', 'enum', 'enumMember',
  'typeParameter', 'method', 'property', 'variable', 'parameter', 'event',
] as const;

export const SEMANTIC_TOKEN_MODIFIERS = [
  'declaration', 'static', 'readonly', 'deprecated', 'abstract', 'defaultLibrary',
] as const;

export interface InlayHintEntry {
  offset: number;
  label: string;
  kind: 'type' | 'parameter';
  insertText?: string;
}

export interface CodeLensEntry {
  span: Span;
  kind: 'references' | 'implementations' | 'override';
  title: string;
  target?: LocationHit;
  locations?: LocationHit[];
}

export interface TextEdit {
  span: Span;
  newText: string;
}

export interface InlayOptions {
  parameterNames: 'none' | 'literals' | 'all';
  varTypes: boolean;
  returnTypes: boolean;
}

export interface CodeLensOptions {
  references: boolean;
  implementations: boolean;
  overrides: boolean;
}

interface PostfixTemplate {
  key: string;
  detail: string;
  build: (escapedExpr: string) => string;
}

const POSTFIX_TEMPLATES: readonly PostfixTemplate[] = [
  { key: 'var', detail: 'var name = expr;', build: (e) => `var \${1:value} = ${e};$0` },
  { key: 'await', detail: 'await expr', build: (e) => `await ${e}$0` },
  { key: 'not', detail: '!expr', build: (e) => `!${e}$0` },
  { key: 'null', detail: 'if (expr is null)', build: (e) => `if (${e} is null)\n{\n    $0\n}` },
  { key: 'notnull', detail: 'if (expr is not null)', build: (e) => `if (${e} is not null)\n{\n    $0\n}` },
  { key: 'foreach', detail: 'foreach (var item in expr)', build: (e) => `foreach (var \${1:item} in ${e})\n{\n    $0\n}` },
  { key: 'return', detail: 'return expr;', build: (e) => `return ${e};$0` },
  { key: 'throw', detail: 'throw expr;', build: (e) => `throw ${e};$0` },
  { key: 'cw', detail: 'Console.WriteLine(expr);', build: (e) => `Console.WriteLine(${e});$0` },
];

function escapeSnippet(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/\}/g, '\\}');
}

/** Extracts inline member name/type pairs from a tuple `(int Id, string Name)` or anonymous type `{ Id: int, Name: string }`. */
function dottedNameOf(expr: Expr): string | undefined {
  if (expr.kind === 'Ident') return expr.name;
  if (expr.kind !== 'Member' || expr.nullConditional) return undefined;
  const parts: string[] = [];
  let cur: Expr = expr;
  while (cur.kind === 'Member' && !cur.nullConditional) {
    parts.push(cur.member);
    cur = cur.object;
  }
  if (cur.kind !== 'Ident') return undefined;
  parts.push(cur.name);
  parts.reverse();
  return parts.join('.');
}

function inlineMembersOf(typeStr: string): { name: string; type: string }[] | undefined {
  const s = typeStr.trim();
  if (s.startsWith('{') && s.endsWith('}')) {
    const out: { name: string; type: string }[] = [];
    for (const part of s.slice(1, -1).split(',')) {
      const idx = part.indexOf(':');
      if (idx > 0) {
        out.push({ name: part.slice(0, idx).trim(), type: part.slice(idx + 1).trim() });
      }
    }
    return out.length ? out : undefined;
  }
  if (s.startsWith('(') && s.endsWith(')')) {
    const out: { name: string; type: string }[] = [];
    const parts = s.slice(1, -1).split(',');
    for (let i = 0; i < parts.length; i++) {
      const tokens = parts[i].trim().split(/\s+/);
      if (tokens.length >= 2) {
        out.push({ type: tokens.slice(0, -1).join(' '), name: tokens[tokens.length - 1] });
      } else if (tokens[0]) {
        out.push({ type: tokens[0], name: `Item${i + 1}` });
      }
    }
    return out.length ? out : undefined;
  }
  return undefined;
}

function splitGenericArgs(typeStr: string): { base: string; args: string[] } {
  const clean = typeStr.trim().replace(/\?$/, '');
  const lt = clean.indexOf('<');
  if (lt < 0 || !clean.endsWith('>')) return { base: clean, args: [] };
  const base = clean.slice(0, lt);
  const inner = clean.slice(lt + 1, -1);
  const args: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '<' || ch === '(' || ch === '{') depth++;
    else if (ch === '>' || ch === ')' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      args.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) args.push(cur.trim());
  return { base, args };
}

const MAX_TYPE_LEN = 512;

function substituteType(typeStr: string | undefined, typeParams: readonly string[] | undefined, typeArgs: readonly string[]): string | undefined {
  if (!typeStr || !typeParams || typeParams.length === 0 || typeArgs.length === 0) return typeStr;
  if (typeStr.length > MAX_TYPE_LEN) return typeStr;
  const map = new Map<string, string>();
  const n = Math.min(typeParams.length, typeArgs.length);
  for (let i = 0; i < n; i++) {
    if (typeArgs[i].length <= MAX_TYPE_LEN) map.set(typeParams[i], typeArgs[i]);
  }
  const out = typeStr.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (id) => map.get(id) ?? id);
  return out.length <= MAX_TYPE_LEN ? out : typeStr;
}

function unwrapTaskType(typeStr: string | undefined): string | undefined {
  if (!typeStr) return undefined;
  const { base, args } = splitGenericArgs(typeStr);
  const short = base.split('.').pop();
  if ((short === 'Task' || short === 'ValueTask') && args.length === 1) return args[0];
  if (short === 'Task' || short === 'ValueTask') return 'void';
  return typeStr;
}

function elementTypeOf(typeStr: string | undefined): string | undefined {
  if (!typeStr) return undefined;
  const clean = typeStr.trim().replace(/\?$/, '');
  if (clean.endsWith('[]')) return clean.slice(0, -2);
  if (clean === 'string' || clean === 'System.String') return 'char';
  const { base, args } = splitGenericArgs(clean);
  const short = base.split('.').pop();
  if (args.length === 1 && (
    short === 'List' || short === 'IList' || short === 'IEnumerable' || short === 'IOrderedEnumerable' || short === 'ICollection'
    || short === 'IReadOnlyList' || short === 'IReadOnlyCollection' || short === 'HashSet' || short === 'DbSet'
    || short === 'Span' || short === 'ReadOnlySpan' || short === 'Memory' || short === 'ReadOnlyMemory'
    || short === 'IAsyncEnumerable' || short === 'Queue' || short === 'Stack' || short === 'LinkedList'
    || short === 'SortedSet' || short === 'ImmutableArray' || short === 'ImmutableList'
    || short === 'ConcurrentQueue' || short === 'ConcurrentBag' || short === 'Collection'
    || short === 'ObservableCollection' || short === 'ArraySegment'
  )) {
    return args[0];
  }
  if (args.length === 2 && short === 'IGrouping') {
    return args[1];
  }
  if (args.length === 2 && (
    short === 'Dictionary' || short === 'IDictionary' || short === 'IReadOnlyDictionary'
    || short === 'ConcurrentDictionary' || short === 'FrozenDictionary' || short === 'SortedDictionary'
  )) {
    const kvp = `KeyValuePair<${args[0]}, ${args[1]}>`;
    return kvp.length <= MAX_TYPE_LEN ? kvp : undefined;
  }
  return undefined;
}

function effectiveParams(sym: Sym): readonly { name: string; type?: string; hasDefault: boolean; modifiers: string[] }[] {
  if (!sym.params) return [];
  return sym.isExtensionMethod ? sym.params.slice(1) : sym.params;
}

function selectOverload(methods: readonly Sym[], argCount: number, typeArgs?: readonly string[]): Sym | undefined {
  if (methods.length <= 1) return methods[0];
  const typeArgCount = typeArgs?.length ?? 0;
  const prefersGenericFit = (m: Sym): boolean =>
    typeArgCount > 0
      ? (m.typeParams?.length ?? 0) === typeArgCount
      : (Boolean(m.isExtensionMethod) || !(m.typeParams?.length));
  const matchesExactCount = (m: Sym): boolean => effectiveParams(m).length === argCount;
  const matchesRange = (m: Sym): boolean => {
    const ps = effectiveParams(m);
    let required = 0;
    for (const p of ps) {
      if (!p.hasDefault && !p.modifiers.includes('params')) required++;
    }
    const max = ps.some((p) => p.modifiers.includes('params')) ? Number.POSITIVE_INFINITY : ps.length;
    return argCount >= required && argCount <= max;
  };
  return methods.find((m) => prefersGenericFit(m) && matchesExactCount(m))
    ?? methods.find((m) => prefersGenericFit(m) && matchesRange(m))
    ?? methods.find(matchesExactCount)
    ?? methods.find(matchesRange)
    ?? methods.find((m) => effectiveParams(m).length >= argCount)
    ?? methods[0];
}

function indexedValueTypeOf(typeStr: string | undefined): string | undefined {
  if (!typeStr) return undefined;
  const clean = typeStr.trim().replace(/\?$/, '');
  if (clean.endsWith('[]')) return clean.slice(0, -2);
  if (clean === 'string' || clean === 'System.String') return 'char';
  const { base, args } = splitGenericArgs(clean);
  const short = base.split('.').pop();
  if (args.length === 2 && (
    short === 'Dictionary' || short === 'IDictionary' || short === 'IReadOnlyDictionary'
    || short === 'ConcurrentDictionary' || short === 'FrozenDictionary' || short === 'SortedDictionary'
  )) {
    return args[1];
  }
  if (args.length === 1 && (
    short === 'List' || short === 'IList' || short === 'IReadOnlyList'
    || short === 'Span' || short === 'ReadOnlySpan' || short === 'ImmutableArray'
    || short === 'ImmutableList' || short === 'Collection' || short === 'ObservableCollection'
    || short === 'ArraySegment'
  )) {
    return args[0];
  }
  return undefined;
}

function formatParam(p: { name: string; type?: string; hasDefault?: boolean; modifiers?: string[] }): string {
  const mods = p.modifiers?.length ? `${p.modifiers.join(' ')} ` : '';
  const ty = p.type ? `${p.type} ` : '';
  const def = p.hasDefault ? ' = ...' : '';
  return `${mods}${ty}${p.name}${def}`;
}

function formatSignature(sym: Sym): string {
  const mods = sym.modifiers.length ? `${sym.modifiers.join(' ')} ` : '';
  const tps = sym.typeParams?.length ? `<${sym.typeParams.join(', ')}>` : '';
  if (sym.kind === 'method') {
    const ps = (sym.params ?? []).map(formatParam).join(', ');
    const owner = sym.container ? `${sym.container.split('.').pop()}.` : '';
    return `(method) ${sym.type ?? 'void'} ${owner}${sym.name}${tps}(${ps})`;
  }
  if (sym.kind === 'constructor') {
    const ps = (sym.params ?? []).map(formatParam).join(', ');
    return `(constructor) ${sym.name}(${ps})`;
  }
  if (sym.kind === 'property') {
    const owner = sym.container ? `${sym.container.split('.').pop()}.` : '';
    return `(property) ${sym.type ?? 'object'} ${owner}${sym.name}`;
  }
  if (sym.kind === 'field' || sym.kind === 'const') {
    const owner = sym.container ? `${sym.container.split('.').pop()}.` : '';
    const eq = sym.value ? ` = ${sym.value}` : '';
    return `(${sym.kind}) ${sym.type ?? 'object'} ${owner}${sym.name}${eq}`;
  }
  if (sym.kind === 'event') {
    const owner = sym.container ? `${sym.container.split('.').pop()}.` : '';
    return `(event) ${sym.type ?? 'EventHandler'} ${owner}${sym.name}`;
  }
  if (sym.kind === 'enumMember') {
    const owner = sym.container ? `${sym.container.split('.').pop()}.` : '';
    const eq = sym.value ? ` = ${sym.value}` : '';
    return `(enum member) ${owner}${sym.name}${eq}`;
  }
  if (sym.kind === 'delegate') {
    const ps = (sym.params ?? []).map(formatParam).join(', ');
    return `delegate ${sym.type ?? 'void'} ${sym.fqn}${tps}(${ps})`;
  }
  const bases = sym.bases?.length ? ` : ${sym.bases.join(', ')}` : '';
  return `${mods}${sym.kind} ${sym.fqn}${tps}${bases}`;
}

function msLearnLink(sym: Sym): string | undefined {
  if (!sym.fqn.startsWith('System.')) return undefined;
  const slug = sym.fqn.replace(/\.\.ctor$/, '').toLowerCase();
  return `[Microsoft Learn](https://learn.microsoft.com/dotnet/api/${slug})`;
}

function formatHoverMarkdown(sig: string, doc?: XmlDoc, learnUrl?: string, deprecated?: boolean): string {
  const parts: string[] = [`\`\`\`csharp\n${sig}\n\`\`\``];
  if (deprecated) parts.push('*Obsolete*');
  if (doc?.summary) parts.push(doc.summary);
  if (doc?.value) parts.push(`**Value:** ${doc.value}`);
  if (doc && doc.typeParams.size > 0) {
    const lines = [...doc.typeParams.entries()].map(([k, v]) => `- \`${k}\`: ${v}`);
    parts.push(`**Type Parameters:**\n${lines.join('\n')}`);
  }
  if (doc && doc.params.size > 0) {
    const lines = [...doc.params.entries()].map(([k, v]) => `- \`${k}\`: ${v}`);
    parts.push(`**Parameters:**\n${lines.join('\n')}`);
  }
  if (doc?.returns) parts.push(`**Returns:** ${doc.returns}`);
  if (doc && doc.exceptions.length > 0) {
    const lines = doc.exceptions.map((e) => `- \`${e.type}\`: ${e.desc}`);
    parts.push(`**Exceptions:**\n${lines.join('\n')}`);
  }
  if (doc?.remarks) parts.push(doc.remarks);
  if (learnUrl) parts.push(learnUrl);
  return parts.join('\n\n');
}

function fuzzyMatch(query: string, target: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (t.includes(q)) return true;
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++;
  }
  return qi === q.length;
}

function clampOffset(src: string, offset: number): number {
  return offset <= 0 ? 0 : offset >= src.length ? src.length : offset;
}

const MAX_COMPLETIONS = 500;
const MAX_INLAY_HINTS = 500;
const MAX_INFER_STEPS = 256;
const MAX_INLINE_MEMBERS = 32;
const BOOL_OPS = new Set(['==', '!=', '<', '>', '<=', '>=', '&&', '||']);

function isCacheableScope(n: Node, hasTopLevel: boolean): boolean {
  switch (n.kind) {
    case 'Block':
    case 'SwitchSection':
    case 'Lambda':
    case 'LocalFunc':
    case 'ForEach':
    case 'For':
    case 'UsingStmt':
    case 'Catch':
    case 'Query':
    case 'SwitchArm':
    case 'Method':
    case 'Constructor':
      return true;
    case 'CompilationUnit':
      return hasTopLevel;
    default:
      return false;
  }
}

export class Service {
  constructor(readonly index: Index) {}

  enclosingContext(doc: Doc, offset: number): { ns?: string; type?: TypeDecl; method?: MethodDecl | Decl; path: Node[] } {
    offset = clampOffset(doc.src, offset);
    const path = pathAt(doc.ast, offset);
    let ns: string | undefined;
    let type: TypeDecl | undefined;
    let method: MethodDecl | Decl | undefined;
    for (const n of path) {
      if (n.kind === 'Namespace') ns = ns ? `${ns}.${n.name}` : n.name;
      else if (n.kind === 'Type') type = n;
      else if (n.kind === 'Method' || n.kind === 'Constructor' || n.kind === 'Property') method = n;
    }
    if (!ns && doc.info.namespaces.length === 1) ns = doc.info.namespaces[0];
    return { ns, type, method, path };
  }

  /** Collects all local variables, parameters, foreach/catch/pattern variables in scope at `offset`. */
  localsAt(
    doc: Doc,
    offset: number,
    scopeLocalsCache?: ScopeLocalsCache,
    existingCtx?: ReturnType<Service['enclosingContext']>,
  ): Map<string, LocalBinding> {
    offset = clampOffset(doc.src, offset);
    const ctx = existingCtx ?? this.enclosingContext(doc, offset);
    const hasTopLevel = !ctx.type && doc.ast.topLevelStmts.length > 0;

    let cachedIdx = -1;
    if (scopeLocalsCache) {
      let hasPostWork = false;
      for (let pi = ctx.path.length - 1; pi >= 0; pi--) {
        const nd = ctx.path[pi];
        if (scopeLocalsCache.has(nd)) {
          cachedIdx = pi;
          break;
        }
        if (nd.kind === 'If' || nd.kind === 'While' || isCacheableScope(nd, hasTopLevel)) {
          hasPostWork = true;
        }
      }
      if (cachedIdx >= 0 && !hasPostWork) {
        return scopeLocalsCache.get(ctx.path[cachedIdx])!;
      }
    }

    const locals = cachedIdx >= 0
      ? new Map(scopeLocalsCache!.get(ctx.path[cachedIdx])!)
      : new Map<string, LocalBinding>();

    if (cachedIdx < 0 && ctx.type?.primaryParams) {
      for (const p of ctx.type.primaryParams) {
        locals.set(p.name, { name: p.name, type: p.type, span: p.nameSpan, kind: 'param' });
      }
    }

    const addParams = (params: readonly ParamNode[], kind: 'param' | 'lambdaParam') => {
      for (const p of params) {
        locals.set(p.name, { name: p.name, type: p.type, span: p.nameSpan, kind });
      }
    };

    const collectOutVars = (root: Node, limitOffset: number): void => {
      walk(root, (nd) => {
        if (nd !== root && (nd.kind === 'Lambda' || nd.kind === 'LocalFunc' || nd.kind === 'Block')) return false;
        if (nd.kind === 'Call') {
          let calleeSym: Sym | undefined;
          let recvTypeSym: Sym | undefined;
          let recvTypeArgs: string[] = [];
          for (let i = 0; i < nd.args.length; i++) {
            const arg = nd.args[i];
            if (arg.modifier === 'out' && arg.declType && arg.expr.kind === 'Ident' && arg.expr.name !== '_' && arg.expr.start <= limitOffset) {
              let outTy: string | undefined = arg.declType === 'var' ? undefined : arg.declType;
              if (!outTy) {
                if (!calleeSym) {
                  calleeSym = this.resolveCallee(doc, nd, locals, ctx.type, ctx.ns);
                  if (nd.callee.kind === 'Member') {
                    const rt = this.inferExprType(doc, nd.callee.object, locals, ctx.type, ctx.ns);
                    if (rt) {
                      const r = this.resolveReceiverType(rt, doc.info, ctx.ns);
                      recvTypeSym = r.typeSym;
                      recvTypeArgs = r.args;
                    }
                  }
                }
                const ps = calleeSym?.params ? (calleeSym.isExtensionMethod ? calleeSym.params.slice(1) : calleeSym.params) : undefined;
                const paramType = ps?.[i]?.type;
                if (paramType) {
                  let resolved = calleeSym
                    ? this.substituteMemberType(paramType, calleeSym, recvTypeSym, recvTypeArgs)
                    : substituteType(paramType, recvTypeSym?.typeParams, recvTypeArgs);
                  if (nd.typeArgs?.length && calleeSym?.typeParams?.length) {
                    resolved = substituteType(resolved, calleeSym.typeParams, nd.typeArgs);
                  }
                  outTy = resolved;
                }
              }
              locals.set(arg.expr.name, { name: arg.expr.name, type: outTy, span: arg.expr, kind: 'local' });
            }
          }
        }
      });
    };

    const collectPatternVars = (cond: Node, limitOffset: number): void => {
      walk(cond, (cn) => {
        if (cn.kind === 'Is' && cn.varName && cn.varSpan && cn.patternType && cn.varSpan.start <= limitOffset) {
          locals.set(cn.varName, { name: cn.varName, type: cn.patternType, span: cn.varSpan, kind: 'pattern' });
        }
      });
    };

    const isTerminating = (stmt: Stmt): boolean => {
      if (stmt.kind === 'Return' || stmt.kind === 'Throw' || stmt.kind === 'Break' || stmt.kind === 'Continue') return true;
      if (stmt.kind === 'Block' && stmt.stmts.length > 0) {
        const last = stmt.stmts[stmt.stmts.length - 1];
        return last.kind === 'Return' || last.kind === 'Throw' || last.kind === 'Break' || last.kind === 'Continue';
      }
      return false;
    };

    const collectStmts = (stmts: readonly Stmt[], enclosingType: TypeDecl | undefined, limitOffset: number): void => {
      // C# local functions are in scope throughout their enclosing block (including before their declaration)
      for (const s of stmts) {
        if (s.kind === 'LocalFunc') {
          locals.set(s.name, {
            name: s.name,
            type: s.returnType,
            span: s.nameSpan,
            kind: 'localFunc',
            params: s.params.map((p) => ({
              name: p.name,
              type: p.type,
              hasDefault: p.defaultValue !== undefined,
              modifiers: p.modifiers,
            })),
          });
        }
      }
      for (const s of stmts) {
        if (s.start > limitOffset) break;
        if (s.kind === 'LocalVar') {
          for (const d of s.decls) {
            if (d.start > limitOffset) break;
            if (d.initializer) collectOutVars(d.initializer, limitOffset);
            let ty: string | undefined = s.type === 'var' ? undefined : s.type;
            if (!ty && d.initializer) {
              ty = this.inferExprType(doc, d.initializer, locals, enclosingType, ctx.ns);
            }
            locals.set(d.name, { name: d.name, type: ty, span: d.nameSpan, kind: 'local' });
          }
        } else if (s.kind === 'ExprStmt') {
          collectOutVars(s.expr, limitOffset);
        } else if (s.kind === 'If') {
          collectOutVars(s.cond, limitOffset);
          const negatedGuardAfter = limitOffset > s.end
            && isTerminating(s.thenBranch)
            && /\bis\s+not\b/.test(doc.src.slice(s.cond.start, s.cond.end));
          if (negatedGuardAfter) {
            // Early-return pattern narrowing: `if (x is not User u) return; u.Name;`
            collectPatternVars(s.cond, limitOffset);
          }
        }
      }
    };

    for (let pi = cachedIdx + 1; pi < ctx.path.length; pi++) {
      const n = ctx.path[pi];
      if (n.kind === 'CompilationUnit') {
        if (hasTopLevel) {
          collectStmts(doc.ast.topLevelStmts, undefined, scopeLocalsCache ? doc.src.length : offset);
          scopeLocalsCache?.set(n, new Map(locals));
        }
      } else if (n.kind === 'Method' || n.kind === 'Constructor' || n.kind === 'LocalFunc') {
        addParams(n.params, 'param');
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'Lambda') {
        const inferred = n.params.some((p) => !p.type) ? this.inferLambdaParamTypes(doc, ctx, pi, locals) : undefined;
        for (let k = 0; k < n.params.length; k++) {
          const p = n.params[k];
          locals.set(p.name, { name: p.name, type: p.type ?? inferred?.[k], span: p.nameSpan, kind: 'lambdaParam' });
        }
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'Catch') {
        if (n.name && n.nameSpan) {
          locals.set(n.name, { name: n.name, type: n.type ?? 'System.Exception', span: n.nameSpan, kind: 'catch' });
        }
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'ForEach') {
        let ty: string | undefined = n.type === 'var' ? undefined : n.type;
        if (!ty) ty = elementTypeOf(this.inferExprType(doc, n.iterable, locals, ctx.type, ctx.ns));
        locals.set(n.varName, { name: n.varName, type: ty, span: n.varSpan, kind: 'foreach' });
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'For') {
        if (n.init?.kind === 'LocalVar') {
          for (const d of n.init.decls) {
            const ty = n.init.type === 'var' && d.initializer
              ? this.inferExprType(doc, d.initializer, locals, ctx.type, ctx.ns)
              : n.init.type;
            locals.set(d.name, { name: d.name, type: ty, span: d.nameSpan, kind: 'local' });
          }
        }
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'UsingStmt') {
        if (n.resource?.kind === 'LocalVar') {
          for (const d of n.resource.decls) {
            const ty = n.resource.type === 'var' && d.initializer
              ? this.inferExprType(doc, d.initializer, locals, ctx.type, ctx.ns)
              : n.resource.type;
            locals.set(d.name, { name: d.name, type: ty, span: d.nameSpan, kind: 'local' });
          }
        }
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'Query') {
        const srcTy = this.inferExprType(doc, n.source, locals, ctx.type, ctx.ns);
        locals.set(n.rangeVar, { name: n.rangeVar, type: elementTypeOf(srcTy), span: n.rangeVarSpan, kind: 'foreach' });
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'SwitchArm') {
        if (n.varName && n.varSpan) {
          let armTy = n.patternType;
          if (!armTy || armTy === 'var') {
            const sw = pi > 0 ? ctx.path[pi - 1] : undefined;
            if (sw?.kind === 'SwitchExpr') {
              armTy = this.inferExprType(doc, sw.expr, locals, ctx.type, ctx.ns);
            }
          }
          locals.set(n.varName, { name: n.varName, type: armTy, span: n.varSpan, kind: 'pattern' });
        }
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'Block' || n.kind === 'SwitchSection') {
        collectStmts(n.stmts, ctx.type, scopeLocalsCache ? n.end : offset);
        scopeLocalsCache?.set(n, new Map(locals));
      } else if (n.kind === 'If' && offset >= n.cond.start && offset <= n.thenBranch.end) {
        const condLimit = offset <= n.cond.end ? offset : n.cond.end;
        collectOutVars(n.cond, condLimit);
        collectPatternVars(n.cond, condLimit);
      } else if (n.kind === 'While' && offset >= n.cond.start && offset <= n.body.end) {
        const condLimit = offset <= n.cond.end ? offset : n.cond.end;
        collectOutVars(n.cond, condLimit);
        collectPatternVars(n.cond, condLimit);
      }
    }

    return locals;
  }

  private delegateParamTypes(typeStr: string | undefined, doc: Doc, ns?: string): string[] | undefined {
    if (!typeStr) return undefined;
    const clean = typeStr.trim().replace(/\?$/, '');
    const { base, args } = splitGenericArgs(clean);
    const short = base.split('.').pop();
    if (short === 'Func' && args.length >= 2) return args.slice(0, -1);
    if (short === 'Action' && args.length >= 1) return args;
    if (short === 'Predicate' && args.length === 1) return [args[0]];
    if (short === 'Comparison' && args.length === 1) return [args[0], args[0]];
    if (short === 'Converter' && args.length === 2) return [args[0]];
    if (short === 'EventHandler') {
      return args.length === 1 ? ['object?', args[0]] : ['object?', 'System.EventArgs'];
    }
    const sym = this.index.resolveType(clrNameOf(base), doc.info, ns);
    if (sym?.kind === 'delegate' && sym.params && sym.params.length > 0) {
      return sym.params.map((p) => substituteType(p.type, sym.typeParams, args) ?? p.type ?? 'object');
    }
    return undefined;
  }

  private inferLambdaParamTypes(
    doc: Doc,
    ctx: ReturnType<Service['enclosingContext']>,
    pi: number,
    locals: Map<string, LocalBinding>,
  ): string[] | undefined {
    const lam = ctx.path[pi];
    const parent = pi > 0 ? ctx.path[pi - 1] : undefined;
    const grand = pi > 1 ? ctx.path[pi - 2] : undefined;
    if (parent?.kind === 'Arg' && grand?.kind === 'Call') {
      const argIdx = grand.args.indexOf(parent);
      if (argIdx < 0) return undefined;
      const callees = this.resolveCallees(doc, grand, locals, ctx.type, ctx.ns);
      const callee = selectOverload(callees, grand.args.length, grand.typeArgs);
      if (!callee) return undefined;
      const eff = effectiveParams(callee);
      const paramSym = parent.name ? eff.find((p) => p.name === parent.name) : eff[argIdx];
      if (!paramSym?.type) return undefined;
      let paramType: string | undefined = paramSym.type;
      if (grand.callee.kind === 'Member') {
        const recvType = this.inferExprType(doc, grand.callee.object, locals, ctx.type, ctx.ns);
        if (recvType) {
          if (callee.isExtensionMethod && callee.typeParams?.length) {
            const firstExtParam = callee.params?.[0]?.type?.trim().replace(/\?$/, '');
            const elem = firstExtParam === callee.typeParams[0]
              ? recvType
              : (elementTypeOf(recvType) ?? splitGenericArgs(recvType).args[0]);
            const subArgs = grand.typeArgs?.length ? grand.typeArgs : (elem ? [elem] : []);
            if (subArgs.length > 0) paramType = substituteType(paramType, callee.typeParams, subArgs);
          } else {
            const { typeSym, args: recvArgs } = this.resolveReceiverType(recvType, doc.info, ctx.ns);
            paramType = this.substituteMemberType(paramType, callee, typeSym, recvArgs);
            if (grand.typeArgs?.length && callee.typeParams?.length) {
              paramType = substituteType(paramType, callee.typeParams, grand.typeArgs);
            }
          }
        }
      } else if (grand.typeArgs?.length && callee.typeParams?.length) {
        paramType = substituteType(paramType, callee.typeParams, grand.typeArgs);
      }
      return this.delegateParamTypes(paramType, doc, ctx.ns);
    }
    if (parent?.kind === 'LocalVarDecl' && grand?.kind === 'LocalVar' && grand.type !== 'var') {
      return this.delegateParamTypes(grand.type, doc, ctx.ns);
    }
    if (parent?.kind === 'Field' || parent?.kind === 'Property') {
      return this.delegateParamTypes(parent.type, doc, ctx.ns);
    }
    if (parent?.kind === 'Method' || parent?.kind === 'LocalFunc') {
      return this.delegateParamTypes(parent.returnType, doc, ctx.ns);
    }
    if (parent?.kind === 'Return') {
      const fn = [...ctx.path.slice(0, pi)].reverse().find((x) => x.kind === 'Method' || x.kind === 'LocalFunc');
      if (fn && (fn.kind === 'Method' || fn.kind === 'LocalFunc')) {
        return this.delegateParamTypes(fn.returnType, doc, ctx.ns);
      }
    }
    if (parent?.kind === 'Assign' && parent.right === lam) {
      if (grand?.kind === 'New' && parent.left.kind === 'Ident') {
        const targetTypeName = this.targetTypeForNew(doc, ctx.path, pi - 2, locals, ctx.type, ctx.ns);
        if (targetTypeName) {
          const { typeSym, args } = this.resolveReceiverType(targetTypeName, doc.info, ctx.ns);
          const mem = typeSym ? this.index.membersNamed(typeSym, parent.left.name)[0] : undefined;
          if (mem?.type) {
            return this.delegateParamTypes(this.substituteMemberType(mem.type, mem, typeSym, args), doc, ctx.ns);
          }
        }
      }
      const lhsType = this.inferExprType(doc, parent.left, locals, ctx.type, ctx.ns);
      return this.delegateParamTypes(lhsType, doc, ctx.ns);
    }
    return undefined;
  }

  private targetTypeForNew(
    doc: Doc,
    path: readonly Node[],
    newIdx: number,
    locals: Map<string, LocalBinding>,
    enclosingType?: TypeDecl,
    ns?: string,
  ): string | undefined {
    const newNode = path[newIdx];
    if (!newNode || newNode.kind !== 'New' || newNode.isAnonymous) return undefined;
    if (newNode.type) return newNode.type;
    const parent = newIdx > 0 ? path[newIdx - 1] : undefined;
    const grand = newIdx > 1 ? path[newIdx - 2] : undefined;
    if (parent?.kind === 'LocalVarDecl' && grand?.kind === 'LocalVar' && grand.type !== 'var') {
      return grand.type;
    }
    if (parent?.kind === 'Field' || parent?.kind === 'Property') return parent.type;
    if (parent?.kind === 'Assign' && parent.right === newNode) {
      return this.inferExprType(doc, parent.left, locals, enclosingType, ns);
    }
    if (parent?.kind === 'Return') {
      const fn = [...path.slice(0, newIdx)].reverse().find((x) => x.kind === 'Method' || x.kind === 'LocalFunc');
      if (fn && (fn.kind === 'Method' || fn.kind === 'LocalFunc')) return fn.returnType;
    }
    return undefined;
  }

  private resolveReceiverType(recvType: string, file: FileInfo, ns?: string): { typeSym?: Sym; args: string[] } {
    const clean = recvType.trim().replace(/\?$/, '');
    if (clean.endsWith('[]')) {
      const elem = clean.slice(0, -2);
      const arrSym = this.index.resolveType('System.Array', file, ns);
      return { typeSym: arrSym, args: elem ? [elem] : [] };
    }
    const { base, args } = splitGenericArgs(clean);
    return { typeSym: this.index.resolveType(clrNameOf(base), file, ns), args };
  }

  private ownerFqnFromPath(path: readonly Node[], ns?: string): string | undefined {
    const types: string[] = [];
    for (const p of path) {
      if (p.kind === 'Type') types.push(p.name);
    }
    if (types.length === 0) return undefined;
    return ns ? `${ns}.${types.join('.')}` : types.join('.');
  }

  private resolveEnclosingType(doc: Doc, enclosingType: TypeDecl, ns?: string): Sym | undefined {
    const targetStart = enclosingType.nameSpan.start;
    const findIn = (list: readonly Sym[]): Sym | undefined => {
      for (const s of list) {
        if (s.kind !== 'class' && s.kind !== 'struct' && s.kind !== 'interface' && s.kind !== 'record' && s.kind !== 'enum') continue;
        if (s.nameSpan.start === targetStart && s.name === enclosingType.name) return s;
        if (s.members && targetStart >= s.span.start && targetStart <= s.span.end) {
          const nested = findIn(s.members);
          if (nested) return nested;
        }
      }
      return undefined;
    };
    return findIn(doc.info.symbols) ?? this.index.resolveType(enclosingType.name, doc.info, ns);
  }

  /** Maps type arguments from `startSym<startArgs>` along its base-type chain to `targetFqn`. */
  private typeArgsForAncestor(
    startSym: Sym,
    startArgs: readonly string[],
    targetFqn: string,
  ): { typeParams?: readonly string[]; args: string[] } | undefined {
    if (startSym.fqn === targetFqn) return { typeParams: startSym.typeParams, args: [...startArgs] };
    const visited = new Set<string>([startSym.fqn]);
    const queue: { sym: Sym; args: string[] }[] = [{ sym: startSym, args: [...startArgs] }];
    let steps = 0;
    while (queue.length > 0 && steps++ < 48) {
      const { sym, args } = queue.shift()!;
      const parts = this.index.byFqnAll(sym.fqn);
      const decls = parts.length > 0 ? parts : [sym];
      for (const part of decls) {
        if (!part.bases?.length) continue;
        const partFile = this.index.files.get(part.uri);
        const partNs = part.container ?? part.namespace;
        for (const rawBase of part.bases) {
          const { base, args: rawBaseArgs } = splitGenericArgs(rawBase);
          const mappedArgs = rawBaseArgs.map((a) => substituteType(a, part.typeParams ?? sym.typeParams, args) ?? a);
          const baseSym = this.index.resolveType(clrNameOf(base), partFile, partNs);
          if (!baseSym) continue;
          if (baseSym.fqn === targetFqn) {
            return { typeParams: baseSym.typeParams, args: mappedArgs };
          }
          if (!visited.has(baseSym.fqn)) {
            visited.add(baseSym.fqn);
            queue.push({ sym: baseSym, args: mappedArgs });
          }
        }
      }
    }
    return undefined;
  }

  /** Substitutes generic type parameters on an own or inherited member type using receiver/base type arguments. */
  private substituteMemberType(
    rawType: string | undefined,
    mem: Sym,
    recvTypeSym: Sym | undefined,
    recvArgs: readonly string[],
  ): string | undefined {
    if (!rawType || !recvTypeSym) return rawType;
    if (!mem.container || mem.container === recvTypeSym.fqn) {
      return substituteType(rawType, recvTypeSym.typeParams, recvArgs);
    }
    const ancestor = this.typeArgsForAncestor(recvTypeSym, recvArgs, mem.container);
    if (ancestor && ancestor.args.length > 0) {
      return substituteType(rawType, ancestor.typeParams, ancestor.args);
    }
    return substituteType(rawType, recvTypeSym.typeParams, recvArgs);
  }

  /** Resolves all types imported via file or global `using static` directives. */
  private staticUsingTypes(doc: Doc, ns?: string): { typeSym: Sym; args: string[] }[] {
    const targets: string[] = [];
    const seen = new Set<string>();
    for (const u of doc.info.usings) {
      if (u.isStatic && u.target && !seen.has(u.target)) {
        seen.add(u.target);
        targets.push(u.target);
      }
    }
    for (const target of this.index.globalStaticUsings) {
      if (!seen.has(target)) {
        seen.add(target);
        targets.push(target);
      }
    }
    if (targets.length === 0) return [];
    const out: { typeSym: Sym; args: string[] }[] = [];
    for (const target of targets) {
      const { base, args } = splitGenericArgs(target);
      const typeSym = this.index.resolveType(clrNameOf(base), doc.info, ns);
      if (typeSym) out.push({ typeSym, args });
    }
    return out;
  }

  /** Looks up static/const/enum members imported via `using static`. */
  private findStaticUsingMembers(
    doc: Doc,
    name: string,
    ns?: string,
    kindFilter?: Sym['kind'],
  ): { mem: Sym; owner: Sym; args: string[] }[] {
    const hits: { mem: Sym; owner: Sym; args: string[] }[] = [];
    for (const { typeSym, args } of this.staticUsingTypes(doc, ns)) {
      for (const m of this.index.membersNamed(typeSym, name, false)) {
        if (kindFilter && m.kind !== kindFilter) continue;
        if (!m.modifiers.includes('static') && m.kind !== 'const' && m.kind !== 'enumMember') continue;
        hits.push({ mem: m, owner: typeSym, args });
      }
    }
    return hits;
  }

  /** Infers the C# type string of an expression without guessing on unknowns. */
  inferExprType(
    doc: Doc,
    expr: Expr,
    locals: Map<string, LocalBinding>,
    enclosingType?: TypeDecl,
    ns?: string,
    depth = 0,
    budget: { steps: number } = { steps: MAX_INFER_STEPS },
  ): string | undefined {
    if (depth > 64 || budget.steps-- <= 0) return undefined;
    // Unwrap deep left-leaning binary arithmetic/concatenation chains iteratively so 10,000-term expressions never overflow stack
    while (expr.kind === 'Binary') {
      if (BOOL_OPS.has(expr.op)) return 'bool';
      if (expr.op === '??') break;
      expr = expr.left;
    }
    const nextDepth = depth + 1;
    switch (expr.kind) {
      case 'Literal':
        if (expr.litKind === 'string') return 'string';
        if (expr.litKind === 'char') return 'char';
        if (expr.litKind === 'bool') return 'bool';
        if (expr.litKind === 'null') return undefined;
        if (/[mM]$/.test(expr.raw)) return 'decimal';
        if (/[fF]$/.test(expr.raw)) return 'float';
        if (/[dD]$/.test(expr.raw) || expr.raw.includes('.')) return 'double';
        if (/[lL]$/.test(expr.raw)) return 'long';
        return 'int';
      case 'New':
        if (expr.type && expr.type !== 'Array') return expr.type.length <= MAX_TYPE_LEN ? expr.type : undefined;
        if (expr.initializer && expr.initializer.length > 0) {
          // Implicitly typed array: `new[] { a, b }`
          if (expr.type === 'Array' || (!expr.isAnonymous && doc.src.slice(expr.start, Math.min(doc.src.length, expr.start + 16)).replace(/\s+/g, '').startsWith('new['))) {
            const elemTy = this.inferExprType(doc, expr.initializer[0], locals, enclosingType, ns, nextDepth, budget);
            if (elemTy) return elemTy.length + 2 <= MAX_TYPE_LEN ? `${elemTy}[]` : undefined;
            return expr.type;
          }
          // Anonymous object: `new { Id = 1, Name = "Ada", ord.Title }`
          const fields: string[] = [];
          let totalLen = 4; // "{ " + " }"
          for (const init of expr.initializer) {
            if (fields.length >= MAX_INLINE_MEMBERS || budget.steps <= 0) return undefined;
            let entry: string | undefined;
            if (init.kind === 'Assign' && init.left.kind === 'Ident') {
              const ft = this.inferExprType(doc, init.right, locals, enclosingType, ns, nextDepth, budget) ?? 'object';
              entry = `${init.left.name}: ${ft}`;
            } else if (init.kind === 'Ident') {
              const ft = this.inferExprType(doc, init, locals, enclosingType, ns, nextDepth, budget) ?? 'object';
              entry = `${init.name}: ${ft}`;
            } else if (init.kind === 'Member') {
              const ft = this.inferExprType(doc, init, locals, enclosingType, ns, nextDepth, budget) ?? 'object';
              entry = `${init.member}: ${ft}`;
            }
            if (entry) {
              totalLen += entry.length + (fields.length > 0 ? 2 : 0);
              if (totalLen > MAX_TYPE_LEN) return undefined;
              fields.push(entry);
            }
          }
          if (fields.length > 0) return `{ ${fields.join(', ')} }`;
        }
        return expr.type && expr.type.length <= MAX_TYPE_LEN ? expr.type : undefined;
      case 'Collection': {
        if (expr.elements.length > 0) {
          const elemTy = this.inferExprType(doc, expr.elements[0], locals, enclosingType, ns, nextDepth, budget);
          if (elemTy && elemTy.length + 2 <= MAX_TYPE_LEN) return `${elemTy}[]`;
        }
        return undefined;
      }
      case 'Tuple': {
        if (expr.elements.length > MAX_INLINE_MEMBERS) return undefined;
        const parts: string[] = [];
        let totalLen = 2; // "(" + ")"
        for (let idx = 0; idx < expr.elements.length; idx++) {
          if (budget.steps <= 0) return undefined;
          const el = expr.elements[idx];
          const ty = this.inferExprType(doc, el.expr, locals, enclosingType, ns, nextDepth, budget) ?? 'object';
          const part = `${ty} ${el.name ?? `Item${idx + 1}`}`;
          totalLen += part.length + (parts.length > 0 ? 2 : 0);
          if (totalLen > MAX_TYPE_LEN) return undefined;
          parts.push(part);
        }
        return `(${parts.join(', ')})`;
      }
      case 'Cast':
      case 'As':
        return expr.type.length <= MAX_TYPE_LEN ? expr.type : undefined;
      case 'Is':
        return 'bool';
      case 'NameOf':
        return 'string';
      case 'TypeOf':
        return expr.isSizeOf ? 'int' : 'System.Type';
      case 'Default':
        return expr.type && expr.type.length <= MAX_TYPE_LEN ? expr.type : undefined;
      case 'Await':
        return unwrapTaskType(this.inferExprType(doc, expr.expr, locals, enclosingType, ns, nextDepth, budget));
      case 'Ident': {
        if (expr.name === 'this' && enclosingType) return this.resolveEnclosingType(doc, enclosingType, ns)?.fqn ?? enclosingType.name;
        if (expr.name === 'base' && enclosingType?.bases[0]) return enclosingType.bases[0].name;
        const loc = locals.get(expr.name);
        if (loc?.type) return loc.type.length <= MAX_TYPE_LEN ? loc.type : undefined;
        if (enclosingType) {
          const typeSym = this.resolveEnclosingType(doc, enclosingType, ns);
          if (typeSym) {
            const mem = this.index.membersNamed(typeSym, expr.name)[0];
            if (mem?.type) return this.substituteMemberType(mem.type, mem, typeSym, []);
          }
        }
        const staticHit = this.findStaticUsingMembers(doc, expr.name, ns)[0];
        if (staticHit?.mem.type) {
          return this.substituteMemberType(staticHit.mem.type, staticHit.mem, staticHit.owner, staticHit.args);
        }
        const tSym = this.index.resolveType(clrNameOf(expr.name), doc.info, ns);
        if (tSym) return tSym.fqn;
        return undefined;
      }
      case 'Member': {
        const recvType = this.inferExprType(doc, expr.object, locals, enclosingType, ns, nextDepth, budget);
        if (recvType) {
          const inline = inlineMembersOf(recvType);
          if (inline) {
            const hit = inline.find((f) => f.name === expr.member);
            if (hit) return hit.type;
          }
          const { typeSym, args } = this.resolveReceiverType(recvType, doc.info, ns);
          if (typeSym) {
            const mem = this.index.membersNamed(typeSym, expr.member)[0];
            if (mem) return this.substituteMemberType(mem.type, mem, typeSym, args);
          }
        }
        // Namespace-qualified type chain (e.g. `System.Console` or `System.Threading.Tasks.Task`)
        const dotted = dottedNameOf(expr);
        if (dotted) {
          const qualifiedType = this.index.resolveType(dotted, doc.info, ns);
          if (qualifiedType) return qualifiedType.fqn;
        }
        return undefined;
      }
      case 'Call': {
        if (expr.callee.kind === 'Member') {
          const memberName = expr.callee.member;
          const recvType = this.inferExprType(doc, expr.callee.object, locals, enclosingType, ns, nextDepth, budget);
          if (!recvType) return undefined;
          const { typeSym, args } = this.resolveReceiverType(recvType, doc.info, ns);
          if (!typeSym) return undefined;
          const methods = this.index.membersNamed(typeSym, memberName).filter((m) => m.kind === 'method');
          const mem = selectOverload(methods, expr.args.length, expr.typeArgs);
          if (!mem) return undefined;
          // Explicit generic method type arguments (e.g. `JsonSerializer.Deserialize<User>(json)`, `Array.Empty<string>()`, `sp.GetRequiredService<ISvc>()`)
          if (expr.typeArgs?.length && mem.typeParams?.length) {
            const subRecv = this.substituteMemberType(mem.type, mem, typeSym, args);
            return substituteType(subRecv, mem.typeParams, expr.typeArgs);
          }
          // Extension method generic substitution (e.g. `IEnumerable<User>.ToList()` -> `List<User>`)
          if (mem.isExtensionMethod && mem.typeParams?.length) {
            const elem = elementTypeOf(recvType);
            if (elem) {
              // For Select/SelectMany/GroupBy/OrderBy(u => ...), infer lambda return type for TResult/TKey
              const subArgs = [elem];
              if (mem.typeParams.length >= 2 && expr.args[0]?.expr.kind === 'Lambda') {
                const lam = expr.args[0].expr;
                const innerLocals = new Map(locals);
                if (lam.params[0]) {
                  innerLocals.set(lam.params[0].name, { name: lam.params[0].name, type: lam.params[0].type ?? elem, span: lam.params[0].nameSpan, kind: 'lambdaParam' });
                }
                if (lam.body.kind !== 'Block') {
                  const resTy = this.inferExprType(doc, lam.body, innerLocals, enclosingType, ns, nextDepth, budget);
                  if (resTy) {
                    subArgs.push(mem.name === 'SelectMany' ? (elementTypeOf(resTy) ?? resTy) : resTy);
                  }
                }
              }
              return substituteType(mem.type, mem.typeParams, subArgs);
            }
          }
          return this.substituteMemberType(mem.type, mem, typeSym, args);
        }
        if (expr.callee.kind === 'Ident') {
          const calleeName = expr.callee.name;
          const localFn = locals.get(calleeName);
          if (localFn?.kind === 'localFunc' && localFn.type) {
            return localFn.type.length <= MAX_TYPE_LEN ? localFn.type : undefined;
          }
          if (enclosingType) {
            const typeSym = this.resolveEnclosingType(doc, enclosingType, ns);
            const methods = typeSym ? this.index.membersNamed(typeSym, calleeName).filter((m) => m.kind === 'method') : [];
            const mem = selectOverload(methods, expr.args.length, expr.typeArgs);
            if (mem?.type) {
              const baseSub = this.substituteMemberType(mem.type, mem, typeSym, []);
              return expr.typeArgs?.length && mem.typeParams?.length
                ? substituteType(baseSub, mem.typeParams, expr.typeArgs)
                : baseSub;
            }
          }
          const staticHits = this.findStaticUsingMembers(doc, calleeName, ns, 'method');
          const staticMem = selectOverload(staticHits.map((h) => h.mem), expr.args.length, expr.typeArgs);
          const staticHit = staticMem ? staticHits.find((h) => h.mem === staticMem) : undefined;
          if (staticHit?.mem.type) {
            const baseSub = this.substituteMemberType(staticHit.mem.type, staticHit.mem, staticHit.owner, staticHit.args);
            return expr.typeArgs?.length && staticHit.mem.typeParams?.length
              ? substituteType(baseSub, staticHit.mem.typeParams, expr.typeArgs)
              : baseSub;
          }
        }
        return undefined;
      }
      case 'Index': {
        const objTy = this.inferExprType(doc, expr.object, locals, enclosingType, ns, nextDepth, budget);
        const direct = indexedValueTypeOf(objTy);
        if (direct) return direct;
        if (objTy) {
          const { typeSym, args } = this.resolveReceiverType(objTy, doc.info, ns);
          if (typeSym) {
            const idxMem = this.index.membersNamed(typeSym, 'this[]')[0];
            if (idxMem?.type) return this.substituteMemberType(idxMem.type, idxMem, typeSym, args);
          }
        }
        return undefined;
      }
      case 'SwitchExpr': {
        for (const arm of expr.arms) {
          if (budget.steps <= 0) return undefined;
          if (arm.result.kind === 'ThrowExpr') continue;
          const ty = this.inferExprType(doc, arm.result, locals, enclosingType, ns, nextDepth, budget);
          if (ty) return ty;
        }
        return undefined;
      }
      case 'Binary':
        return this.inferExprType(doc, expr.left, locals, enclosingType, ns, nextDepth, budget)?.replace(/\?$/, '');
      case 'Ternary':
        return this.inferExprType(doc, expr.whenTrue, locals, enclosingType, ns, nextDepth, budget);
      case 'Unary':
        if (expr.op === '!') return expr.prefix ? 'bool' : this.inferExprType(doc, expr.operand, locals, enclosingType, ns, nextDepth, budget)?.replace(/\?$/, '');
        return this.inferExprType(doc, expr.operand, locals, enclosingType, ns, nextDepth, budget);
      default:
        return undefined;
    }
  }

  /** Resolves the symbol or local binding under `offset`. */
  resolve(doc: Doc, offset: number, scopeLocalsCache?: ScopeLocalsCache): { sym?: Sym; local?: LocalBinding; span: Span } | undefined {
    offset = clampOffset(doc.src, offset);
    const ctx = this.enclosingContext(doc, offset);
    let cachedLocals: Map<string, LocalBinding> | undefined;
    const getLocals = (): Map<string, LocalBinding> => (
      cachedLocals ?? (cachedLocals = this.localsAt(doc, offset, scopeLocalsCache, ctx))
    );

    // 1. Check if cursor is on a declaration name
    for (let i = ctx.path.length - 1; i >= 0; i--) {
      const n = ctx.path[i];
      if (n.kind === 'Type' && offset >= n.nameSpan.start && offset <= n.nameSpan.end) {
        const fqn = this.ownerFqnFromPath(ctx.path.slice(0, i + 1), ctx.ns) ?? (ctx.ns ? `${ctx.ns}.${n.name}` : n.name);
        const parts = this.index.byFqnAll(fqn);
        const sym = parts.find((p) => p.uri === doc.uri && p.nameSpan.start === n.nameSpan.start) ?? parts[0] ?? this.index.resolveType(n.name, doc.info, ctx.ns);
        if (sym) return { sym, span: n.nameSpan };
      }
      if ((n.kind === 'Method' || n.kind === 'Property' || n.kind === 'Field' || n.kind === 'Event' || n.kind === 'EnumMember' || n.kind === 'Constructor') && offset >= n.nameSpan.start && offset <= n.nameSpan.end) {
        const ownerFqn = this.ownerFqnFromPath(ctx.path.slice(0, i), ctx.ns);
        if (ownerFqn) {
          const owner = this.index.byFqnAll(ownerFqn)[0];
          if (owner) {
            const mem = this.index.membersNamed(owner, n.name, false).find((m) => m.uri === doc.uri && m.nameSpan.start === n.nameSpan.start);
            if (mem) return { sym: mem, span: n.nameSpan };
          }
        }
      }
      if (n.kind === 'Param' && offset >= n.nameSpan.start && offset <= n.nameSpan.end) {
        const loc = getLocals().get(n.name);
        if (loc) return { local: loc, span: n.nameSpan };
      }
      if (n.kind === 'LocalVarDecl' && offset >= n.nameSpan.start && offset <= n.nameSpan.end) {
        const loc = getLocals().get(n.name);
        if (loc) return { local: loc, span: n.nameSpan };
      }
      if (n.kind === 'LocalFunc' && offset >= n.nameSpan.start && offset <= n.nameSpan.end) {
        const loc = getLocals().get(n.name);
        if (loc) return { local: loc, span: n.nameSpan };
      }
      if (n.kind === 'SwitchArm' && n.varName && n.varSpan && offset >= n.varSpan.start && offset <= n.varSpan.end) {
        const loc = getLocals().get(n.varName);
        if (loc) return { local: loc, span: n.varSpan };
      }
      if (n.kind === 'Member' && offset >= n.memberSpan.start && offset <= n.memberSpan.end) {
        const recvType = this.inferExprType(doc, n.object, getLocals(), ctx.type, ctx.ns);
        if (recvType) {
          const inline = inlineMembersOf(recvType);
          if (inline) {
            const hit = inline.find((f) => f.name === n.member);
            if (hit) return { local: { name: hit.name, type: hit.type, span: n.memberSpan, kind: 'local' }, span: n.memberSpan };
          }
          const { typeSym } = this.resolveReceiverType(recvType, doc.info, ctx.ns);
          if (typeSym) {
            const mem = this.index.membersNamed(typeSym, n.member)[0];
            if (mem) return { sym: mem, span: n.memberSpan };
          }
        }
        const dotted = dottedNameOf(n);
        if (dotted) {
          const qualifiedType = this.index.resolveType(dotted, doc.info, ctx.ns);
          if (qualifiedType) return { sym: qualifiedType, span: n.memberSpan };
        }
        return undefined;
      }
      if (n.kind === 'New' && n.type && n.typeSpan && offset >= n.typeSpan.start && offset <= n.typeSpan.end) {
        // Only bind the base type segment before `<`, `[`, or `?` so generic args (`new List<Order>()`) fall through to token-level lookup
        const raw = doc.src.slice(n.typeSpan.start, n.typeSpan.end);
        const cut = raw.search(/[<[?]/);
        const baseEnd = cut > 0 ? n.typeSpan.start + cut : n.typeSpan.end;
        if (offset <= baseEnd) {
          const typeSym = this.index.resolveType(clrNameOf(baseTypeName(n.type)), doc.info, ctx.ns);
          if (typeSym) return { sym: typeSym, span: { start: n.typeSpan.start, end: baseEnd } };
        }
      }
      if (n.kind === 'Ident' && offset >= n.start && offset <= n.end) {
        const parentNode = i > 0 ? ctx.path[i - 1] : undefined;
        const grandparentNode = i > 1 ? ctx.path[i - 2] : undefined;
        // Object initializer property name (`new Target { Prop = val }` or `Target t = new() { Prop = val }`): bind strictly to `Target`'s member
        if (parentNode?.kind === 'Assign' && parentNode.left === n && grandparentNode?.kind === 'New') {
          if (grandparentNode.isAnonymous) return undefined;
          const targetTypeName = this.targetTypeForNew(doc, ctx.path, i - 2, getLocals(), ctx.type, ctx.ns);
          if (targetTypeName) {
            const { typeSym: targetType } = this.resolveReceiverType(targetTypeName, doc.info, ctx.ns);
            if (targetType) {
              const propMem = this.index.membersNamed(targetType, n.name)[0];
              if (propMem) return { sym: propMem, span: n };
            }
          }
          return undefined;
        }
        const loc = getLocals().get(n.name);
        if (loc) return { local: loc, span: n };
        const memberAccess = parentNode?.kind === 'Member' && parentNode.object === n ? parentNode : undefined;
        if (ctx.type) {
          const owner = this.resolveEnclosingType(doc, ctx.type, ctx.ns);
          if (owner) {
            const inStaticMethod = ctx.method !== undefined && 'modifiers' in ctx.method && ctx.method.modifiers.includes('static');
            const mem = this.index.membersNamed(owner, n.name).find((m) =>
              !inStaticMethod || m.modifiers.includes('static') || m.kind === 'const' || m.kind === 'enumMember',
            );
            if (mem) {
              // C# Color Color rule (ECMA-334 §12.8.7.2): in `E.M`, if `E` is both a member and a type of the same name
              // and `M` is an enum member or static/const member of type `E`, bind `E` to the type.
              if (memberAccess) {
                const sameType = this.index.resolveType(clrNameOf(n.name), doc.info, ctx.ns);
                if (sameType && sameType.name === n.name) {
                  const targetMem = this.index.membersNamed(sameType, memberAccess.member)[0];
                  if (targetMem && (targetMem.kind === 'enumMember' || targetMem.modifiers.includes('static') || targetMem.kind === 'const')) {
                    return { sym: sameType, span: n };
                  }
                }
              }
              return { sym: mem, span: n };
            }
          }
        }
        const staticHit = this.findStaticUsingMembers(doc, n.name, ctx.ns)[0];
        if (staticHit) return { sym: staticHit.mem, span: n };
        const typeSym = this.index.resolveType(clrNameOf(n.name), doc.info, ctx.ns);
        if (typeSym) return { sym: typeSym, span: n };
      }
    }

    // 2. Check type annotations on params, fields, properties, methods, local vars, bases
    const tok = this.tokenAt(doc, offset);
    if (tok && (tok.kind === 'ident' || (tok.kind === 'keyword' && PRIMITIVE_TYPES.has(tok.text)))) {
      const sym = this.index.resolveType(clrNameOf(tok.text), doc.info, ctx.ns);
      if (sym) return { sym, span: { start: tok.start, end: tok.end } };
    }

    return undefined;
  }

  private tokenAt(doc: Doc, offset: number): Token | undefined {
    const toks = doc.tokens;
    let lo = 0;
    let hi = toks.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const t = toks[mid];
      if (offset < t.start) hi = mid - 1;
      else if (offset >= t.end) lo = mid + 1;
      else { hit = mid; break; }
    }
    const isWord = (t: Token | undefined): boolean =>
      t !== undefined && (t.kind === 'ident' || t.kind === 'keyword');
    if (hit >= 0) {
      const cur = toks[hit];
      // At a boundary like `Order|>` where the cursor sits on a punctuator immediately after an identifier, prefer the identifier
      if (!isWord(cur) && cur.start === offset && hit > 0 && toks[hit - 1].end === offset && isWord(toks[hit - 1])) {
        return toks[hit - 1];
      }
      return cur;
    }
    // Cursor at end of token right before whitespace/EOF (`Order| `)
    if (hi >= 0 && toks[hi].end === offset) return toks[hi];
    return undefined;
  }

  /** Finds the inherited doc comment when `<inheritdoc/>` is present or doc is absent on an override. */
  private effectiveDoc(sym: Sym): XmlDoc | undefined {
    if (sym.doc && !sym.doc.inheritdoc && sym.doc.summary) return sym.doc;
    if (sym.container && (sym.kind === 'method' || sym.kind === 'property')) {
      const owner = this.index.byFqnAll(sym.container)[0];
      if (owner) {
        for (const base of this.index.lineage(owner).slice(1)) {
          const match = base.members?.find((m) => m.name === sym.name && m.kind === sym.kind);
          if (match?.doc?.summary) return match.doc;
        }
      }
    }
    return sym.doc;
  }

  hover(doc: Doc, offset: number): HoverInfo | undefined {
    const res = this.resolve(doc, offset);
    if (!res) return undefined;
    if (res.local) {
      if (res.local.kind === 'localFunc') {
        const ps = (res.local.params ?? []).map(formatParam).join(', ');
        return { markdown: formatHoverMarkdown(`(local function) ${res.local.type ?? 'void'} ${res.local.name}(${ps})`), span: res.span };
      }
      const prefix = res.local.kind === 'param' || res.local.kind === 'lambdaParam' ? 'parameter' : 'local variable';
      const sig = `(${prefix}) ${res.local.type ?? 'var'} ${res.local.name}`;
      return { markdown: formatHoverMarkdown(sig), span: res.span };
    }
    if (res.sym) {
      const sig = formatSignature(res.sym);
      const xml = this.effectiveDoc(res.sym);
      return { markdown: formatHoverMarkdown(sig, xml, msLearnLink(res.sym), res.sym.deprecated), span: res.span };
    }
    return undefined;
  }

  complete(doc: Doc, offset: number): CompletionEntry[] {
    offset = clampOffset(doc.src, offset);
    const ctx = this.enclosingContext(doc, offset);
    const locals = this.localsAt(doc, offset);
    const out: CompletionEntry[] = [];
    const seen = new Set<string>();

    // Check word prefix before cursor
    let wordStart = offset;
    while (wordStart > 0 && /[A-Za-z0-9_]/.test(doc.src[wordStart - 1])) wordStart--;
    const prefix = doc.src.slice(wordStart, offset).toLowerCase();

    // Auto XML documentation snippet when typing `///` above a declaration
    const lineStartCheck = doc.src.lastIndexOf('\n', offset - 1) + 1;
    const beforeCursor = doc.src.slice(lineStartCheck, offset);
    if (/^[ \t]*\/\/\/\s*$/.test(beforeCursor)) {
      const nextDecl = this.declarationAfter(doc, offset);
      if (nextDecl) {
        const lead = /\s$/.test(beforeCursor) ? '' : ' ';
        const lines = [`${lead}<summary>`, '/// $1', '/// </summary>'];
        if (nextDecl.kind === 'Method' || nextDecl.kind === 'Constructor') {
          let tab = 2;
          for (const p of nextDecl.params) {
            lines.push(`/// <param name="${p.name}">$${tab++}</param>`);
          }
          if (nextDecl.kind === 'Method' && nextDecl.returnType !== 'void') {
            lines.push(`/// <returns>$${tab++}</returns>`);
          }
        }
        return [{
          label: '/// <summary>',
          kind: 'snippet',
          detail: 'Generate XML documentation comment',
          insertText: lines.join('\n'),
          isSnippet: true,
          sortText: '0_xmldoc',
        }];
      }
    }

    // Check if preceded by `.` or `?.` or `::` (member access), excluding `..` range operator
    let dotPos = wordStart - 1;
    while (dotPos >= 0 && /\s/.test(doc.src[dotPos])) dotPos--;
    const isPlainOrNullDot = dotPos >= 0 && doc.src[dotPos] === '.' && (dotPos === 0 || doc.src[dotPos - 1] !== '.');
    const isMemberAccess = isPlainOrNullDot || (dotPos > 0 && doc.src.slice(dotPos - 1, dotPos + 1) === '::');

    if (isMemberAccess) {
      // Find Member expression whose `.` is specifically `dotPos` (never grab an inner chained Member)
      const memberNode = [...ctx.path].reverse().find(
        (n) => n.kind === 'Member' && n.object.end <= dotPos && n.end >= dotPos && n.memberSpan.start >= dotPos,
      );
      let recvType: string | undefined;
      let exprStart = -1;
      let exprEnd = -1;
      if (memberNode && memberNode.kind === 'Member') {
        recvType = this.inferExprType(doc, memberNode.object, locals, ctx.type, ctx.ns);
        exprStart = memberNode.object.start;
        exprEnd = memberNode.object.end;
      } else {
        // Fallback: identifier or dotted namespace-qualified type chain immediately before `.`
        let idEnd = dotPos;
        if (doc.src[idEnd] === '.' && idEnd > 0 && doc.src[idEnd - 1] === '?') idEnd--;
        let idStart = idEnd;
        while (idStart > 0 && /[A-Za-z0-9_.]/.test(doc.src[idStart - 1])) idStart--;
        const idName = doc.src.slice(idStart, idEnd).replace(/^\.+|\.+$/g, '');
        if (idName) {
          exprStart = idStart;
          exprEnd = idEnd;
          if (idName.includes('.')) {
            recvType = this.index.resolveType(idName, doc.info, ctx.ns)?.fqn;
          } else {
            recvType = this.inferExprType(doc, { kind: 'Ident', name: idName, start: idStart, end: idEnd }, locals, ctx.type, ctx.ns);
          }
        }
      }
      if (recvType) {
        const inline = inlineMembersOf(recvType);
        if (inline) {
          for (const f of inline) {
            if (prefix && !f.name.toLowerCase().startsWith(prefix)) continue;
            if (seen.has(f.name)) continue;
            seen.add(f.name);
            out.push({ label: f.name, kind: 'field', detail: f.type });
          }
        } else {
          const { typeSym, args } = this.resolveReceiverType(recvType, doc.info, ctx.ns);
          if (typeSym) {
            for (const m of this.index.membersOf(typeSym)) {
              if (out.length >= MAX_COMPLETIONS) break;
              if (m.kind === 'constructor') continue;
              if (prefix && !m.name.toLowerCase().startsWith(prefix)) continue;
              if (seen.has(m.name)) continue;
              seen.add(m.name);
              const retType = this.substituteMemberType(m.type, m, typeSym, args);
              out.push({
                label: m.name,
                kind: this.mapSymKind(m.kind),
                detail: m.kind === 'method'
                  ? `${retType ?? 'void'} ${m.name}(${(m.params ?? []).map(formatParam).join(', ')})`
                  : retType,
                doc: m.doc?.summary,
                deprecated: m.deprecated,
              });
            }
          }
        }
      }

      // Postfix completion templates inside method/constructor/property bodies or top-level statements (plain `.` only, not `?.` or `..`)
      const inExprBody = ctx.method !== undefined || (!ctx.type && doc.ast.topLevelStmts.length > 0);
      const isPlainDot = isPlainOrNullDot && (dotPos === 0 || doc.src[dotPos - 1] !== '?');
      if (inExprBody && isPlainDot && exprStart >= 0 && exprEnd > exprStart && exprStart < wordStart) {
        const rawExpr = doc.src.slice(exprStart, exprEnd).trim();
        if (rawExpr && !rawExpr.includes('\n')) {
          const escaped = escapeSnippet(rawExpr);
          for (const tpl of POSTFIX_TEMPLATES) {
            if (prefix && !tpl.key.startsWith(prefix)) continue;
            if (seen.has(tpl.key)) continue;
            seen.add(tpl.key);
            out.push({
              label: tpl.key,
              kind: 'snippet',
              detail: `${tpl.detail} (postfix)`,
              insertText: tpl.build(escaped),
              isSnippet: true,
              additionalEdits: [{ span: { start: exprStart, end: wordStart }, newText: '' }],
              sortText: `z_postfix_${tpl.key}`,
            });
          }
        }
      }
      return out;
    }

    // Override method stub completion after `override `
    const lineStart = doc.src.lastIndexOf('\n', offset - 1) + 1;
    const lineBefore = doc.src.slice(lineStart, offset);
    if (ctx.type && /\boverride\s+\w*$/.test(lineBefore)) {
      const owner = this.resolveEnclosingType(doc, ctx.type, ctx.ns);
      if (owner) {
        for (const base of this.index.lineage(owner).slice(1)) {
          for (const m of base.members ?? []) {
            if (m.kind === 'method' && (m.modifiers.includes('virtual') || m.modifiers.includes('abstract') || m.modifiers.includes('override'))) {
              if (seen.has(m.name)) continue;
              seen.add(m.name);
              const ps = (m.params ?? []).map(formatParam).join(', ');
              const argNames = (m.params ?? []).map((p) => p.name).join(', ');
              const ret = m.type && m.type !== 'void' ? `return base.${m.name}(${argNames});` : `base.${m.name}(${argNames});`;
              out.push({
                label: `${m.type ?? 'void'} ${m.name}(${ps})`,
                kind: 'snippet',
                detail: `Override ${base.name}.${m.name}`,
                insertText: `${m.type ?? 'void'} ${m.name}(${ps})\n{\n    $0${m.modifiers.includes('abstract') ? 'throw new NotImplementedException();' : ret}\n}`,
                isSnippet: true,
              });
            }
          }
        }
      }
      return out;
    }

    // Object initializer property/field completions inside `new Order { | }` or `Order o = new() { Id = 1, | }`
    for (let ni = ctx.path.length - 1; ni >= 0; ni--) {
      const n = ctx.path[ni];
      if (n.kind !== 'New' || n.isAnonymous) continue;
      const innerNodes = ctx.path.slice(ni + 1);
      if (innerNodes.some((c) => c.kind === 'Arg' || c.kind === 'Call' || c.kind === 'Lambda' || c.kind === 'New')) break;
      const inAssignRhs = innerNodes.some((c) => c.kind === 'Assign' && offset >= c.right.start);
      if (inAssignRhs) break;
      const searchFrom = n.args.length > 0 ? n.args[n.args.length - 1].end : (n.typeSpan?.end ?? n.start);
      const openBrace = doc.src.indexOf('{', searchFrom);
      if (openBrace < 0 || openBrace >= wordStart) break;
      if (!n.type && doc.src.slice(n.start, openBrace).includes('[')) break;
      let prevPos = wordStart - 1;
      while (prevPos > openBrace && /\s/.test(doc.src[prevPos])) prevPos--;
      if (prevPos === openBrace || doc.src[prevPos] === ',') {
        const targetTypeName = this.targetTypeForNew(doc, ctx.path, ni, locals, ctx.type, ctx.ns);
        if (targetTypeName) {
          const { typeSym, args } = this.resolveReceiverType(targetTypeName, doc.info, ctx.ns);
          if (typeSym) {
            const assigned = new Set<string>();
            for (const init of n.initializer ?? []) {
              if (init.kind === 'Assign' && init.left.kind === 'Ident') assigned.add(init.left.name);
            }
            for (const m of this.index.membersOf(typeSym, false)) {
              if (out.length >= MAX_COMPLETIONS) break;
              if (m.kind !== 'property' && m.kind !== 'field') continue;
              if (m.modifiers.includes('static') || m.modifiers.includes('const')) continue;
              if (assigned.has(m.name)) continue;
              if (prefix && !m.name.toLowerCase().startsWith(prefix)) continue;
              if (seen.has(m.name)) continue;
              seen.add(m.name);
              out.push({
                label: m.name,
                kind: this.mapSymKind(m.kind),
                detail: this.substituteMemberType(m.type, m, typeSym, args),
                doc: m.doc?.summary,
                insertText: `${m.name} = `,
                deprecated: m.deprecated,
                sortText: `0_${m.name}`,
              });
            }
          }
        }
      }
      break;
    }

    // Named argument completions inside call `Foo(|)`
    const callNode = [...ctx.path].reverse().find((n): n is CallExpr => n.kind === 'Call');
    if (callNode && offset > callNode.callee.end && offset <= callNode.end) {
      const calleeSym = this.resolveCallee(doc, callNode, locals, ctx.type, ctx.ns);
      if (calleeSym) {
        for (const p of effectiveParams(calleeSym)) {
          if (prefix && !p.name.toLowerCase().startsWith(prefix)) continue;
          out.push({
            label: `${p.name}:`,
            kind: 'param',
            detail: p.type,
            insertText: `${p.name}: `,
            sortText: `0_${p.name}`,
          });
        }
      }
    }

    // Locals, parameters, and local functions in scope
    for (const loc of locals.values()) {
      if (prefix && !loc.name.toLowerCase().startsWith(prefix)) continue;
      if (seen.has(loc.name)) continue;
      seen.add(loc.name);
      out.push({
        label: loc.name,
        kind: loc.kind === 'localFunc' ? 'method' : loc.kind === 'param' || loc.kind === 'lambdaParam' ? 'param' : 'variable',
        detail: loc.kind === 'localFunc'
          ? `${loc.type ?? 'void'} ${loc.name}(${(loc.params ?? []).map(formatParam).join(', ')})`
          : loc.type,
        sortText: `1_${loc.name}`,
      });
    }

    // Enclosing class members
    if (ctx.type) {
      const owner = this.resolveEnclosingType(doc, ctx.type, ctx.ns);
      if (owner) {
        for (const m of this.index.membersOf(owner, false)) {
          if (out.length >= MAX_COMPLETIONS) break;
          if (m.kind === 'constructor') continue;
          if (prefix && !m.name.toLowerCase().startsWith(prefix)) continue;
          if (seen.has(m.name)) continue;
          seen.add(m.name);
          out.push({
            label: m.name,
            kind: this.mapSymKind(m.kind),
            detail: m.type,
            doc: m.doc?.summary,
            deprecated: m.deprecated,
            sortText: `2_${m.name}`,
          });
        }
      }
    }

    // Static members imported via `using static`
    for (const { typeSym, args } of this.staticUsingTypes(doc, ctx.ns)) {
      if (out.length >= MAX_COMPLETIONS) break;
      for (const m of this.index.membersOf(typeSym, false)) {
        if (out.length >= MAX_COMPLETIONS) break;
        if (m.kind === 'constructor') continue;
        if (!m.modifiers.includes('static') && m.kind !== 'const' && m.kind !== 'enumMember') continue;
        if (prefix && !m.name.toLowerCase().startsWith(prefix)) continue;
        if (seen.has(m.name)) continue;
        seen.add(m.name);
        out.push({
          label: m.name,
          kind: this.mapSymKind(m.kind),
          detail: this.substituteMemberType(m.type, m, typeSym, args),
          doc: m.doc?.summary,
          deprecated: m.deprecated,
          sortText: `2_${m.name}`,
        });
      }
    }

    // Imported & workspace types (with auto-using when outside current usings)
    const importedNs = new Set<string>([
      ...(ctx.ns ? [ctx.ns] : []),
      ...doc.info.usings.map((u) => u.target),
      ...this.index.globalUsings,
      'System',
      'System.Collections.Generic',
      'System.Linq',
      'System.Threading.Tasks',
    ]);
    const firstCh = prefix[0];
    const buckets = [
      this.index.workspaceTypeCandidates(firstCh),
      this.index.globalCandidates(firstCh),
    ];
    for (const bucket of buckets) {
      if (out.length >= 150) break;
      for (const sym of bucket) {
        if (prefix && !sym.name.toLowerCase().startsWith(prefix)) continue;
        if (seen.has(sym.fqn)) continue;
        seen.add(sym.fqn);
        const needsUsing = sym.namespace && !importedNs.has(sym.namespace);
        out.push({
          label: sym.name,
          kind: this.mapSymKind(sym.kind),
          detail: needsUsing ? `${sym.namespace} (auto-using)` : sym.fqn,
          doc: sym.doc?.summary,
          autoUsing: needsUsing ? sym.namespace : undefined,
          deprecated: sym.deprecated,
          sortText: `${needsUsing ? '4' : '3'}_${sym.name}`,
        });
        if (out.length >= 150) break;
      }
    }

    // Keywords
    for (const kw of KEYWORDS) {
      if (prefix && !kw.startsWith(prefix)) continue;
      if (seen.has(kw)) continue;
      seen.add(kw);
      out.push({ label: kw, kind: 'keyword', sortText: `5_${kw}` });
    }

    return out;
  }

  private declarationAfter(doc: Doc, offset: number): Decl | undefined {
    let best: Decl | undefined;
    walk(doc.ast, (n) => {
      if (n.end < offset || n.start > offset + 200) return false;
      if ((n.kind === 'Method' || n.kind === 'Constructor' || n.kind === 'Property' || n.kind === 'Type') && n.start > offset && n.start - offset < 200) {
        if (!best || n.start < best.start) best = n;
      }
    });
    return best;
  }

  private resolveCallees(doc: Doc, call: CallExpr, locals: Map<string, LocalBinding>, enclosingType?: TypeDecl, ns?: string): Sym[] {
    if (call.callee.kind === 'Member') {
      const memberName = call.callee.member;
      const recvType = this.inferExprType(doc, call.callee.object, locals, enclosingType, ns);
      if (!recvType) return [];
      const { typeSym } = this.resolveReceiverType(recvType, doc.info, ns);
      if (!typeSym) return [];
      return this.index.membersNamed(typeSym, memberName).filter((m) => m.kind === 'method');
    }
    if (call.callee.kind === 'Ident') {
      const calleeName = call.callee.name;
      const localFn = locals.get(calleeName);
      if (localFn?.kind === 'localFunc') {
        return [{
          kind: 'method',
          name: localFn.name,
          fqn: localFn.name,
          namespace: ns ?? '',
          uri: doc.uri,
          span: localFn.span,
          nameSpan: localFn.span,
          modifiers: [],
          type: localFn.type,
          params: (localFn.params ?? []).map((p) => ({
            name: p.name,
            type: p.type,
            hasDefault: Boolean(p.hasDefault),
            modifiers: p.modifiers ?? [],
          })),
          attributes: [],
        }];
      }
      if (enclosingType) {
        const owner = this.resolveEnclosingType(doc, enclosingType, ns);
        const ownHits = owner ? this.index.membersNamed(owner, calleeName).filter((m) => m.kind === 'method') : [];
        if (ownHits.length > 0) return ownHits;
      }
      return this.findStaticUsingMembers(doc, calleeName, ns, 'method').map((h) => h.mem);
    }
    return [];
  }

  private resolveCallee(doc: Doc, call: CallExpr, locals: Map<string, LocalBinding>, enclosingType?: TypeDecl, ns?: string): Sym | undefined {
    const all = this.resolveCallees(doc, call, locals, enclosingType, ns);
    return selectOverload(all, call.args.length, call.typeArgs);
  }

  signatureHelp(doc: Doc, offset: number): SignatureHelpResult | undefined {
    offset = clampOffset(doc.src, offset);
    const ctx = this.enclosingContext(doc, offset);
    const locals = this.localsAt(doc, offset);

    for (let i = ctx.path.length - 1; i >= 0; i--) {
      const n = ctx.path[i];
      if (n.kind === 'Call' && offset > n.callee.end && offset <= n.end) {
        const syms = this.resolveCallees(doc, n, locals, ctx.type, ctx.ns);
        if (syms.length === 0) return undefined;
        let active = 0;
        for (const a of n.args) {
          if (offset > a.end) active++;
        }
        const signatures: SignatureEntry[] = syms.map((sym) => {
          const ps = sym.isExtensionMethod ? (sym.params ?? []).slice(1) : (sym.params ?? []);
          const xml = this.effectiveDoc(sym);
          return {
            label: `${sym.type ?? 'void'} ${sym.name}(${ps.map(formatParam).join(', ')})`,
            doc: xml?.summary,
            params: ps.map((p) => ({ label: formatParam(p), doc: xml?.params.get(p.name) })),
            activeParam: Math.min(active, Math.max(0, ps.length - 1)),
          };
        });
        const bestIdx = Math.max(0, signatures.findIndex((s) => s.params.length >= n.args.length));
        return { signatures, activeSignature: bestIdx, activeParam: signatures[bestIdx].activeParam };
      }
      if (n.kind === 'New' && n.type && offset > (n.typeSpan?.end ?? n.start) && offset <= n.end) {
        const typeSym = this.index.resolveType(clrNameOf(baseTypeName(n.type)), doc.info, ctx.ns);
        const ctors = typeSym ? this.index.membersOf(typeSym, false).filter((m) => m.kind === 'constructor') : [];
        if (ctors.length === 0) return undefined;
        let active = 0;
        for (const a of n.args) {
          if (offset > a.end) active++;
        }
        const signatures: SignatureEntry[] = ctors.map((ctor) => {
          const ps = ctor.params ?? [];
          return {
            label: `${typeSym!.name}(${ps.map(formatParam).join(', ')})`,
            doc: ctor.doc?.summary,
            params: ps.map((p) => ({ label: formatParam(p), doc: ctor.doc?.params.get(p.name) })),
            activeParam: Math.min(active, Math.max(0, ps.length - 1)),
          };
        });
        const bestIdx = Math.max(0, signatures.findIndex((s) => s.params.length >= n.args.length));
        return { signatures, activeSignature: bestIdx, activeParam: signatures[bestIdx].activeParam };
      }
    }
    return undefined;
  }

  definition(doc: Doc, offset: number): LocationHit[] {
    const res = this.resolve(doc, offset);
    if (!res) return [];
    if (res.local) return [{ uri: doc.uri, span: res.local.span }];
    if (res.sym) {
      // Partial types return all declaration parts
      const parts = this.index.byFqnAll(res.sym.fqn);
      if (parts.length > 1 && res.sym.isPartial) {
        return parts.map((p) => ({ uri: p.uri, span: p.nameSpan }));
      }
      return [{ uri: res.sym.uri, span: res.sym.nameSpan }];
    }
    return [];
  }

  private declarationForSym(sym: Sym): LocationHit[] {
    if (!sym.container) return [];
    const owner = this.index.byFqnAll(sym.container)[0];
    if (!owner) return [];
    const hits: LocationHit[] = [];
    for (const base of this.index.lineage(owner).slice(1)) {
      const m = base.members?.find((x) => x.name === sym.name && x.kind === sym.kind);
      if (m) hits.push({ uri: m.uri, span: m.nameSpan });
    }
    return hits;
  }

  declaration(doc: Doc, offset: number): LocationHit[] {
    const res = this.resolve(doc, offset);
    if (!res?.sym) return [];
    return this.declarationForSym(res.sym);
  }

  typeDefinition(doc: Doc, offset: number): LocationHit[] {
    offset = clampOffset(doc.src, offset);
    const ctx = this.enclosingContext(doc, offset);
    const res = this.resolve(doc, offset);
    const typeName = res?.local?.type ?? res?.sym?.type;
    if (!typeName) return [];
    const tSym = this.index.resolveType(clrNameOf(baseTypeName(typeName)), doc.info, ctx.ns);
    return tSym ? [{ uri: tSym.uri, span: tSym.nameSpan }] : [];
  }

  private implementationsForSym(sym: Sym): LocationHit[] {
    if (sym.kind === 'interface' || sym.kind === 'class' || sym.kind === 'record') {
      return this.index.subtypesOf(sym).map((s) => ({ uri: s.uri, span: s.nameSpan }));
    }
    if (sym.container && (sym.kind === 'method' || sym.kind === 'property')) {
      const owner = this.index.byFqnAll(sym.container)[0];
      if (!owner) return [];
      const hits: LocationHit[] = [];
      for (const sub of this.index.subtypesOf(owner)) {
        const m = sub.members?.find((x) => x.name === sym.name && x.kind === sym.kind);
        if (m) hits.push({ uri: m.uri, span: m.nameSpan });
      }
      return hits;
    }
    return [];
  }

  implementations(doc: Doc, offset: number): LocationHit[] {
    const res = this.resolve(doc, offset);
    if (!res?.sym) return [];
    return this.implementationsForSym(res.sym);
  }

  highlights(doc: Doc, offset: number): HighlightHit[] {
    offset = clampOffset(doc.src, offset);
    const res = this.resolve(doc, offset);
    if (!res) return [];
    const targetName = res.local?.name ?? res.sym?.name;
    if (!targetName) return [];
    // Scope local variables/parameters to their enclosing lambda or method so sibling scopes are untouched.
    let scopeStart = 0;
    let scopeEnd = doc.src.length;
    if (res.local) {
      const ctx = this.enclosingContext(doc, offset);
      if (res.local.kind === 'lambdaParam') {
        const lam = [...ctx.path].reverse().find((n) => n.kind === 'Lambda');
        if (lam) {
          scopeStart = lam.start;
          scopeEnd = lam.end;
        }
      } else if (ctx.method) {
        scopeStart = ctx.method.start;
        scopeEnd = ctx.method.end;
      }
    }
    const allowedContainers = new Set<string>();
    const isTypeTarget = res.sym !== undefined && (
      res.sym.kind === 'class' || res.sym.kind === 'struct' || res.sym.kind === 'record'
      || res.sym.kind === 'interface' || res.sym.kind === 'enum' || res.sym.kind === 'delegate'
    );
    if (res.sym?.container) {
      allowedContainers.add(res.sym.container);
      const owner = this.index.byFqnAll(res.sym.container)[0];
      if (owner) {
        for (const b of this.index.lineage(owner)) allowedContainers.add(b.fqn);
        for (const sub of this.index.subtypesOf(owner)) allowedContainers.add(sub.fqn);
      }
    }

    const hits: HighlightHit[] = [];
    const seen = new Set<number>();
    const scopeLocalsCache: ScopeLocalsCache = new Map();

    for (let i = 0; i < doc.tokens.length; i++) {
      const tok = doc.tokens[i];
      if (tok.start < scopeStart) continue;
      if (tok.start > scopeEnd) break;
      if (tok.kind === 'ident' && tok.text === targetName && !seen.has(tok.start)) {
        const prevTok = i > 0 ? doc.tokens[i - 1] : undefined;
        const nextTok = doc.tokens[i + 1];
        if (res.local) {
          // Never treat member accesses (`obj.name`), named arguments (`Foo(name: x)`), object-init props, or shadowed inner bindings as the same local
          if (prevTok && (prevTok.text === '.' || prevTok.text === '?.' || prevTok.text === '->' || prevTok.text === '::')) continue;
          if (nextTok?.text === ':' && prevTok?.text !== '?') continue;
          const curRes = this.resolve(doc, tok.start, scopeLocalsCache);
          if (curRes?.sym) continue;
          if (curRes?.local && curRes.local.span.start !== res.local.span.start) continue;
        } else if (res.sym) {
          const curRes = this.resolve(doc, tok.start, scopeLocalsCache);
          if (curRes?.local) continue;
          if (curRes?.sym && curRes.sym.fqn !== res.sym.fqn) {
            const isMatchingCtor = isTypeTarget && curRes.sym.kind === 'constructor' && curRes.sym.container === res.sym.fqn;
            if (!isMatchingCtor && (!res.sym.container || !curRes.sym.container || !allowedContainers.has(curRes.sym.container))) {
              continue;
            }
          }
        }
        seen.add(tok.start);
        const isWrite = nextTok !== undefined && (nextTok.text === '=' || nextTok.text === '++' || nextTok.text === '--' || (nextTok.text.endsWith('=') && nextTok.text !== '==' && nextTok.text !== '!=' && nextTok.text !== '<=' && nextTok.text !== '>='));
        hits.push({ span: { start: tok.start, end: tok.end }, write: isWrite });
      }
    }
    return hits;
  }

  /** Computes the allowed container family (base + subtype FQNs) for matching member references. */
  allowedContainersFor(target: Sym, allowedCache?: Map<string, Set<string>>): Set<string> | undefined {
    if (!target.container) return undefined;
    let allowed = allowedCache?.get(target.container);
    if (!allowed) {
      allowed = new Set<string>([target.container]);
      const owner = this.index.byFqnAll(target.container)[0];
      if (owner) {
        for (const b of this.index.lineage(owner)) allowed.add(b.fqn);
        for (const sub of this.index.subtypesOf(owner)) allowed.add(sub.fqn);
      }
      allowedCache?.set(target.container, allowed);
    }
    return allowed;
  }

  /** Scans a single parsed `Doc` for references to `target`, enabling bounded streaming without holding all ASTs in RAM. */
  referencesInDoc(
    target: Sym,
    d: Doc,
    includeDeclaration: boolean,
    allowedContainers?: ReadonlySet<string>,
    seen?: Set<string>,
    docTokenCache?: Map<Doc, Map<string, Token[]>>,
  ): LocationHit[] {
    const isTypeTarget = target.kind === 'class' || target.kind === 'struct' || target.kind === 'record'
      || target.kind === 'interface' || target.kind === 'enum' || target.kind === 'delegate';
    let tokensToScan: readonly Token[];
    let prefiltered = false;
    if (docTokenCache) {
      let tokMap = docTokenCache.get(d);
      if (!tokMap) {
        tokMap = new Map<string, Token[]>();
        for (const tok of d.tokens) {
          if (tok.kind === 'ident') {
            let bucket = tokMap.get(tok.text);
            if (!bucket) {
              bucket = [];
              tokMap.set(tok.text, bucket);
            }
            bucket.push(tok);
          }
        }
        docTokenCache.set(d, tokMap);
      }
      const bucket = tokMap.get(target.name);
      if (!bucket) return [];
      tokensToScan = bucket;
      prefiltered = true;
    } else {
      tokensToScan = d.tokens;
    }
    const hits: LocationHit[] = [];
    const scopeLocalsCache: ScopeLocalsCache = new Map();
    for (const tok of tokensToScan) {
      if (prefiltered || (tok.kind === 'ident' && tok.text === target.name)) {
        if (!includeDeclaration && d.uri === target.uri && tok.start === target.nameSpan.start) continue;
        const resolved = this.resolve(d, tok.start, scopeLocalsCache);
        if (resolved?.local) continue;
        if (resolved?.sym && resolved.sym.fqn !== target.fqn) {
          const isMatchingCtor = isTypeTarget && resolved.sym.kind === 'constructor' && resolved.sym.container === target.fqn;
          if (!isMatchingCtor && (!target.container || !resolved.sym.container || !allowedContainers?.has(resolved.sym.container))) {
            continue;
          }
        }
        const key = `${d.uri}:${tok.start}`;
        if (seen) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        hits.push({ uri: d.uri, span: { start: tok.start, end: tok.end } });
      }
    }
    return hits;
  }

  private referencesForSym(
    target: Sym,
    candidateDocs: (name: string) => Doc[],
    includeDeclaration: boolean,
    docTokenCache?: Map<Doc, Map<string, Token[]>>,
    allowedCache?: Map<string, Set<string>>,
  ): LocationHit[] {
    const allowedContainers = this.allowedContainersFor(target, allowedCache);
    const hits: LocationHit[] = [];
    const seen = new Set<string>();
    for (const d of candidateDocs(target.name)) {
      for (const h of this.referencesInDoc(target, d, includeDeclaration, allowedContainers, seen, docTokenCache)) {
        hits.push(h);
      }
    }
    return hits;
  }

  /** Resolves the rename target (local or workspace symbol) and validates `newName` before streaming candidates. */
  prepareRenameTarget(
    doc: Doc,
    offset: number,
    newName: string,
  ): { kind: 'local'; hits: LocationHit[] } | { kind: 'sym'; sym: Sym; allowedContainers?: Set<string> } | undefined {
    if (!/^@?[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || (!newName.startsWith('@') && KEYWORDS.has(newName))) return undefined;
    const res = this.resolve(doc, offset);
    if (!res) return undefined;
    if (res.sym && this.index.files.get(res.sym.uri)?.isStub) return undefined;
    if (res.local) {
      return { kind: 'local', hits: this.highlights(doc, offset).map((h) => ({ uri: doc.uri, span: h.span })) };
    }
    if (!res.sym) return undefined;
    const target = res.sym.kind === 'constructor' && res.sym.container
      ? (this.index.byFqnAll(res.sym.container)[0] ?? res.sym)
      : res.sym;
    return { kind: 'sym', sym: target, allowedContainers: this.allowedContainersFor(target) };
  }

  references(doc: Doc, offset: number, candidateDocs: (name: string) => Doc[], includeDeclaration = true): LocationHit[] {
    const res = this.resolve(doc, offset);
    if (!res) return [];
    if (res.local) {
      return this.highlights(doc, offset).map((h) => ({ uri: doc.uri, span: h.span }));
    }
    if (!res.sym) return [];
    return this.referencesForSym(res.sym, candidateDocs, includeDeclaration);
  }

  rename(doc: Doc, offset: number, newName: string, candidateDocs: (name: string) => Doc[]): Map<string, TextEdit[]> {
    const edits = new Map<string, TextEdit[]>();
    if (!/^@?[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || (!newName.startsWith('@') && KEYWORDS.has(newName))) return edits;
    const res = this.resolve(doc, offset);
    if (!res) return edits;
    if (res.sym && this.index.files.get(res.sym.uri)?.isStub) return edits;
    let refs: LocationHit[];
    if (res.local) {
      refs = this.highlights(doc, offset).map((h) => ({ uri: doc.uri, span: h.span }));
    } else if (res.sym?.kind === 'constructor' && res.sym.container) {
      // Renaming a C# constructor must rename the enclosing type + all constructors together
      const owner = this.index.byFqnAll(res.sym.container)[0];
      refs = this.referencesForSym(owner ?? res.sym, candidateDocs, true);
    } else if (res.sym) {
      refs = this.referencesForSym(res.sym, candidateDocs, true);
    } else {
      return edits;
    }
    for (const hit of refs) {
      const list = edits.get(hit.uri) ?? [];
      list.push({ span: hit.span, newText: newName });
      edits.set(hit.uri, list);
    }
    return edits;
  }

  workspaceSymbols(query: string): Sym[] {
    const LIMIT = 200;
    const COMPACT_AT = 1000;
    const q = query.trim().toLowerCase();
    const scored: { sym: Sym; score: number }[] = [];
    let cutoff: { sym: Sym; score: number } | undefined;
    const cmp = (a: { sym: Sym; score: number }, b: { sym: Sym; score: number }): number =>
      b.score - a.score
      || a.sym.name.length - b.sym.name.length
      || (a.sym.name < b.sym.name ? -1 : a.sym.name > b.sym.name ? 1 : 0);
    const isTypeKind = (k: SymKind) =>
      k === 'class' || k === 'struct' || k === 'interface' || k === 'enum' || k === 'record' || k === 'delegate';
    const scoreSym = (sym: Sym): number => {
      if (!q) return isTypeKind(sym.kind) ? 2 : 1;
      const name = sym.name.toLowerCase();
      let s = 0;
      if (name === q) s = 100;
      else if (name.startsWith(q)) s = 70;
      else if (name.includes(q)) s = 45;
      else if (fuzzyMatch(q, sym.name)) s = 25;
      else if (sym.fqn.toLowerCase().includes(q)) s = 20;
      else if (fuzzyMatch(q, sym.fqn)) s = 10;
      if (s === 0) return 0;
      if (isTypeKind(sym.kind)) s += 15;
      return s;
    };
    const visit = (sym: Sym): void => {
      const sc = scoreSym(sym);
      if (sc > 0) {
        const dominated = cutoff !== undefined && (
          sc < cutoff.score
          || (sc === cutoff.score && (
            sym.name.length > cutoff.sym.name.length
            || (sym.name.length === cutoff.sym.name.length && sym.name >= cutoff.sym.name)
          ))
        );
        if (!dominated) {
          scored.push({ sym, score: sc });
          if (scored.length >= COMPACT_AT) {
            scored.sort(cmp);
            scored.length = LIMIT;
            cutoff = scored[LIMIT - 1];
          }
        }
      }
      if (sym.members) {
        for (const m of sym.members) visit(m);
      }
    };
    for (const file of this.index.files.values()) {
      if (file.isStub) continue;
      for (const s of file.symbols) visit(s);
      if (!q && scored.length >= LIMIT) break;
    }
    scored.sort(cmp);
    return scored.slice(0, LIMIT).map((e) => e.sym);
  }

  semanticTokens(doc: Doc, range?: Span): SemanticTokenEntry[] {
    const out: SemanticTokenEntry[] = [];
    const add = (span: Span, typeIdx: number, mods = 0) => {
      if (span.end <= span.start || span.start < 0 || span.end > doc.src.length) return;
      if (range && (span.end < range.start || span.start > range.end)) return;
      if (doc.src.slice(span.start, span.end).includes('\n')) return;
      out.push({ start: span.start, length: span.end - span.start, type: typeIdx, modifiers: mods });
    };

    const modBits = (mods: readonly string[], isDecl: boolean, deprecated?: boolean, isStub?: boolean): number => {
      let b = isDecl ? 1 : 0;
      if (mods.includes('static')) b |= 2;
      if (mods.includes('readonly') || mods.includes('const')) b |= 4;
      if (deprecated) b |= 8;
      if (mods.includes('abstract')) b |= 16;
      if (isStub) b |= 32;
      return b;
    };

    const typeKindIdx = (k: SymKind): number => {
      if (k === 'namespace') return 0;
      if (k === 'class' || k === 'record' || k === 'delegate') return 1;
      if (k === 'struct') return 2;
      if (k === 'interface') return 3;
      if (k === 'enum') return 4;
      if (k === 'enumMember') return 5;
      if (k === 'method' || k === 'constructor') return 7;
      if (k === 'property') return 8;
      if (k === 'event') return 11;
      return 9;
    };

    walk(doc.ast, (n) => {
      if (range && (n.end < range.start || n.start > range.end)) return false;
      if (n.kind === 'Namespace') {
        add(n.nameSpan, 0, 1);
      } else if (n.kind === 'Type') {
        const idx = n.typeKind === 'interface' ? 3 : n.typeKind === 'struct' || n.typeKind === 'record struct' ? 2 : n.typeKind === 'enum' ? 4 : 1;
        add(n.nameSpan, idx, modBits(n.modifiers, true));
        for (const tp of n.typeParams) add(tp, 6, 1);
      } else if (n.kind === 'Method') {
        add(n.nameSpan, 7, modBits(n.modifiers, true));
        for (const tp of n.typeParams) add(tp, 6, 1);
      } else if (n.kind === 'Property') {
        add(n.nameSpan, 8, modBits(n.modifiers, true));
      } else if (n.kind === 'Field') {
        add(n.nameSpan, 9, modBits(n.modifiers, true));
      } else if (n.kind === 'Event') {
        add(n.nameSpan, 11, modBits(n.modifiers, true));
      } else if (n.kind === 'EnumMember') {
        add(n.nameSpan, 5, 1 | 2 | 4);
      } else if (n.kind === 'Param') {
        add(n.nameSpan, 10, 1);
      } else if (n.kind === 'LocalVarDecl') {
        add(n.nameSpan, 9, 1);
      } else if (n.kind === 'New' && n.type && n.typeSpan) {
        const sym = this.index.resolveType(clrNameOf(baseTypeName(n.type)), doc.info);
        if (sym) {
          // Highlight only the trailing type identifier segment before `<`, `[`, or `?`
          const raw = doc.src.slice(n.typeSpan.start, n.typeSpan.end);
          const cut = raw.search(/[<[?]/);
          const basePart = cut > 0 ? raw.slice(0, cut) : raw;
          const lastSep = Math.max(basePart.lastIndexOf('.'), basePart.lastIndexOf(':'));
          const segStart = lastSep >= 0 ? n.typeSpan.start + lastSep + 1 : n.typeSpan.start;
          const segEnd = n.typeSpan.start + basePart.length;
          add({ start: segStart, end: segEnd }, typeKindIdx(sym.kind), modBits(sym.modifiers, false, sym.deprecated, this.index.files.get(sym.uri)?.isStub));
        }
      }
    });

    out.sort((a, b) => a.start - b.start);
    // Guarantee strictly non-overlapping sorted semantic tokens for VS Code's SemanticTokensBuilder
    const nonOverlapping: SemanticTokenEntry[] = [];
    let prevEnd = -1;
    for (const entry of out) {
      if (entry.start < prevEnd) continue;
      nonOverlapping.push(entry);
      prevEnd = entry.start + entry.length;
    }
    return nonOverlapping;
  }

  inlayHints(doc: Doc, opts: InlayOptions, range?: Span): InlayHintEntry[] {
    const hints: InlayHintEntry[] = [];
    const inRange = (off: number) => !range || (off >= range.start && off <= range.end);
    // Hierarchical scope cache prevents quadratic local walks on large methods and nested blocks.
    const scopeLocalsCache: ScopeLocalsCache = new Map();
    const getScope = (off: number) => {
      const ctx = this.enclosingContext(doc, off);
      return { ctx, locals: this.localsAt(doc, off, scopeLocalsCache, ctx) };
    };

    walk(doc.ast, (n) => {
      if (hints.length >= MAX_INLAY_HINTS) return false;
      if (range && (n.end < range.start || n.start > range.end)) return false;
      if (opts.varTypes && n.kind === 'LocalVar' && n.type === 'var' && n.typeSpan && inRange(n.typeSpan.end)) {
        const d = n.decls[0];
        if (d?.initializer) {
          const { ctx, locals } = getScope(d.start);
          const ty = this.inferExprType(doc, d.initializer, locals, ctx.type, ctx.ns);
          if (ty && ty !== 'var') {
            hints.push({ offset: d.nameSpan.end, label: `: ${ty}`, kind: 'type' });
          }
        }
      }
      if (hints.length >= MAX_INLAY_HINTS) return false;
      if (opts.varTypes && n.kind === 'ForEach' && n.type === 'var' && inRange(n.varSpan.end)) {
        const { ctx, locals } = getScope(n.start);
        const elemTy = elementTypeOf(this.inferExprType(doc, n.iterable, locals, ctx.type, ctx.ns));
        if (elemTy && elemTy !== 'var') {
          hints.push({ offset: n.varSpan.end, label: `: ${elemTy}`, kind: 'type' });
        }
      }
      if (hints.length >= MAX_INLAY_HINTS) return false;
      if (opts.returnTypes && n.kind === 'Lambda' && n.body.kind !== 'Block' && inRange(n.start)) {
        const { ctx: lamCtx, locals } = getScope(n.body.start);
        const retTy = this.inferExprType(doc, n.body, locals, lamCtx.type, lamCtx.ns);
        if (retTy) {
          const arrowIdx = doc.src.indexOf('=>', n.start);
          if (arrowIdx >= n.start && arrowIdx < n.body.start) {
            hints.push({ offset: arrowIdx, label: `: ${retTy} `, kind: 'type' });
          }
        }
      }
      if (hints.length >= MAX_INLAY_HINTS) return false;
      if (opts.parameterNames !== 'none' && n.kind === 'Call' && n.args.length > 0 && inRange(n.start)) {
        const { ctx, locals } = getScope(n.start);
        const callees = this.resolveCallees(doc, n, locals, ctx.type, ctx.ns);
        const sym = selectOverload(callees, n.args.length, n.typeArgs);
        const ps = sym ? effectiveParams(sym) : undefined;
        if (ps && ps.length > 0) {
          for (let i = 0; i < Math.min(n.args.length, ps.length); i++) {
            if (hints.length >= MAX_INLAY_HINTS) break;
            const arg = n.args[i];
            if (arg.name) break;
            const isLiteralLike = arg.expr.kind === 'Literal'
              || arg.expr.kind === 'Default'
              || (arg.expr.kind === 'Unary' && arg.expr.operand.kind === 'Literal');
            if (opts.parameterNames === 'literals' && !isLiteralLike) continue;
            if (arg.expr.kind === 'Ident' && arg.expr.name.toLowerCase() === ps[i].name.toLowerCase()) continue;
            hints.push({
              offset: arg.start,
              label: `${ps[i].name}:`,
              kind: 'parameter',
              insertText: `${ps[i].name}: `,
            });
          }
        }
      }
    });

    return hints;
  }

  codeLenses(doc: Doc, opts: CodeLensOptions, candidateDocs: (name: string) => Doc[]): CodeLensEntry[] {
    const lenses: CodeLensEntry[] = [];
    const docTokenCache = new Map<Doc, Map<string, Token[]>>();
    const allowedCache = new Map<string, Set<string>>();
    const emitFor = (sym: Sym) => {
      if (opts.references && (sym.kind === 'class' || sym.kind === 'struct' || sym.kind === 'interface' || sym.kind === 'record' || sym.kind === 'method' || sym.kind === 'property')) {
        const refs = this.referencesForSym(sym, candidateDocs, false, docTokenCache, allowedCache);
        lenses.push({
          span: sym.nameSpan,
          kind: 'references',
          title: refs.length === 1 ? '1 reference' : `${refs.length} references`,
          locations: refs,
        });
      }
      if (opts.implementations && (sym.kind === 'interface' || sym.modifiers.includes('abstract') || sym.modifiers.includes('virtual'))) {
        const impls = this.implementationsForSym(sym);
        if (impls.length > 0) {
          lenses.push({
            span: sym.nameSpan,
            kind: 'implementations',
            title: impls.length === 1 ? '1 implementation' : `${impls.length} implementations`,
            locations: impls,
          });
        }
      }
      if (opts.overrides && sym.modifiers.includes('override')) {
        const decls = this.declarationForSym(sym);
        if (decls.length > 0) {
          lenses.push({
            span: sym.nameSpan,
            kind: 'override',
            title: 'overrides base member',
            target: decls[0],
          });
        }
      }
    };

    const visitSym = (s: Sym): void => {
      emitFor(s);
      for (const m of s.members ?? []) {
        if (m.kind === 'class' || m.kind === 'struct' || m.kind === 'interface' || m.kind === 'record') {
          visitSym(m);
        } else if (m.kind === 'method' || m.kind === 'property') {
          emitFor(m);
        }
      }
    };
    for (const s of doc.info.symbols) visitSym(s);
    return lenses;
  }

  qualifiedName(doc: Doc, offset: number): string | undefined {
    const res = this.resolve(doc, offset);
    return res?.sym?.fqn ?? res?.local?.name;
  }

  private mapSymKind(k: SymKind): CompletionEntry['kind'] {
    if (k === 'record' || k === 'delegate' || k === 'class') return 'class';
    if (k === 'constructor') return 'method';
    return k;
  }
}

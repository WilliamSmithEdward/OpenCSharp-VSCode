/**
 * C# AST node definitions and generic, non-quadratic walkers (`eachChild`, `children`, `walk`, `pathAt`).
 */
export interface Span {
  start: number;
  end: number;
}

export interface ParseError {
  message: string;
  start: number;
  end: number;
}

export interface NameNode extends Span {
  kind: 'Name';
  text: string;
}

export interface AttributeNode extends Span {
  kind: 'Attribute';
  name: string;
  nameSpan: Span;
  args: Expr[];
  target?: string;
}

export interface TypeParamNode extends Span {
  kind: 'TypeParam';
  name: string;
  variance?: 'in' | 'out';
  constraints: string[];
}

export interface ParamNode extends Span {
  kind: 'Param';
  name: string;
  nameSpan: Span;
  type?: string;
  typeSpan?: Span;
  defaultValue?: Expr;
  modifiers: string[]; // ref, out, in, params, this, scoped
  attributes: AttributeNode[];
}

export type Decl =
  | UsingDecl
  | NamespaceDecl
  | TypeDecl
  | MethodDecl
  | ConstructorDecl
  | PropertyDecl
  | FieldDecl
  | EventDecl
  | DelegateDecl
  | EnumMemberDecl;

export interface UsingDecl extends Span {
  kind: 'Using';
  target: string;
  targetSpan: Span;
  alias?: string;
  aliasSpan?: Span;
  isGlobal: boolean;
  isStatic: boolean;
}

export interface NamespaceDecl extends Span {
  kind: 'Namespace';
  name: string;
  nameSpan: Span;
  fileScoped: boolean;
  usings: UsingDecl[];
  members: Decl[];
}

export type TypeKind = 'class' | 'struct' | 'interface' | 'enum' | 'record' | 'record struct' | 'record class';

export interface TypeDecl extends Span {
  kind: 'Type';
  typeKind: TypeKind;
  name: string;
  nameSpan: Span;
  modifiers: string[];
  attributes: AttributeNode[];
  typeParams: TypeParamNode[];
  primaryParams?: ParamNode[];
  bases: { name: string; span: Span }[];
  members: Decl[];
  bodySpan?: Span;
}

export interface MethodDecl extends Span {
  kind: 'Method';
  name: string;
  nameSpan: Span;
  returnType: string;
  returnTypeSpan?: Span;
  modifiers: string[];
  attributes: AttributeNode[];
  typeParams: TypeParamNode[];
  params: ParamNode[];
  body?: BlockStmt;
  exprBody?: Expr;
  isOperator?: boolean;
}

export interface ConstructorDecl extends Span {
  kind: 'Constructor';
  name: string;
  nameSpan: Span;
  modifiers: string[];
  attributes: AttributeNode[];
  params: ParamNode[];
  body?: BlockStmt;
  exprBody?: Expr;
}

export interface PropertyDecl extends Span {
  kind: 'Property';
  name: string;
  nameSpan: Span;
  type: string;
  typeSpan?: Span;
  modifiers: string[];
  attributes: AttributeNode[];
  hasGet: boolean;
  hasSet: boolean;
  hasInit: boolean;
  body?: BlockStmt;
  exprBody?: Expr;
  initializer?: Expr;
  isIndexer?: boolean;
  params?: ParamNode[];
  extensionTarget?: string;
}

export interface FieldDecl extends Span {
  kind: 'Field';
  name: string;
  nameSpan: Span;
  type: string;
  typeSpan?: Span;
  modifiers: string[];
  attributes: AttributeNode[];
  initializer?: Expr;
  isConst: boolean;
}

export interface EventDecl extends Span {
  kind: 'Event';
  name: string;
  nameSpan: Span;
  type: string;
  typeSpan?: Span;
  modifiers: string[];
  attributes: AttributeNode[];
}

export interface DelegateDecl extends Span {
  kind: 'Delegate';
  name: string;
  nameSpan: Span;
  returnType: string;
  modifiers: string[];
  attributes: AttributeNode[];
  typeParams: TypeParamNode[];
  params: ParamNode[];
}

export interface EnumMemberDecl extends Span {
  kind: 'EnumMember';
  name: string;
  nameSpan: Span;
  attributes: AttributeNode[];
  value?: Expr;
}

export type Stmt = (
  | BlockStmt
  | LocalVarStmt
  | ExprStmt
  | ReturnStmt
  | ThrowStmt
  | IfStmt
  | SwitchStmt
  | ForStmt
  | ForEachStmt
  | WhileStmt
  | DoStmt
  | TryStmt
  | UsingStmt
  | LockStmt
  | BreakStmt
  | ContinueStmt
  | YieldStmt
  | LocalFuncStmt
  | EmptyStmt
) & { labeled?: boolean };

export interface BlockStmt extends Span {
  kind: 'Block';
  stmts: Stmt[];
}

export interface LocalVarDecl extends Span {
  kind: 'LocalVarDecl';
  name: string;
  nameSpan: Span;
  initializer?: Expr;
}

export interface LocalVarStmt extends Span {
  kind: 'LocalVar';
  type: string;
  typeSpan?: Span;
  isConst: boolean;
  isUsing: boolean;
  decls: LocalVarDecl[];
}

export interface ExprStmt extends Span {
  kind: 'ExprStmt';
  expr: Expr;
}

export interface ReturnStmt extends Span {
  kind: 'Return';
  expr?: Expr;
}

export interface ThrowStmt extends Span {
  kind: 'Throw';
  expr?: Expr;
}

export interface IfStmt extends Span {
  kind: 'If';
  cond: Expr;
  thenBranch: Stmt;
  elseBranch?: Stmt;
}

export interface SwitchSection extends Span {
  kind: 'SwitchSection';
  labels: (Expr | null)[]; // null = default
  hasWhen?: boolean;
  stmts: Stmt[];
}

export interface SwitchStmt extends Span {
  kind: 'Switch';
  expr: Expr;
  sections: SwitchSection[];
}

export interface ForStmt extends Span {
  kind: 'For';
  init?: Stmt;
  cond?: Expr;
  iter: Expr[];
  body: Stmt;
}

export interface ForEachStmt extends Span {
  kind: 'ForEach';
  type: string;
  varName: string;
  varSpan: Span;
  iterable: Expr;
  body: Stmt;
  isAwait: boolean;
}

export interface WhileStmt extends Span {
  kind: 'While';
  cond: Expr;
  body: Stmt;
}

export interface DoStmt extends Span {
  kind: 'Do';
  body: Stmt;
  cond: Expr;
}

export interface CatchClause extends Span {
  kind: 'Catch';
  type?: string;
  typeSpan?: Span;
  name?: string;
  nameSpan?: Span;
  when?: Expr;
  body: BlockStmt;
}

export interface TryStmt extends Span {
  kind: 'Try';
  body: BlockStmt;
  catches: CatchClause[];
  finallyBlock?: BlockStmt;
}

export interface UsingStmt extends Span {
  kind: 'UsingStmt';
  resource?: Stmt | Expr;
  body: Stmt;
}

export interface LockStmt extends Span {
  kind: 'Lock';
  expr: Expr;
  body: Stmt;
}

export interface BreakStmt extends Span {
  kind: 'Break';
}

export interface ContinueStmt extends Span {
  kind: 'Continue';
}

export interface YieldStmt extends Span {
  kind: 'Yield';
  isBreak: boolean;
  expr?: Expr;
}

export interface LocalFuncStmt extends Span {
  kind: 'LocalFunc';
  name: string;
  nameSpan: Span;
  returnType: string;
  modifiers: string[];
  params: ParamNode[];
  body?: BlockStmt;
  exprBody?: Expr;
}

export interface EmptyStmt extends Span {
  kind: 'Empty';
}

export interface ArgNode extends Span {
  kind: 'Arg';
  name?: string;
  nameSpan?: Span;
  modifier?: string; // ref, out, in
  declType?: string; // for inline `out var x` or `out User x`
  expr: Expr;
}

export type Expr =
  | IdentExpr
  | LiteralExpr
  | MemberExpr
  | CallExpr
  | NewExpr
  | IndexExpr
  | BinaryExpr
  | UnaryExpr
  | AssignExpr
  | TernaryExpr
  | LambdaExpr
  | AwaitExpr
  | CastExpr
  | IsExpr
  | AsExpr
  | SwitchExpr
  | CollectionExpr
  | TupleExpr
  | NameOfExpr
  | TypeOfExpr
  | DefaultExpr
  | ThrowExpr
  | QueryExpr;

export interface IdentExpr extends Span {
  kind: 'Ident';
  name: string;
}

export interface LiteralExpr extends Span {
  kind: 'Literal';
  litKind: 'number' | 'string' | 'char' | 'bool' | 'null';
  raw: string;
}

export interface MemberExpr extends Span {
  kind: 'Member';
  object: Expr;
  member: string;
  memberSpan: Span;
  nullConditional: boolean;
}

export interface CallExpr extends Span {
  kind: 'Call';
  callee: Expr;
  typeArgs?: string[];
  args: ArgNode[];
}

export interface NewExpr extends Span {
  kind: 'New';
  type?: string; // undefined for target-typed `new()` or anonymous `new { ... }`
  typeSpan?: Span;
  isAnonymous?: boolean;
  args: ArgNode[];
  initializer?: Expr[];
}

export interface IndexExpr extends Span {
  kind: 'Index';
  object: Expr;
  args: ArgNode[];
  nullConditional: boolean;
}

export interface BinaryExpr extends Span {
  kind: 'Binary';
  op: string;
  left: Expr;
  right: Expr;
}

export interface UnaryExpr extends Span {
  kind: 'Unary';
  op: string;
  operand: Expr;
  prefix: boolean;
}

export interface AssignExpr extends Span {
  kind: 'Assign';
  op: string;
  left: Expr;
  right: Expr;
}

export interface TernaryExpr extends Span {
  kind: 'Ternary';
  cond: Expr;
  whenTrue: Expr;
  whenFalse: Expr;
}

export interface LambdaExpr extends Span {
  kind: 'Lambda';
  isAsync: boolean;
  params: ParamNode[];
  body: BlockStmt | Expr;
}

export interface AwaitExpr extends Span {
  kind: 'Await';
  expr: Expr;
}

export interface CastExpr extends Span {
  kind: 'Cast';
  type: string;
  expr: Expr;
}

export interface IsExpr extends Span {
  kind: 'Is';
  expr: Expr;
  patternType?: string;
  varName?: string;
  varSpan?: Span;
}

export interface AsExpr extends Span {
  kind: 'As';
  expr: Expr;
  type: string;
}

export interface SwitchArm extends Span {
  kind: 'SwitchArm';
  pattern?: Expr;
  patternType?: string;
  varName?: string;
  varSpan?: Span;
  when?: Expr;
  result: Expr;
}

export interface SwitchExpr extends Span {
  kind: 'SwitchExpr';
  expr: Expr;
  arms: SwitchArm[];
}

export interface CollectionExpr extends Span {
  kind: 'Collection';
  elements: Expr[];
  isBracket?: boolean; // true for C# 12 `[...]` collection expressions; false/undefined for `{...}` array initializers
}

export interface TupleExpr extends Span {
  kind: 'Tuple';
  elements: { name?: string; expr: Expr }[];
}

export interface NameOfExpr extends Span {
  kind: 'NameOf';
  target: Expr;
}

export interface TypeOfExpr extends Span {
  kind: 'TypeOf';
  type: string;
  isSizeOf?: boolean;
}

export interface DefaultExpr extends Span {
  kind: 'Default';
  type?: string;
}

export interface ThrowExpr extends Span {
  kind: 'ThrowExpr';
  expr: Expr;
}

export interface QueryExpr extends Span {
  kind: 'Query';
  rangeVar: string;
  rangeVarSpan: Span;
  source: Expr;
  clauses: Expr[];
}

export interface CompilationUnit extends Span {
  kind: 'CompilationUnit';
  usings: UsingDecl[];
  attributes: AttributeNode[];
  members: Decl[];
  topLevelStmts: Stmt[];
}

export type Node =
  | CompilationUnit
  | Decl
  | Stmt
  | Expr
  | AttributeNode
  | TypeParamNode
  | ParamNode
  | LocalVarDecl
  | SwitchSection
  | CatchClause
  | ArgNode
  | SwitchArm;

/** Visits every direct AST child of `node` in source order. */
export function eachChild(node: Node, visit: (child: Node) => void): void {
  switch (node.kind) {
    case 'CompilationUnit':
      for (const u of node.usings) visit(u);
      for (const a of node.attributes) visit(a);
      for (const m of node.members) visit(m);
      for (const s of node.topLevelStmts) visit(s);
      break;
    case 'Namespace':
      for (const u of node.usings) visit(u);
      for (const m of node.members) visit(m);
      break;
    case 'Type':
      for (const a of node.attributes) visit(a);
      for (const tp of node.typeParams) visit(tp);
      if (node.primaryParams) for (const p of node.primaryParams) visit(p);
      for (const m of node.members) visit(m);
      break;
    case 'Method':
      for (const a of node.attributes) visit(a);
      for (const tp of node.typeParams) visit(tp);
      for (const p of node.params) visit(p);
      if (node.body) visit(node.body);
      if (node.exprBody) visit(node.exprBody);
      break;
    case 'Constructor':
      for (const a of node.attributes) visit(a);
      for (const p of node.params) visit(p);
      if (node.body) visit(node.body);
      if (node.exprBody) visit(node.exprBody);
      break;
    case 'Property':
      for (const a of node.attributes) visit(a);
      if (node.params) for (const p of node.params) visit(p);
      if (node.body) visit(node.body);
      if (node.exprBody) visit(node.exprBody);
      if (node.initializer) visit(node.initializer);
      break;
    case 'Field':
      for (const a of node.attributes) visit(a);
      if (node.initializer) visit(node.initializer);
      break;
    case 'Event':
      for (const a of node.attributes) visit(a);
      break;
    case 'Delegate':
      for (const a of node.attributes) visit(a);
      for (const tp of node.typeParams) visit(tp);
      for (const p of node.params) visit(p);
      break;
    case 'EnumMember':
      for (const a of node.attributes) visit(a);
      if (node.value) visit(node.value);
      break;
    case 'Attribute':
      for (const arg of node.args) visit(arg);
      break;
    case 'Param':
      for (const a of node.attributes) visit(a);
      if (node.defaultValue) visit(node.defaultValue);
      break;
    case 'Block':
      for (const s of node.stmts) visit(s);
      break;
    case 'LocalVar':
      for (const d of node.decls) visit(d);
      break;
    case 'LocalVarDecl':
      if (node.initializer) visit(node.initializer);
      break;
    case 'ExprStmt':
      visit(node.expr);
      break;
    case 'Return':
    case 'Throw':
    case 'Yield':
      if (node.expr) visit(node.expr);
      break;
    case 'If':
      visit(node.cond);
      visit(node.thenBranch);
      if (node.elseBranch) visit(node.elseBranch);
      break;
    case 'Switch':
      visit(node.expr);
      for (const s of node.sections) visit(s);
      break;
    case 'SwitchSection':
      for (const l of node.labels) if (l) visit(l);
      for (const s of node.stmts) visit(s);
      break;
    case 'For':
      if (node.init) visit(node.init);
      if (node.cond) visit(node.cond);
      for (const it of node.iter) visit(it);
      visit(node.body);
      break;
    case 'ForEach':
      visit(node.iterable);
      visit(node.body);
      break;
    case 'While':
      visit(node.cond);
      visit(node.body);
      break;
    case 'Do':
      visit(node.body);
      visit(node.cond);
      break;
    case 'Try':
      visit(node.body);
      for (const c of node.catches) visit(c);
      if (node.finallyBlock) visit(node.finallyBlock);
      break;
    case 'Catch':
      if (node.when) visit(node.when);
      visit(node.body);
      break;
    case 'UsingStmt':
      if (node.resource) visit(node.resource);
      visit(node.body);
      break;
    case 'Lock':
      visit(node.expr);
      visit(node.body);
      break;
    case 'LocalFunc':
      for (const p of node.params) visit(p);
      if (node.body) visit(node.body);
      if (node.exprBody) visit(node.exprBody);
      break;
    case 'Member':
      visit(node.object);
      break;
    case 'Call':
      visit(node.callee);
      for (const a of node.args) visit(a);
      break;
    case 'New':
      for (const a of node.args) visit(a);
      if (node.initializer) for (const e of node.initializer) visit(e);
      break;
    case 'Index':
      visit(node.object);
      for (const a of node.args) visit(a);
      break;
    case 'Arg':
      visit(node.expr);
      break;
    case 'Binary':
    case 'Assign':
      visit(node.left);
      visit(node.right);
      break;
    case 'Unary':
      visit(node.operand);
      break;
    case 'Ternary':
      visit(node.cond);
      visit(node.whenTrue);
      visit(node.whenFalse);
      break;
    case 'Lambda':
      for (const p of node.params) visit(p);
      visit(node.body);
      break;
    case 'Await':
    case 'Cast':
    case 'Is':
    case 'As':
    case 'ThrowExpr':
      visit(node.expr);
      break;
    case 'SwitchExpr':
      visit(node.expr);
      for (const arm of node.arms) visit(arm);
      break;
    case 'SwitchArm':
      if (node.pattern) visit(node.pattern);
      if (node.when) visit(node.when);
      visit(node.result);
      break;
    case 'Collection':
      for (const e of node.elements) visit(e);
      break;
    case 'Tuple':
      for (const el of node.elements) visit(el.expr);
      break;
    case 'NameOf':
      visit(node.target);
      break;
    case 'Query':
      visit(node.source);
      for (const c of node.clauses) visit(c);
      break;
    default:
      break;
  }
}

export function children(node: Node): Node[] {
  const out: Node[] = [];
  eachChild(node, (c) => out.push(c));
  return out;
}

export function walk(root: Node, fn: (node: Node) => boolean | void): void {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (fn(cur) === false) continue;
    const kids = children(cur);
    for (let i = kids.length - 1; i >= 0; i--) {
      stack.push(kids[i]);
    }
  }
}

const pathKidsCache = new WeakMap<Node, { kids: Node[]; sorted: boolean }>();

function cachedPathKids(node: Node): { kids: Node[]; sorted: boolean } {
  let entry = pathKidsCache.get(node);
  if (entry) return entry;
  const kids = children(node);
  let sorted = true;
  for (let i = 1; i < kids.length; i++) {
    if (kids[i].start < kids[i - 1].end) {
      sorted = false;
      break;
    }
  }
  entry = { kids, sorted };
  if (kids.length > 16) pathKidsCache.set(node, entry);
  return entry;
}

/**
 * Returns the chain of AST nodes from `root` to the tightest node covering `offset`.
 * Uses cached sorted child lists and binary search so repeated lookups stay O(log N) on huge files.
 */
export function pathAt(root: Node, offset: number): Node[] {
  const path: Node[] = [];
  let cur: Node | undefined = root;
  while (cur) {
    path.push(cur);
    let next: Node | undefined;
    const k = cur.kind;
    if (
      k === 'CompilationUnit' || k === 'Namespace' || k === 'Type' || k === 'Block'
      || k === 'Switch' || k === 'SwitchSection' || k === 'SwitchExpr' || k === 'Collection'
      || k === 'New' || k === 'Call'
    ) {
      const { kids, sorted } = cachedPathKids(cur);
      if (kids.length === 0) break;
      if (kids.length > 16 && sorted) {
        let lo = 0;
        let hi = kids.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const c = kids[mid];
          if (offset < c.start) hi = mid - 1;
          else if (offset > c.end) lo = mid + 1;
          else { next = c; break; }
        }
      } else {
        for (const c of kids) {
          if (offset >= c.start && offset <= c.end) {
            next = c;
            break;
          }
        }
      }
    } else {
      eachChild(cur, (c) => {
        if (!next && offset >= c.start && offset <= c.end) next = c;
      });
    }
    cur = next;
  }
  return path;
}

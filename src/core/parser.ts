/**
 * Tolerant, depth-guarded recursive-descent parser for C# 8 through C# 14.
 * Zero third-party dependencies; never throws or hangs on arbitrary input.
 */
import type {
  ArgNode, AttributeNode, BlockStmt, CatchClause, CompilationUnit, ConstructorDecl,
  Decl, DelegateDecl, Expr, FieldDecl, LocalVarDecl,
  MethodDecl, NamespaceDecl, ParamNode, ParseError, PropertyDecl, Span, Stmt,
  SwitchArm, SwitchSection, TypeDecl, TypeKind, TypeParamNode, UsingDecl,
} from './ast';
import { lex, PRIMITIVE_TYPES, type Comment, type Token } from './lexer';

export interface ParseResult {
  ast: CompilationUnit;
  tokens: Token[];
  comments: Comment[];
  errors: ParseError[];
}

const MAX_DEPTH = 200;

const MODIFIERS = new Set([
  'public', 'private', 'protected', 'internal', 'static', 'readonly', 'volatile',
  'virtual', 'override', 'abstract', 'sealed', 'extern', 'unsafe', 'async',
  'partial', 'new', 'ref', 'required', 'file', 'scoped', 'const', 'fixed',
]);

const PARAM_MODIFIERS = new Set(['ref', 'out', 'in', 'params', 'this', 'scoped', 'readonly']);

const ASSIGN_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '??=',
]);

const IS_NULLABLE_FOLLOW = new Set([';', ',', ')', ']', '}', '&&', '||', '==', '!=', 'and', 'or', '=>', '??', ':']);

export function parse(src: string, defines?: ReadonlySet<string>): ParseResult {
  const { tokens, comments } = lex(src, defines);
  const errors: ParseError[] = [];
  let pos = 0;
  let depth = 0;
  let specLimit = -1;

  const peek = (offset = 0): Token => tokens[Math.min(pos + offset, tokens.length - 1)];
  const atEnd = (): boolean => peek().kind === 'eof';
  const is = (text: string, offset = 0): boolean => {
    const t = peek(offset);
    return t.text === text && t.kind !== 'eof' && !t.verbatim;
  };
  const next = (): Token => {
    const t = peek();
    if (pos < tokens.length - 1) pos++;
    return t;
  };
  const err = (message: string, tok: Token = peek()): void => {
    if (errors.length < 128) {
      errors.push({ message, start: tok.start, end: Math.max(tok.end, tok.start + 1) });
    }
  };
  const expect = (text: string): Token => {
    if (is(text)) return next();
    err(`Expected '${text}'`);
    return peek();
  };
  const eat = (text: string): boolean => {
    if (is(text)) { next(); return true; }
    return false;
  };

  function enter<T>(fallback: T, fn: () => T): T {
    if (depth >= MAX_DEPTH) return fallback;
    depth++;
    try {
      return fn();
    } finally {
      depth--;
    }
  }

  function skipBalanced(open: string, close: string): void {
    if (!eat(open) && !(open === '[' && eat('?['))) return;
    let level = 1;
    while (!atEnd() && level > 0) {
      if (is(open) || (open === '[' && is('?['))) level++;
      else if (is(close)) level--;
      next();
    }
  }

  function isKeywordAfterBalancedParen(kw: string): boolean {
    if (!is('(')) return false;
    let i = 1;
    let level = 1;
    while (pos + i < tokens.length - 1 && level > 0 && i < 128) {
      const txt = peek(i).text;
      if (txt === '(') level++;
      else if (txt === ')') level--;
      i++;
    }
    return level === 0 && is(kw, i);
  }

  function looksLikeUnionDecl(): boolean {
    return is('union') && peek(1).kind === 'ident' && (is('(', 2) || is('<', 2) || is('{', 2) || is(':', 2) || is(';', 2));
  }

  function isIdentLike(tok: Token): boolean {
    return tok.kind === 'ident' || (tok.kind === 'keyword' && PRIMITIVE_TYPES.has(tok.text));
  }

  function parseAttributes(): AttributeNode[] {
    const attrs: AttributeNode[] = [];
    while (is('[')) {
      const open = next();
      let target: string | undefined;
      if (peek().kind === 'ident' || peek().kind === 'keyword') {
        if (is(':', 1)) {
          target = next().text;
          next(); // :
        }
      }
      while (!atEnd() && !is(']')) {
        const start = peek().start;
        const nameStart = peek().start;
        let name = '';
        if (peek().kind === 'ident' || peek().kind === 'keyword') {
          name = next().text;
          if (eat('::') && (peek().kind === 'ident' || peek().kind === 'keyword')) {
            name += '::' + next().text;
          }
          while (true) {
            if (is('<') && looksLikeTypeArgList()) {
              parseTypeArgListText();
            }
            if (eat('.')) {
              if (peek().kind === 'ident' || peek().kind === 'keyword') {
                name += '.' + next().text;
              } else {
                break;
              }
            } else {
              break;
            }
          }
        } else {
          next();
          continue;
        }
        const nameEnd = tokens[Math.max(0, pos - 1)].end;
        const args: Expr[] = [];
        if (eat('(')) {
          while (!atEnd() && !is(')')) {
            // Skip named attribute arg label `Prop =` or `param:`
            if ((peek().kind === 'ident' || peek().kind === 'keyword') && (is('=', 1) || is(':', 1))) {
              next();
              next();
            }
            args.push(parseExpr());
            if (!eat(',')) break;
          }
          expect(')');
        }
        const end = tokens[Math.max(0, pos - 1)].end;
        attrs.push({ kind: 'Attribute', name, nameSpan: { start: nameStart, end: nameEnd }, args, target, start, end });
        if (!eat(',')) break;
      }
      if (!eat(']')) {
        err("Expected ']'", open);
        break;
      }
    }
    return attrs;
  }

  function parseModifiers(): string[] {
    const mods: string[] = [];
    while (!atEnd()) {
      if (MODIFIERS.has(peek().text)) {
        // `new` is only a modifier if not followed by `(` or `[`
        if (is('new') && (is('(', 1) || is('[', 1))) break;
        // `file` is only a type modifier when followed by a type keyword or another modifier
        if (is('file') && !is('class', 1) && !is('struct', 1) && !is('interface', 1) && !is('enum', 1) && !is('record', 1) && !is('delegate', 1) && !MODIFIERS.has(peek(1).text) && !is('closed', 1) && !is('union', 1)) break;
        // `ref` before `var` in local decl or before `struct`
        mods.push(next().text);
        continue;
      }
      // Contextual C# 15 `closed` modifier before a type declaration (`public closed class Foo`)
      if (is('closed') && (is('class', 1) || is('record', 1) || is('partial', 1) || is('abstract', 1) || is('sealed', 1) || is('readonly', 1) || is('static', 1) || is('unsafe', 1))) {
        mods.push(next().text);
        continue;
      }
      // Contextual C# 15 `safe` modifier (`static safe extern ...`, `public safe void ...`, `public safe class ...`)
      if (is('safe') && (
        MODIFIERS.has(peek(1).text)
        || is('class', 1) || is('struct', 1) || is('interface', 1) || is('record', 1) || is('delegate', 1) || is('void', 1)
        || is('closed', 1) || is('union', 1)
        || ((isIdentLike(peek(1)) || PRIMITIVE_TYPES.has(peek(1).text)) && peek(2).kind === 'ident' && (is('(', 3) || is('<', 3) || is('{', 3) || is('=>', 3)))
      )) {
        mods.push(next().text);
        continue;
      }
      break;
    }
    return mods;
  }

  function parseQualifiedName(): { text: string; span: Span } {
    const start = peek().start;
    let text = '';
    if (peek().kind === 'ident' || peek().kind === 'keyword') {
      text = next().text;
      if (eat('::') && (peek().kind === 'ident' || peek().kind === 'keyword')) {
        text += '::' + next().text;
      }
      while (eat('.')) {
        if (peek().kind === 'ident' || peek().kind === 'keyword') {
          text += '.' + next().text;
        } else {
          break;
        }
      }
    }
    const end = pos > 0 ? tokens[pos - 1].end : start;
    return { text, span: { start, end: Math.max(end, start) } };
  }

  /** Parses a C# type expression (primitives, generics, tuples, nullable `?`, arrays `[]`, pointers `*`). */
  function parseTypeRef(inIsPattern = false): { text: string; span: Span } {
    const start = peek().start;
    if (specLimit >= 0 && pos >= specLimit) return { text: '', span: { start, end: start } };
    return enter({ text: '', span: { start, end: start } }, () => {
    let text = '';

    // Tuple type `(int a, string b)`
    if (is('(')) {
      next();
      const parts: string[] = [];
      while (!atEnd() && !is(')')) {
        if (specLimit >= 0 && pos >= specLimit) return { text: '', span: { start, end: start } };
        const sub = parseTypeRef();
        let part = sub.text;
        if (peek().kind === 'ident' && !is(',', 0) && !is(')', 0)) {
          part += ' ' + next().text;
        }
        parts.push(part);
        if (!eat(',')) break;
      }
      eat(')');
      text = `(${parts.join(', ')})`;
    } else if (is('delegate') && is('*', 1)) {
      // C# 9 function pointer type: `delegate*<int, void>`, `delegate* managed<ReadOnlySpan<byte>, out T, bool>`, `delegate* unmanaged[Cdecl]<int, void>`
      next(); // delegate
      next(); // *
      let fp = 'delegate*';
      if (is('managed') || is('unmanaged')) {
        fp += ' ' + next().text;
        if (is('[')) {
          const brStart = peek().start;
          skipBalanced('[', ']');
          fp += src.slice(brStart, tokens[Math.max(0, pos - 1)].end);
        }
      }
      if (is('<')) fp += parseTypeArgListText();
      text = fp;
    } else if (is('ref') || is('in') || is('out')) {
      const mod = next().text;
      const ro = mod === 'ref' && eat('readonly') ? 'readonly ' : '';
      const inner = parseTypeRef();
      text = `${mod} ${ro}${inner.text}`;
    } else if (isIdentLike(peek()) || peek().kind === 'keyword') {
      text = next().text;
      if (eat('::') && (peek().kind === 'ident' || peek().kind === 'keyword')) {
        text += '::' + next().text;
      }
      while (true) {
        if (specLimit >= 0 && pos >= specLimit) return { text: '', span: { start, end: start } };
        if (is('<') && looksLikeTypeArgList()) {
          text += parseTypeArgListText();
          if (pendingGt > 0) break;
        }
        if (is('.') && !is('operator', 1) && !is('this', 1)) {
          next();
          if (peek().kind === 'ident' || peek().kind === 'keyword') {
            text += '.' + next().text;
          } else {
            break;
          }
        } else {
          break;
        }
      }
    }

    // Suffixes: `?`, `*`, `[]`, `[,]` (never consume suffixes past a pending outer `>`)
    while (!atEnd() && pendingGt === 0) {
      if (specLimit >= 0 && pos >= specLimit) return { text: '', span: { start, end: start } };
      if (is('?') && (!inIsPattern || IS_NULLABLE_FOLLOW.has(peek(1).text))) {
        next();
        text += '?';
      } else if (eat('*')) {
        text += '*';
      } else if (is('?[') && (is(']', 1) || is(',', 1))) {
        next();
        let rank = '?[';
        while (eat(',')) rank += ',';
        eat(']');
        text += rank + ']';
      } else if (is('[') && (is(']', 1) || is(',', 1))) {
        next();
        let rank = '[';
        while (eat(',')) rank += ',';
        eat(']');
        text += rank + ']';
      } else {
        break;
      }
    }

    const end = pos > 0 ? tokens[pos - 1].end : start;
    return { text, span: { start, end: Math.max(end, start) } };
    });
  }

  /**
   * Single-pass lookahead over `<TypeArgs>` returning the token index immediately
   * after the matching `>` (or -1 if this `<` is not a valid generic argument list).
   */
  function scanGenericArgListEnd(fromOffset = 0, exactClose = false): number {
    if (!is('<', fromOffset)) return -1;
    let i = fromOffset + 1;
    let angle = 1;
    let steps = 0;
    let prev = '<';
    while (pos + i < tokens.length - 1 && angle > 0 && steps < 256) {
      const t = peek(i);
      const txt = t.text;
      if (txt === '[' || txt === '?[') {
        // Array rank specifier (`int[]`, `object?[]`, `T?[,]`) or attribute on type parameter (`<[DynamicallyAccessedMembers(A | B)] T>`)
        let br = 1;
        i++;
        steps++;
        while (pos + i < tokens.length - 1 && br > 0 && steps < 256) {
          const bt = peek(i).text;
          if (bt === '[' || bt === '?[') br++;
          else if (bt === ']') br--;
          i++;
          steps++;
        }
        if (br !== 0) return -1;
        prev = ']';
        continue;
      }
      if (txt === '(' && prev !== '<' && prev !== ',' && prev !== '(' && prev !== 'in' && prev !== 'out' && prev !== 'ref' && prev !== 'readonly') {
        return -1;
      }
      if (txt === '*' && (prev === '<' || prev === ',' || prev === '(')) {
        return -1;
      }
      if (txt === '<') angle++;
      else if (txt === '>') angle--;
      else if (txt === '>>') angle -= 2;
      else if (txt === '>>>') angle -= 3;
      else if (
        t.kind !== 'ident'
        && !(t.kind === 'keyword' && (PRIMITIVE_TYPES.has(txt) || txt === 'in' || txt === 'out' || txt === 'ref' || txt === 'readonly' || txt === 'delegate'))
        && txt !== ',' && txt !== '.' && txt !== '?' && txt !== '::' && txt !== '(' && txt !== ')' && txt !== '*'
      ) {
        return -1;
      }
      prev = txt;
      i++;
      steps++;
    }
    return exactClose ? (angle === 0 ? i : -1) : (angle <= 0 ? i : -1);
  }

  /** Heuristic lookahead to distinguish generic `<T, U>` from `<` comparison. */
  function looksLikeTypeArgList(fromOffset = 0): boolean {
    return scanGenericArgListEnd(fromOffset) >= 0;
  }

  let pendingGt = 0;

  function parseTypeArgListText(): string {
    if (!eat('<')) return '';
    const args: string[] = [];
    while (!atEnd() && !is('>') && !is('>>') && !is('>>>') && pendingGt === 0) {
      if (is(',') || is('>')) {
        args.push('');
      } else {
        args.push(parseTypeRef().text);
      }
      if (pendingGt > 0) break;
      if (!eat(',')) break;
    }
    if (pendingGt > 0) {
      pendingGt--;
    } else if (is('>>>')) {
      next();
      pendingGt += 2;
    } else if (is('>>')) {
      next();
      pendingGt += 1;
    } else {
      eat('>');
    }
    return `<${args.join(', ')}>`;
  }

  function parseTypeParams(): TypeParamNode[] {
    const out: TypeParamNode[] = [];
    if (!eat('<')) return out;
    while (!atEnd() && !is('>')) {
      parseAttributes();
      let variance: 'in' | 'out' | undefined;
      if (is('in') || is('out')) variance = next().text as 'in' | 'out';
      if (peek().kind === 'ident' || peek().kind === 'keyword') {
        const nameTok = next();
        out.push({ kind: 'TypeParam', name: nameTok.text, variance, constraints: [], start: nameTok.start, end: nameTok.end });
      } else {
        next();
      }
      if (!eat(',')) break;
    }
    eat('>');
    return out;
  }

  function parseWhereClauses(typeParams: TypeParamNode[]): void {
    while (is('where')) {
      next();
      const target = peek().kind === 'ident' ? next().text : '';
      expect(':');
      const constraints: string[] = [];
      while (!atEnd() && !is('{') && !is(';') && !is('=>') && !is('where')) {
        if (is('new') && is('(', 1) && is(')', 2)) {
          next(); next(); next();
          constraints.push('new()');
        } else if (is('allows') && is('ref', 1)) {
          next(); next();
          if (eat('struct')) constraints.push('allows ref struct');
        } else {
          const c = parseTypeRef();
          if (c.text) constraints.push(c.text);
          else next();
        }
        if (!eat(',')) break;
      }
      const tp = typeParams.find((p) => p.name === target);
      if (tp) tp.constraints.push(...constraints);
    }
  }

  function parseParamList(open: '(' | '[' = '(', close: ')' | ']' = ')'): ParamNode[] {
    const params: ParamNode[] = [];
    if (!eat(open)) return params;
    while (!atEnd() && !is(close)) {
      const start = peek().start;
      const attrs = parseAttributes();
      const mods: string[] = [];
      while (PARAM_MODIFIERS.has(peek().text)) mods.push(next().text);
      const typeRef = parseTypeRef();
      let name = '';
      let nameSpan: Span = typeRef.span;
      if (peek().kind === 'ident' || (peek().kind === 'keyword' && !is('=') && !is(',') && !is(close))) {
        const nt = next();
        name = nt.text;
        nameSpan = { start: nt.start, end: nt.end };
      } else {
        // Parameter without type (e.g. untyped lambda param)
        name = typeRef.text;
        typeRef.text = '';
      }
      let defaultValue: Expr | undefined;
      if (eat('=')) {
        defaultValue = parseExpr();
      }
      const end = tokens[Math.max(0, pos - 1)].end;
      if (name) {
        params.push({
          kind: 'Param',
          name,
          nameSpan,
          type: typeRef.text || undefined,
          typeSpan: typeRef.text ? typeRef.span : undefined,
          defaultValue,
          modifiers: mods,
          attributes: attrs,
          start,
          end,
        });
      }
      if (!eat(',')) break;
    }
    expect(close);
    return params;
  }

  function parseUsingDecl(isGlobal: boolean, start: number): UsingDecl {
    expect('using');
    const isStatic = eat('static');
    if (!isStatic) eat('unsafe');
    let alias: string | undefined;
    let aliasSpan: Span | undefined;
    if (!isStatic && peek().kind === 'ident' && is('=', 1)) {
      const a = next();
      alias = a.text;
      aliasSpan = { start: a.start, end: a.end };
      next(); // =
    }
    const q = alias || isStatic ? parseTypeRef() : parseQualifiedName();
    const semi = expect(';');
    return {
      kind: 'Using',
      target: q.text,
      targetSpan: q.span,
      alias,
      aliasSpan,
      isGlobal,
      isStatic,
      start,
      end: semi.end,
    };
  }

  function looksLikeUsingDirective(): boolean {
    if (!is('using')) return false;
    if (is('(', 1) || is('var', 1)) return false;
    if (is('static', 1) || is('unsafe', 1)) return true;
    // Alias: `using Foo = ...;`
    if (peek(1).kind === 'ident' && is('=', 2)) return true;
    // Namespace directive: `using A.B.C;` (dotted identifiers immediately followed by `;`)
    let i = 1;
    while (pos + i < tokens.length - 1 && i < 128) {
      const t = peek(i);
      if (t.kind !== 'ident' && t.kind !== 'keyword') return false;
      i++;
      if (is(';', i)) return true;
      if (is('.', i) || is('::', i)) { i++; continue; }
      return false;
    }
    return false;
  }

  function parseNamespaceDecl(): NamespaceDecl {
    const start = expect('namespace').start;
    const q = parseQualifiedName();
    if (depth >= MAX_DEPTH) {
      if (is('{')) skipBalanced('{', '}');
      else eat(';');
      const end = tokens[Math.max(0, pos - 1)].end;
      return { kind: 'Namespace', name: q.text, nameSpan: q.span, fileScoped: false, usings: [], members: [], start, end };
    }
    depth++;
    try {
    if (eat(';')) {
      // File-scoped namespace (C# 10+)
      const usings: UsingDecl[] = [];
      const members: Decl[] = [];
      while (!atEnd()) {
        const before = pos;
        if (is('global') && is('using', 1)) {
          const gs = next().start;
          usings.push(parseUsingDecl(true, gs));
        } else if (is('using') && !is('(', 1) && !is('var', 1)) {
          usings.push(parseUsingDecl(false, peek().start));
        } else {
          const decl = parseTopOrNamespaceMember();
          if (decl) members.push(decl);
        }
        if (pos === before) next();
      }
      const end = tokens[Math.max(0, pos - 1)].end;
      return { kind: 'Namespace', name: q.text, nameSpan: q.span, fileScoped: true, usings, members, start, end };
    }
    expect('{');
    const usings: UsingDecl[] = [];
    const members: Decl[] = [];
    while (!atEnd() && !is('}')) {
      const before = pos;
      if (looksLikeUsingDirective()) {
        usings.push(parseUsingDecl(false, peek().start));
      } else {
        const decl = parseTopOrNamespaceMember();
        if (decl) members.push(decl);
      }
      if (pos === before) next();
    }
    const close = expect('}');
    eat(';');
    return { kind: 'Namespace', name: q.text, nameSpan: q.span, fileScoped: false, usings, members, start, end: close.end };
    } finally {
      depth--;
    }
  }

  function parseTypeDecl(start: number, attributes: AttributeNode[], modifiers: string[]): TypeDecl {
    let typeKind: TypeKind = 'class';
    if (eat('record')) {
      if (eat('struct')) typeKind = 'record struct';
      else if (eat('class')) typeKind = 'record class';
      else typeKind = 'record';
    } else if (eat('class')) {
      typeKind = 'class';
    } else if (eat('struct')) {
      typeKind = 'struct';
    } else if (eat('interface')) {
      typeKind = 'interface';
    } else if (eat('enum')) {
      typeKind = 'enum';
    } else if (eat('union')) {
      typeKind = 'class';
    }

    const nameTok = peek().kind === 'ident' || peek().kind === 'keyword' ? next() : peek();
    const typeParams = is('<') ? parseTypeParams() : [];
    const primaryParams = is('(') ? parseParamList() : undefined;

    const bases: { name: string; span: Span }[] = [];
    if (eat(':')) {
      while (!atEnd() && !is('{') && !is(';') && !is('where')) {
        const b = parseTypeRef();
        if (b.text) bases.push({ name: b.text, span: b.span });
        // Primary constructor base call `: Base(a, b)`
        if (is('(')) skipBalanced('(', ')');
        if (!eat(',')) break;
      }
    }
    parseWhereClauses(typeParams);

    const members: Decl[] = [];
    let bodySpan: Span | undefined;
    if (eat(';')) {
      // Record without body: `public record User(int Id, string Name);`
    } else if (is('{')) {
      if (depth >= MAX_DEPTH) {
        const open = peek();
        skipBalanced('{', '}');
        bodySpan = { start: open.start, end: tokens[Math.max(0, pos - 1)].end };
        eat(';');
      } else {
      depth++;
      try {
      const open = next();
      if (typeKind === 'enum') {
        while (!atEnd() && !is('}')) {
          const before = pos;
          const mStart = peek().start;
          const mAttrs = parseAttributes();
          if (is('}')) break;
          if (peek().kind === 'ident' || peek().kind === 'keyword') {
            const nt = next();
            let value: Expr | undefined;
            if (eat('=')) value = parseExpr();
            const mEnd = tokens[Math.max(0, pos - 1)].end;
            members.push({
              kind: 'EnumMember',
              name: nt.text,
              nameSpan: { start: nt.start, end: nt.end },
              attributes: mAttrs,
              value,
              start: mStart,
              end: mEnd,
            });
          }
          eat(',');
          if (pos === before) next();
        }
      } else {
        while (!atEnd() && !is('}')) {
          const before = pos;
          const m = parseTypeMember(nameTok.text);
          if (m) members.push(...m);
          if (pos === before) next();
        }
      }
      const close = expect('}');
      bodySpan = { start: open.start, end: close.end };
      eat(';');
      } finally {
        depth--;
      }
      }
    }

    const end = tokens[Math.max(0, pos - 1)].end;
    return {
      kind: 'Type',
      typeKind,
      name: nameTok.text,
      nameSpan: { start: nameTok.start, end: nameTok.end },
      modifiers,
      attributes,
      typeParams,
      primaryParams,
      bases,
      members,
      bodySpan,
      start,
      end,
    };
  }

  function parseDelegateDecl(start: number, attributes: AttributeNode[], modifiers: string[]): DelegateDecl {
    expect('delegate');
    const ret = parseTypeRef();
    const nameTok = next();
    const typeParams = is('<') ? parseTypeParams() : [];
    const params = parseParamList();
    parseWhereClauses(typeParams);
    const semi = expect(';');
    return {
      kind: 'Delegate',
      name: nameTok.text,
      nameSpan: { start: nameTok.start, end: nameTok.end },
      returnType: ret.text,
      modifiers,
      attributes,
      typeParams,
      params,
      start,
      end: semi.end,
    };
  }

  function parseTopOrNamespaceMember(): Decl | undefined {
    const start = peek().start;
    if (is('namespace')) return parseNamespaceDecl();
    const attrs = parseAttributes();
    const mods = parseModifiers();
    if (is('class') || is('struct') || is('interface') || is('enum') || is('record') || looksLikeUnionDecl()) {
      return parseTypeDecl(start, attrs, mods);
    }
    if (is('delegate')) {
      return parseDelegateDecl(start, attrs, mods);
    }
    if (is('extension') && is('(', 1)) {
      // C# 14 extension block: `extension(T x) { ... }`
      next();
      const params = parseParamList();
      const members: Decl[] = [];
      let bodySpan: Span | undefined;
      if (is('{')) {
        if (depth >= MAX_DEPTH) {
          const open = peek();
          skipBalanced('{', '}');
          bodySpan = { start: open.start, end: tokens[Math.max(0, pos - 1)].end };
        } else {
          depth++;
          try {
            const open = next();
            while (!atEnd() && !is('}')) {
              const before = pos;
              const m = parseTypeMember('extension');
              if (m) members.push(...m);
              if (pos === before) next();
            }
            const close = expect('}');
            bodySpan = { start: open.start, end: close.end };
          } finally {
            depth--;
          }
        }
      }
      return {
        kind: 'Type',
        typeKind: 'class',
        name: '$extension',
        nameSpan: { start, end: start + 9 },
        modifiers: [...mods, 'static'],
        attributes: attrs,
        typeParams: [],
        primaryParams: params,
        bases: [],
        members,
        bodySpan,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      };
    }
    return undefined;
  }

  function parseTypeMember(enclosingTypeName: string): Decl[] | undefined {
    const start = peek().start;
    if (eat(';')) return [];
    const attrs = parseAttributes();
    if (is('}')) return [];
    const mods = parseModifiers();

    // Nested type
    if (is('class') || is('struct') || is('interface') || is('enum') || is('record') || looksLikeUnionDecl()) {
      return [parseTypeDecl(start, attrs, mods)];
    }
    if (is('delegate') && !is('*', 1)) {
      return [parseDelegateDecl(start, attrs, mods)];
    }

    // Event (including explicit interface `event EventHandler IA.MyEvent { add {} remove {} }` and `static event Action I<C>.E`)
    if (eat('event')) {
      const typeRef = parseTypeRef();
      const events: Decl[] = [];
      while (!atEnd()) {
        const evNameStart = peek().start;
        let evName = peek().kind === 'ident' || peek().kind === 'keyword' ? next().text : '';
        let evNameEnd = tokens[Math.max(0, pos - 1)].end;
        while (true) {
          if (is('<') && looksLikeTypeArgList() && isDotAfterAngle()) {
            evName += parseTypeArgListText();
          }
          if (eat('::')) {
            if (peek().kind === 'ident' || peek().kind === 'keyword') {
              const seg = next();
              evName += '::' + seg.text;
              evNameEnd = seg.end;
            }
          } else if (eat('.')) {
            if (peek().kind === 'ident' || peek().kind === 'keyword') {
              const seg = next();
              evName += '.' + seg.text;
              evNameEnd = seg.end;
            }
          } else {
            break;
          }
        }
        if (is('{')) {
          skipBalanced('{', '}');
          events.push({
            kind: 'Event',
            name: evName,
            nameSpan: { start: evNameStart, end: evNameEnd },
            type: typeRef.text,
            typeSpan: typeRef.span,
            modifiers: mods,
            attributes: attrs,
            start,
            end: tokens[Math.max(0, pos - 1)].end,
          });
          break;
        }
        if (eat('=')) parseExpr();
        events.push({
          kind: 'Event',
          name: evName,
          nameSpan: { start: evNameStart, end: evNameEnd },
          type: typeRef.text,
          typeSpan: typeRef.span,
          modifiers: mods,
          attributes: attrs,
          start,
          end: tokens[Math.max(0, pos - 1)].end,
        });
        if (!eat(',')) {
          eat(';');
          break;
        }
      }
      return events;
    }

    // Finalizer `~ClassName()`
    if (eat('~')) {
      const nameTok = next();
      const params = parseParamList();
      let body: BlockStmt | undefined;
      let exprBody: Expr | undefined;
      if (is('{')) body = parseBlock();
      else if (eat('=>')) { exprBody = parseExpr(); eat(';'); }
      else eat(';');
      return [{
        kind: 'Method',
        name: `~${nameTok.text}`,
        nameSpan: { start: nameTok.start, end: nameTok.end },
        returnType: 'void',
        modifiers: mods,
        attributes: attrs,
        typeParams: [],
        params,
        body,
        exprBody,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      }];
    }

    // Conversion operator `implicit/explicit [I<T>.]operator [checked] Type(...)`
    if (is('implicit') || is('explicit')) {
      const conv = next().text;
      let ifacePrefix = '';
      if (!is('operator')) {
        ifacePrefix = parseTypeRef().text;
        if (eat('.')) ifacePrefix += '.';
      }
      expect('operator');
      const isChecked = eat('checked') ? 'checked ' : '';
      const targetType = parseTypeRef();
      const params = parseParamList();
      let body: BlockStmt | undefined;
      let exprBody: Expr | undefined;
      if (is('{')) body = parseBlock();
      else if (eat('=>')) { exprBody = parseExpr(); eat(';'); }
      else eat(';');
      return [{
        kind: 'Method',
        name: `${conv} ${ifacePrefix}operator ${isChecked}${targetType.text}`,
        nameSpan: targetType.span,
        returnType: targetType.text,
        returnTypeSpan: targetType.span,
        modifiers: mods,
        attributes: attrs,
        typeParams: [],
        params,
        body,
        exprBody,
        isOperator: true,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      }];
    }

    // C# 14 extension block: `extension(string source) { ... }` or `extension<T>(IEnumerable<T> source) where ... { ... }`
    if (mods.length === 0 && is('extension') && (is('(', 1) || is('<', 1))) {
      next(); // extension
      const extTypeParams = is('<') ? parseTypeParams() : [];
      const recvParams = parseParamList();
      parseWhereClauses(extTypeParams);
      const recv = recvParams[0];
      const lifted: Decl[] = [];
      if (is('{')) {
        if (depth >= MAX_DEPTH) {
          skipBalanced('{', '}');
          return lifted;
        }
        depth++;
        try {
          next(); // {
          while (!atEnd() && !is('}')) {
            const b = pos;
            for (const m of parseTypeMember(enclosingTypeName) ?? []) {
              if (m.kind === 'Method' || m.kind === 'Property') {
                if (!m.modifiers.includes('static')) m.modifiers = ['static', ...m.modifiers];
                if (m.kind === 'Method' && recv) {
                  m.params = [{ ...recv, modifiers: ['this', ...recv.modifiers] }, ...m.params];
                  if (extTypeParams.length) m.typeParams = [...extTypeParams, ...m.typeParams];
                } else if (m.kind === 'Property' && recv?.type) {
                  m.extensionTarget = recv.type;
                }
              }
              lifted.push(m);
            }
            if (pos === b) next();
          }
          expect('}');
        } finally {
          depth--;
        }
      }
      return lifted;
    }

    // Constructor: `ClassName(...)`
    if (peek().text === enclosingTypeName && is('(', 1)) {
      const nameTok = next();
      const params = parseParamList();
      if (eat(':')) {
        // `: base(...)` or `: this(...)`
        if (is('base') || is('this')) {
          next();
          skipBalanced('(', ')');
        }
      }
      let body: BlockStmt | undefined;
      let exprBody: Expr | undefined;
      if (is('{')) body = parseBlock();
      else if (eat('=>')) { exprBody = parseExpr(); eat(';'); }
      else eat(';');
      const ctor: ConstructorDecl = {
        kind: 'Constructor',
        name: nameTok.text,
        nameSpan: { start: nameTok.start, end: nameTok.end },
        modifiers: mods,
        attributes: attrs,
        params,
        body,
        exprBody,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      };
      return [ctor];
    }

    // Member starting with a type: method, property, indexer, operator, or field(s)
    const typeRef = parseTypeRef();
    if (!typeRef.text) {
      next();
      return [];
    }

    // Operator overload `public static T operator +(T a, T b)`
    if (eat('operator')) {
      const opStart = peek().start;
      let opText = next().text;
      if (opText === 'checked' && !is('(')) opText += ' ' + next().text;
      const opEnd = tokens[Math.max(0, pos - 1)].end;
      const params = parseParamList();
      let body: BlockStmt | undefined;
      let exprBody: Expr | undefined;
      if (is('{')) body = parseBlock();
      else if (eat('=>')) { exprBody = parseExpr(); eat(';'); }
      else eat(';');
      return [{
        kind: 'Method',
        name: `operator ${opText}`,
        nameSpan: { start: opStart, end: opEnd },
        returnType: typeRef.text,
        returnTypeSpan: typeRef.span,
        modifiers: mods,
        attributes: attrs,
        typeParams: [],
        params,
        body,
        exprBody,
        isOperator: true,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      }];
    }

    // Indexer `public T this[[Attr] int index, int y = 10] { get; set; }`
    if (is('this') && is('[', 1)) {
      const thisTok = next();
      const idxParams = parseParamList('[', ']');
      return [parsePropertyBody(start, attrs, mods, typeRef, 'this[]', { start: thisTok.start, end: thisTok.end }, true, idxParams)];
    }

    // Member name (possibly explicit interface `IFoo.Bar`, `IFoo<T>.Bar`, `IFoo<T>.operator +`, or `alias::IFoo.Bar`)
    const nameStart = peek().start;
    let memberName = peek().kind === 'ident' || peek().kind === 'keyword' ? next().text : '';
    let nameEnd = tokens[Math.max(0, pos - 1)].end;
    while (true) {
      if (is('<') && looksLikeTypeArgList() && (is('.', 0) || isDotAfterAngle())) {
        memberName += parseTypeArgListText();
      }
      if (eat('::')) {
        if (peek().kind === 'ident' || peek().kind === 'keyword') {
          const seg = next();
          memberName += '::' + seg.text;
          nameEnd = seg.end;
        }
      } else if (eat('.')) {
        if (is('this') && is('[', 1)) {
          next();
          const idxParams = parseParamList('[', ']');
          memberName += '.this[]';
          nameEnd = tokens[Math.max(0, pos - 1)].end;
          return [parsePropertyBody(start, attrs, mods, typeRef, memberName, { start: nameStart, end: nameEnd }, true, idxParams)];
        }
        if (eat('operator')) {
          const opStart = peek().start;
          let opText = next().text;
          if (opText === 'checked' && !is('(')) opText += ' ' + next().text;
          const opEnd = tokens[Math.max(0, pos - 1)].end;
          const params = parseParamList();
          let body: BlockStmt | undefined;
          let exprBody: Expr | undefined;
          if (is('{')) body = parseBlock();
          else if (eat('=>')) { exprBody = parseExpr(); eat(';'); }
          else eat(';');
          return [{
            kind: 'Method',
            name: `${memberName}.operator ${opText}`,
            nameSpan: { start: opStart, end: opEnd },
            returnType: typeRef.text,
            returnTypeSpan: typeRef.span,
            modifiers: mods,
            attributes: attrs,
            typeParams: [],
            params,
            body,
            exprBody,
            isOperator: true,
            start,
            end: tokens[Math.max(0, pos - 1)].end,
          }];
        }
        if (peek().kind === 'ident' || peek().kind === 'keyword') {
          const seg = next();
          memberName += '.' + seg.text;
          nameEnd = seg.end;
        }
      } else {
        break;
      }
    }

    // Method
    if (is('(') || (is('<') && looksLikeTypeArgList())) {
      const typeParams = is('<') ? parseTypeParams() : [];
      const params = parseParamList();
      parseWhereClauses(typeParams);
      let body: BlockStmt | undefined;
      let exprBody: Expr | undefined;
      if (is('{')) body = parseBlock();
      else if (eat('=>')) { exprBody = parseExpr(); eat(';'); }
      else eat(';');
      const method: MethodDecl = {
        kind: 'Method',
        name: memberName,
        nameSpan: { start: nameStart, end: nameEnd },
        returnType: typeRef.text,
        returnTypeSpan: typeRef.span,
        modifiers: mods,
        attributes: attrs,
        typeParams,
        params,
        body,
        exprBody,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      };
      return [method];
    }

    // Property (`{ get; set; }` or `=> expr;`)
    if (is('{') || is('=>')) {
      return [parsePropertyBody(start, attrs, mods, typeRef, memberName, { start: nameStart, end: nameEnd }, false)];
    }

    // Field(s): `private int _a = 1, _b = 2;` or unsafe fixed-size buffer `public fixed char _name[32];`
    const fields: FieldDecl[] = [];
    const isConst = mods.includes('const');
    let curName = memberName;
    let curSpan: Span = { start: nameStart, end: nameEnd };
    while (true) {
      if (is('[')) skipBalanced('[', ']');
      let initializer: Expr | undefined;
      if (eat('=')) initializer = parseExpr();
      fields.push({
        kind: 'Field',
        name: curName,
        nameSpan: curSpan,
        type: typeRef.text,
        typeSpan: typeRef.span,
        modifiers: mods,
        attributes: attrs,
        initializer,
        isConst,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      });
      if (!eat(',')) break;
      if (peek().kind === 'ident' || peek().kind === 'keyword') {
        const nt = next();
        curName = nt.text;
        curSpan = { start: nt.start, end: nt.end };
      } else {
        break;
      }
    }
    eat(';');
    return fields;
  }

  function isDotAfterAngle(): boolean {
    const end = scanGenericArgListEnd(0);
    return end >= 0 && is('.', end);
  }

  function parsePropertyBody(
    start: number,
    attributes: AttributeNode[],
    modifiers: string[],
    typeRef: { text: string; span: Span },
    name: string,
    nameSpan: Span,
    isIndexer: boolean,
    params?: ParamNode[],
  ): PropertyDecl {
    let hasGet = false;
    let hasSet = false;
    let hasInit = false;
    let body: BlockStmt | undefined;
    let exprBody: Expr | undefined;
    let initializer: Expr | undefined;

    if (eat('=>')) {
      hasGet = true;
      exprBody = parseExpr();
      eat(';');
    } else if (is('{')) {
      const bStart = next().start;
      const stmts: Stmt[] = [];
      while (!atEnd() && !is('}')) {
        const before = pos;
        const accStart = peek().start;
        parseAttributes();
        parseModifiers();
        if (eat('get')) {
          hasGet = true;
          if (is('{')) stmts.push(parseBlock());
          else if (eat('=>')) {
            const expr = parseExpr();
            const end = peek().start;
            eat(';');
            stmts.push({ kind: 'Block', stmts: [{ kind: 'Return', expr, start: accStart, end }], start: accStart, end });
          } else eat(';');
        } else if (eat('set')) {
          hasSet = true;
          if (is('{')) stmts.push(parseBlock());
          else if (eat('=>')) {
            const expr = parseExpr();
            const end = peek().start;
            eat(';');
            stmts.push({ kind: 'Block', stmts: [{ kind: 'ExprStmt', expr, start: accStart, end }], start: accStart, end });
          } else eat(';');
        } else if (eat('init')) {
          hasInit = true;
          if (is('{')) stmts.push(parseBlock());
          else if (eat('=>')) {
            const expr = parseExpr();
            const end = peek().start;
            eat(';');
            stmts.push({ kind: 'Block', stmts: [{ kind: 'ExprStmt', expr, start: accStart, end }], start: accStart, end });
          } else eat(';');
        } else {
          next();
        }
        if (pos === before) next();
      }
      const close = expect('}');
      body = { kind: 'Block', stmts, start: bStart, end: close.end };
      if (eat('=')) {
        initializer = parseExpr();
        eat(';');
      }
    }

    return {
      kind: 'Property',
      name,
      nameSpan,
      type: typeRef.text,
      typeSpan: typeRef.span,
      modifiers,
      attributes,
      hasGet,
      hasSet,
      hasInit,
      body,
      exprBody,
      initializer,
      isIndexer,
      params,
      start,
      end: tokens[Math.max(0, pos - 1)].end,
    };
  }

  function parseBlock(): BlockStmt {
    const open = peek();
    if (is('{') && depth >= MAX_DEPTH) {
      skipBalanced('{', '}');
      return { kind: 'Block', stmts: [], start: open.start, end: tokens[Math.max(0, pos - 1)].end };
    }
    expect('{');
    const stmts: Stmt[] = [];
    enter(undefined, () => {
      while (!atEnd() && !is('}')) {
        const before = pos;
        stmts.push(parseStmt());
        if (pos === before) next();
      }
    });
    const close = expect('}');
    return { kind: 'Block', stmts, start: open.start, end: close.end };
  }

  function looksLikeTypedTupleDeconstruction(): boolean {
    if (!is('(')) return false;
    let i = 1;
    let parens = 1;
    let hasComma = false;
    while (i < 64 && pos + i < tokens.length - 1 && parens > 0) {
      const t = peek(i);
      if (t.text === '(') parens++;
      else if (t.text === ')') parens--;
      else if (t.text === ',' && parens === 1) hasComma = true;
      else if (t.text === ';' || t.text === '{' || t.text === '}') return false;
      i++;
    }
    return parens === 0 && hasComma && is('=', i);
  }

  function looksLikeLocalDecl(): boolean {
    if (is('await') || is('return') || is('throw') || is('yield')) return false;
    if (is('const') || (is('using') && !is('(', 1)) || (is('var') && (peek(1).kind === 'ident' || is('(', 1)))) return true;
    // `Type name = ...` or `Type name;` or `Type name(` (local function)
    const saved = pos;
    const savedGt = pendingGt;
    const prevLimit = specLimit;
    specLimit = prevLimit >= 0 ? Math.min(prevLimit, pos + 128) : pos + 128;
    try {
      while (MODIFIERS.has(peek().text) && pos - saved < 32) {
        if (is('new')) return false;
        next();
      }
      if (!isIdentLike(peek()) && !is('(') && !(is('delegate') && is('*', 1))) return false;
      const t = parseTypeRef();
      if (!t.text) return false;
      if (peek().kind !== 'ident') return false;
      const afterName = peek(1).text;
      return afterName === '=' || afterName === ';' || afterName === ',' || afterName === '(' || afterName === '<';
    } finally {
      specLimit = prevLimit;
      pos = saved;
      pendingGt = savedGt;
    }
  }

  function parseLocalVarOrFunc(isUsing = false): Stmt {
    const start = peek().start;
    const mods: string[] = [];
    let isConst = false;
    while (MODIFIERS.has(peek().text)) {
      const m = next().text;
      if (m === 'const') isConst = true;
      mods.push(m);
    }
    // Tuple deconstruction `var (a, b) = expr;`
    if (is('var') && is('(', 1)) {
      const vt = next();
      const decls: LocalVarDecl[] = [];
      eat('(');
      while (!atEnd() && !is(')')) {
        if (is('(')) { skipBalanced('(', ')'); }
        else if (peek().kind === 'ident') {
          const nt = next();
          decls.push({ kind: 'LocalVarDecl', name: nt.text, nameSpan: { start: nt.start, end: nt.end }, start: nt.start, end: nt.end });
        } else {
          next();
        }
        if (!eat(',')) break;
      }
      expect(')');
      let init: Expr | undefined;
      if (eat('=')) init = parseExpr();
      if (init && decls.length > 0) decls[0].initializer = init;
      eat(';');
      return { kind: 'LocalVar', type: 'var', typeSpan: { start: vt.start, end: vt.end }, isConst: false, isUsing, decls, start, end: tokens[Math.max(0, pos - 1)].end };
    }
    const typeRef = parseTypeRef();
    const firstTok = next();

    // Local function: `int Helper(int x) { ... }` or `static T Helper<T>() where T : struct { ... }`
    if (is('(') || (is('<') && looksLikeTypeArgList())) {
      const typeParams = is('<') ? parseTypeParams() : [];
      const params = parseParamList();
      parseWhereClauses(typeParams);
      let body: BlockStmt | undefined;
      let exprBody: Expr | undefined;
      if (is('{')) body = parseBlock();
      else if (eat('=>')) { exprBody = parseExpr(); eat(';'); }
      else eat(';');
      return {
        kind: 'LocalFunc',
        name: firstTok.text,
        nameSpan: { start: firstTok.start, end: firstTok.end },
        returnType: typeRef.text,
        modifiers: mods,
        params,
        body,
        exprBody,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      };
    }

    const decls: LocalVarDecl[] = [];
    let cur = firstTok;
    while (true) {
      let initializer: Expr | undefined;
      if (eat('=')) initializer = parseExpr();
      decls.push({
        kind: 'LocalVarDecl',
        name: cur.text,
        nameSpan: { start: cur.start, end: cur.end },
        initializer,
        start: cur.start,
        end: tokens[Math.max(0, pos - 1)].end,
      });
      if (!eat(',')) break;
      if (peek().kind === 'ident') cur = next();
      else break;
    }
    eat(';');
    return {
      kind: 'LocalVar',
      type: typeRef.text,
      typeSpan: typeRef.span,
      isConst,
      isUsing,
      decls,
      start,
      end: tokens[Math.max(0, pos - 1)].end,
    };
  }

  function parseStmt(): Stmt {
    return enter<Stmt>({ kind: 'Empty', start: peek().start, end: peek().end }, () => {
      const start = peek().start;
      if (is('{')) return parseBlock();
      if (eat(';')) return { kind: 'Empty', start, end: tokens[pos - 1].end };

      if (eat('return')) {
        const expr = !is(';') && !is('}') ? parseExpr() : undefined;
        const end = eat(';') ? tokens[pos - 1].end : tokens[Math.max(0, pos - 1)].end;
        return { kind: 'Return', expr, start, end };
      }
      if (eat('throw')) {
        const expr = !is(';') && !is('}') ? parseExpr() : undefined;
        const end = eat(';') ? tokens[pos - 1].end : tokens[Math.max(0, pos - 1)].end;
        return { kind: 'Throw', expr, start, end };
      }
      if (eat('break')) { eat(';'); return { kind: 'Break', start, end: tokens[pos - 1].end }; }
      if (eat('continue')) { eat(';'); return { kind: 'Continue', start, end: tokens[pos - 1].end }; }
      if (eat('goto')) {
        if (!is(';')) next();
        if (!is(';')) parseExpr();
        eat(';');
        return { kind: 'Empty', start, end: tokens[pos - 1].end };
      }
      if (is('yield') && (is('return', 1) || is('break', 1))) {
        next();
        if (eat('break')) {
          eat(';');
          return { kind: 'Yield', isBreak: true, start, end: tokens[pos - 1].end };
        }
        next(); // return
        const expr = parseExpr();
        eat(';');
        return { kind: 'Yield', isBreak: false, expr, start, end: tokens[pos - 1].end };
      }
      if (eat('if')) {
        expect('(');
        const cond = parseExpr();
        expect(')');
        const thenBranch = parseStmt();
        const elseBranch = eat('else') ? parseStmt() : undefined;
        return { kind: 'If', cond, thenBranch, elseBranch, start, end: (elseBranch ?? thenBranch).end };
      }
      if (eat('while')) {
        expect('(');
        const cond = parseExpr();
        expect(')');
        const body = parseStmt();
        return { kind: 'While', cond, body, start, end: body.end };
      }
      if (eat('do')) {
        const body = parseStmt();
        expect('while');
        expect('(');
        const cond = parseExpr();
        expect(')');
        eat(';');
        return { kind: 'Do', body, cond, start, end: tokens[pos - 1].end };
      }
      if (eat('for')) {
        expect('(');
        let init: Stmt | undefined;
        if (!is(';')) {
          if (looksLikeLocalDecl()) {
            init = parseLocalVarOrFunc();
          } else {
            const firstInit = parseExpr();
            while (eat(',')) parseExpr();
            init = { kind: 'ExprStmt', expr: firstInit, start: firstInit.start, end: tokens[Math.max(0, pos - 1)].end };
            eat(';');
          }
        } else {
          eat(';');
        }
        const cond = !is(';') ? parseExpr() : undefined;
        eat(';');
        const iter: Expr[] = [];
        while (!atEnd() && !is(')')) {
          iter.push(parseExpr());
          if (!eat(',')) break;
        }
        expect(')');
        const body = parseStmt();
        return { kind: 'For', init, cond, iter, body, start, end: body.end };
      }
      if ((is('await') && is('foreach', 1)) || is('foreach')) {
        const isAwait = eat('await');
        expect('foreach');
        expect('(');
        let typeText = 'var';
        let varName = '_';
        let varSpan: Span = { start: peek().start, end: peek().end };
        if (is('var') && is('(', 1)) {
          next();
          skipBalanced('(', ')');
        } else if (is('(') && isKeywordAfterBalancedParen('in')) {
          skipBalanced('(', ')');
        } else {
          const typeRef = parseTypeRef();
          typeText = typeRef.text;
          if (is('(')) {
            skipBalanced('(', ')');
          } else if (peek().kind === 'ident') {
            const varTok = next();
            varName = varTok.text;
            varSpan = { start: varTok.start, end: varTok.end };
          }
        }
        expect('in');
        const iterable = parseExpr();
        expect(')');
        const body = parseStmt();
        return {
          kind: 'ForEach',
          type: typeText,
          varName,
          varSpan,
          iterable,
          body,
          isAwait,
          start,
          end: body.end,
        };
      }
      if (eat('switch')) {
        expect('(');
        let expr = parseExpr();
        if (is(',')) {
          const elements: { name?: string; expr: Expr }[] = [{ expr }];
          while (eat(',')) elements.push({ expr: parseExpr() });
          expr = { kind: 'Tuple', elements, start: expr.start, end: elements[elements.length - 1].expr.end };
        }
        expect(')');
        expect('{');
        const sections: SwitchSection[] = [];
        while (!atEnd() && !is('}')) {
          const secStart = peek().start;
          const labels: (Expr | null)[] = [];
          let hasWhen = false;
          while (is('case') || is('default')) {
            if (eat('default')) {
              expect(':');
              labels.push(null);
            } else {
              next(); // case
              const caseStart = peek().start;
              const isLeadingPattern = is('<') || is('>') || is('<=') || is('>=') || is('not') || is('{') || is('[') || is('var') || looksLikeParenCasePattern() || looksLikeTypeOrPositionalCasePattern();
              if (isLeadingPattern) {
                parseCasePatternTail();
                labels.push({ kind: 'Ident', name: '', start: caseStart, end: tokens[Math.max(0, pos - 1)].end });
              } else {
                const lbl = parseExpr();
                if (is(':') || is('when')) {
                  labels.push(lbl);
                } else if (peek().kind === 'ident' && (is(':', 1) || is('when', 1))) {
                  // Type pattern binding: `case int intKey:` or `case string s when ...:`
                  next();
                  labels.push({ kind: 'Ident', name: '', start: caseStart, end: tokens[Math.max(0, pos - 1)].end });
                } else {
                  // Extended pattern tail: `case Type { Prop: Val } v:` or `case A or B:`
                  parseCasePatternTail();
                  labels.push({ kind: 'Ident', name: '', start: caseStart, end: tokens[Math.max(0, pos - 1)].end });
                }
              }
              if (eat('when')) { hasWhen = true; parseExpr(); }
              expect(':');
            }
          }
          const stmts: Stmt[] = [];
          while (!atEnd() && !is('}') && !is('case') && !is('default')) {
            const before = pos;
            stmts.push(parseStmt());
            if (pos === before) next();
          }
          if (labels.length === 0 && stmts.length === 0) {
            next();
            continue;
          }
          sections.push({ kind: 'SwitchSection', labels, hasWhen, stmts, start: secStart, end: tokens[Math.max(0, pos - 1)].end });
        }
        const close = expect('}');
        return { kind: 'Switch', expr, sections, start, end: close.end };
      }
      if (eat('try')) {
        const body = parseBlock();
        const catches: CatchClause[] = [];
        while (eat('catch')) {
          const cStart = tokens[pos - 1].start;
          let type: string | undefined;
          let typeSpan: Span | undefined;
          let name: string | undefined;
          let nameSpan: Span | undefined;
          if (eat('(')) {
            const t = parseTypeRef();
            type = t.text || undefined;
            typeSpan = t.text ? t.span : undefined;
            if (peek().kind === 'ident') {
              const nt = next();
              name = nt.text;
              nameSpan = { start: nt.start, end: nt.end };
            }
            expect(')');
          }
          let when: Expr | undefined;
          if (eat('when')) {
            expect('(');
            when = parseExpr();
            expect(')');
          }
          const cBody = parseBlock();
          catches.push({ kind: 'Catch', type, typeSpan, name, nameSpan, when, body: cBody, start: cStart, end: cBody.end });
        }
        const finallyBlock = eat('finally') ? parseBlock() : undefined;
        return { kind: 'Try', body, catches, finallyBlock, start, end: (finallyBlock ?? catches[catches.length - 1] ?? body).end };
      }
      if (is('await') && is('using', 1)) {
        next(); // await
        next(); // using
        if (is('(')) {
          next();
          const res = looksLikeLocalDecl() ? parseLocalVarOrFunc(true) : parseExpr();
          expect(')');
          const body = parseStmt();
          return { kind: 'UsingStmt', resource: res, body, start, end: body.end };
        }
        return parseLocalVarOrFunc(true);
      }
      if (eat('using')) {
        if (eat('(')) {
          const res = looksLikeLocalDecl() ? parseLocalVarOrFunc(true) : parseExpr();
          expect(')');
          const body = parseStmt();
          return { kind: 'UsingStmt', resource: res, body, start, end: body.end };
        }
        return parseLocalVarOrFunc(true);
      }
      if (eat('lock')) {
        expect('(');
        const expr = parseExpr();
        expect(')');
        const body = parseStmt();
        return { kind: 'Lock', expr, body, start, end: body.end };
      }
      if ((is('checked') || is('unchecked') || is('unsafe')) && is('{', 1)) {
        next();
        return parseBlock();
      }
      if (eat('fixed')) {
        expect('(');
        const res = looksLikeLocalDecl() ? parseLocalVarOrFunc() : parseExpr();
        expect(')');
        const body = parseStmt();
        return { kind: 'UsingStmt', resource: res, body, start, end: body.end };
      }

      // Label `label:`
      if (peek().kind === 'ident' && is(':', 1)) {
        next(); next();
        const inner = parseStmt();
        inner.labeled = true;
        return inner;
      }

      // Typed tuple deconstruction `(bool ok, object? val) = expr;`
      if (is('(') && looksLikeTypedTupleDeconstruction()) {
        skipBalanced('(', ')');
        if (eat('=')) {
          const rhs = parseExpr();
          eat(';');
          return { kind: 'ExprStmt', expr: rhs, start, end: tokens[Math.max(0, pos - 1)].end };
        }
      }

      // Attributed local function: `[MethodImpl(...)] static T Helper(...) { ... }`
      if (is('[') && looksLikeAttributedLocalFunc()) {
        parseAttributes();
        return parseLocalVarOrFunc();
      }

      if (looksLikeLocalDecl()) {
        return parseLocalVarOrFunc();
      }

      const expr = parseExpr();
      eat(';');
      return { kind: 'ExprStmt', expr, start, end: tokens[Math.max(0, pos - 1)].end };
    });
  }

  function looksLikeAttributedLocalFunc(): boolean {
    if (!is('[')) return false;
    const saved = pos;
    const savedGt = pendingGt;
    try {
      let off = 0;
      while (is('[', off) && off < 128) {
        let br = 1;
        off++;
        while (pos + off < tokens.length - 1 && br > 0 && off < 128) {
          const t = peek(off).text;
          if (t === '[') br++;
          else if (t === ']') br--;
          off++;
        }
        if (br !== 0) return false;
      }
      if (off === 0 || is('[', off)) return false;
      pos = saved + off;
      return looksLikeLocalDecl();
    } finally {
      pos = saved;
      pendingGt = savedGt;
    }
  }

  function looksLikeParenCasePattern(): boolean {
    if (!is('(')) return false;
    let i = 1;
    let parens = 1;
    let steps = 0;
    while (pos + i < tokens.length - 1 && parens > 0 && steps < 128) {
      const txt = peek(i).text;
      if (txt === '(') parens++;
      else if (txt === ')') parens--;
      else if (txt === 'or' || txt === 'and' || txt === 'not' || txt === ',' || txt === '{' || txt === '[' || txt === '<' || txt === '>' || txt === '<=' || txt === '>=') {
        return true;
      }
      i++;
      steps++;
    }
    return false;
  }

  function looksLikeTypeOrPositionalCasePattern(): boolean {
    if (!isIdentLike(peek())) return false;
    const first = peek().text;
    const isConstOp = first === 'nameof' || first === 'typeof' || first === 'sizeof' || first === 'default' || first === 'checked' || first === 'unchecked';
    let i = 1;
    while (pos + i < tokens.length - 1 && i < 32) {
      if (is('.', i) || is('::', i)) { i += 2; continue; }
      if (is('<', i)) {
        const end = scanGenericArgListEnd(i);
        if (end < 0) return false;
        const after = peek(end);
        return after.text === ':' || after.text === 'when' || after.text === '{' || after.text === '(' || after.text === 'and' || after.text === 'or' || after.kind === 'ident';
      }
      if (!isConstOp && (is('(', i) || is('{', i))) {
        return true;
      }
      break;
    }
    return false;
  }

  function parseCasePatternTail(): void {
    while (!atEnd() && !is(':') && !is('when') && !is('}')) {
      if (is('{')) skipBalanced('{', '}');
      else if (is('[')) skipBalanced('[', ']');
      else if (is('(')) skipBalanced('(', ')');
      else next();
    }
  }

  function parseExpr(): Expr {
    return enter<Expr>({ kind: 'Literal', litKind: 'null', raw: '', start: peek().start, end: peek().end }, () => {
      return parseAssign();
    });
  }

  let queryDepth = 0;

  function looksLikeQueryExpr(): boolean {
    if (!is('from')) return false;
    // Untyped range var: `from x in source`
    if (peek(1).kind === 'ident' && is('in', 2)) return true;
    // Explicitly typed range var: `from string name in ...`, `from EnvDTE.ProjectItem p in ...`, `from (int a, int b) pair in ...`
    if (!isIdentLike(peek(1)) && !is('(', 1)) return false;
    const saved = pos;
    const savedGt = pendingGt;
    const prevLimit = specLimit;
    specLimit = prevLimit >= 0 ? Math.min(prevLimit, pos + 128) : pos + 128;
    try {
      next(); // from
      const t = parseTypeRef();
      return Boolean(t.text) && peek().kind === 'ident' && is('in', 1);
    } finally {
      specLimit = prevLimit;
      pos = saved;
      pendingGt = savedGt;
    }
  }

  function parseQueryExpr(): Expr {
    const start = expect('from').start;
    if (!(peek().kind === 'ident' && is('in', 1))) parseTypeRef(); // optional explicit type
    const rangeTok = next();
    expect('in');
    queryDepth++;
    try {
      const source = parseExpr();
      const clauses: Expr[] = [];
      while (!atEnd() && !is(';') && !is(')') && !is('}') && !is(',') && !is(']')) {
        const before = pos;
        if (eat('where')) {
          clauses.push(parseExpr());
        } else if (eat('select')) {
          clauses.push(parseExpr());
          if (eat('into')) next();
        } else if (eat('orderby')) {
          clauses.push(parseExpr());
          eat('ascending') || eat('descending');
          while (eat(',')) {
            clauses.push(parseExpr());
            eat('ascending') || eat('descending');
          }
        } else if (eat('let')) {
          next(); // ident
          eat('=');
          clauses.push(parseExpr());
        } else if (eat('group')) {
          clauses.push(parseExpr());
          if (eat('by')) clauses.push(parseExpr());
          if (eat('into')) next();
        } else if (eat('join')) {
          if (!(peek().kind === 'ident' && is('in', 1))) parseTypeRef();
          next();
          if (eat('in')) clauses.push(parseExpr());
          if (eat('on')) clauses.push(parseExpr());
          if (eat('equals')) clauses.push(parseExpr());
          if (eat('into')) next();
        } else if (eat('from')) {
          if (!(peek().kind === 'ident' && is('in', 1))) parseTypeRef();
          next();
          if (eat('in')) clauses.push(parseExpr());
        } else {
          break;
        }
        if (pos === before) break;
      }
      return {
        kind: 'Query',
        rangeVar: rangeTok.text,
        rangeVarSpan: { start: rangeTok.start, end: rangeTok.end },
        source,
        clauses,
        start,
        end: tokens[Math.max(0, pos - 1)].end,
      };
    } finally {
      queryDepth--;
    }
  }

  function scanBalancedParenEnd(openOffset: number): number {
    if (!is('(', openOffset)) return -1;
    let i = openOffset + 1;
    let parens = 1;
    let steps = 0;
    while (pos + i < tokens.length - 1 && parens > 0 && steps < 64) {
      const t = peek(i);
      if (t.text === '(') parens++;
      else if (t.text === ')') parens--;
      i++;
      steps++;
    }
    return parens === 0 ? i : -1;
  }

  function looksLikeLambda(): boolean {
    let off = 0;
    // Skip C# 10+ lambda attributes `[Attr(...)]` (bounded to avoid O(N^2) scans on malformed bracket runs)
    while (is('[', off) && off < 128) {
      let br = 1;
      off++;
      let steps = 0;
      while (pos + off < tokens.length - 1 && br > 0 && steps < 64 && off < 128) {
        const t = peek(off);
        if (t.text === '[') br++;
        else if (t.text === ']') br--;
        off++;
        steps++;
      }
      if (br !== 0) return false;
    }
    if (is('[', off)) return false;
    while (((is('async', off) && !is('=>', off + 1)) || is('static', off)) && off < 128) off++;
    if (off >= 128) return false;
    if (peek(off).kind === 'ident' && is('=>', off + 1)) return true;
    if (is('(', off)) {
      const after = scanBalancedParenEnd(off);
      if (after < 0) return false;
      if (is('=>', after)) return true;
      // C# 10 explicit tuple return type on lambda: `(int, string) (int x) => ...`
      if (is('(', after)) {
        const afterParams = scanBalancedParenEnd(after);
        return afterParams >= 0 && is('=>', afterParams);
      }
      return false;
    }
    // C# 10 explicit return type on lambda: `int (_) => ...`, `Task<int> (string s) => ...`, `ref int (ref int x) => ref x`
    if (isIdentLike(peek(off)) || is('ref', off)) {
      let i = off;
      let isPlainIdentType = peek(i).kind === 'ident';
      if (is('ref', i)) { isPlainIdentType = false; i++; if (is('readonly', i)) i++; }
      if (!isIdentLike(peek(i))) return false;
      i++;
      let steps = 0;
      let hadTrailingNullable = false;
      while (pos + i < tokens.length - 1 && steps < 32) {
        if (is('::', i) || is('.', i)) { i++; if (!isIdentLike(peek(i))) return false; i++; hadTrailingNullable = false; }
        else if (is('<', i)) {
          const end = scanGenericArgListEnd(i);
          if (end < 0) return false;
          i = end;
          isPlainIdentType = false;
          hadTrailingNullable = false;
        } else if (is('?', i)) {
          i++;
          hadTrailingNullable = true;
        } else if (is('*', i)) {
          i++;
          isPlainIdentType = false;
          hadTrailingNullable = false;
        } else if ((is('[', i) || is('?[', i)) && (is(']', i + 1) || is(',', i + 1))) {
          i++;
          let commas = 0;
          while (is(',', i) && commas < 32) { i++; commas++; }
          if (!is(']', i)) return false;
          i++;
          isPlainIdentType = false;
          hadTrailingNullable = false;
        } else {
          break;
        }
        steps++;
      }
      if (is('(', i)) {
        const afterParams = scanBalancedParenEnd(i);
        if (afterParams < 0 || !is('=>', afterParams)) return false;
        // Disambiguate `cond ? () => a : b` (ternary) from `Foo? () => a` (C# 10 nullable return type lambda)
        if (hadTrailingNullable && isPlainIdentType) {
          let k = afterParams + 1;
          let depth = 0;
          let tern = 0;
          let scan = 0;
          while (pos + k < tokens.length - 1 && scan < 128) {
            const txt = peek(k).text;
            if (txt === '(' || txt === '{' || txt === '[' || txt === '?[') depth++;
            else if (txt === ')' || txt === '}' || txt === ']') {
              if (depth === 0) break;
              depth--;
            } else if (depth === 0) {
              if (txt === ';') break;
              if (txt === ',') break;
              if (txt === '?' && !['>', ',', ')', ']', ';', ':', '&&', '||', '==', '!=', '.'].includes(peek(k + 1).text)) tern++;
              else if (txt === ':') {
                if (tern === 0) return false; // outer ternary `cond ? (...) => ... : ...`
                tern--;
              }
            }
            k++;
            scan++;
          }
        }
        return true;
      }
    }
    return false;
  }

  function parseLambda(): Expr {
    const start = peek().start;
    if (is('[')) parseAttributes();
    let isAsync = false;
    while ((is('async') && !is('=>', 1)) || is('static')) {
      if (next().text === 'async') isAsync = true;
    }
    let params: ParamNode[] = [];
    if (is('(')) {
      const after = scanBalancedParenEnd(0);
      if (after >= 0 && is('=>', after)) {
        params = parseParamList();
      } else {
        parseTypeRef(); // explicit tuple return type
        params = parseParamList();
      }
    } else if (peek().kind === 'ident' && is('=>', 1)) {
      const p = next();
      params = [{
        kind: 'Param',
        name: p.text,
        nameSpan: { start: p.start, end: p.end },
        modifiers: [],
        attributes: [],
        start: p.start,
        end: p.end,
      }];
    } else {
      parseTypeRef(); // C# 10 explicit return type
      params = parseParamList();
    }
    expect('=>');
    const body = is('{') ? parseBlock() : parseExpr();
    return { kind: 'Lambda', isAsync, params, body, start, end: body.end };
  }

  function parseAssign(): Expr {
    // LINQ query expression: `from x in source ...` (including after `=`, `=>`, `?:`)
    if (looksLikeQueryExpr()) {
      return parseQueryExpr();
    }
    if (looksLikeLambda()) return parseLambda();
    if (eat('throw')) {
      const start = tokens[pos - 1].start;
      const expr = parseExpr();
      return { kind: 'ThrowExpr', expr, start, end: expr.end };
    }
    const left = parseTernary();
    if (ASSIGN_OPS.has(peek().text)) {
      const op = next().text;
      const right = parseExpr();
      return { kind: 'Assign', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseTernary(): Expr {
    let expr = parseNullCoalesce();
    if (eat('?')) {
      const whenTrue = parseExpr();
      expect(':');
      const whenFalse = parseExpr();
      expr = { kind: 'Ternary', cond: expr, whenTrue, whenFalse, start: expr.start, end: whenFalse.end };
    }
    return expr;
  }

  function parseNullCoalesce(): Expr {
    let left = parseOr();
    while (eat('??')) {
      const fallback: Expr = { kind: 'Literal', litKind: 'null', raw: '', start: peek().start, end: peek().start };
      const right = enter(fallback, () => (is('throw') ? parseAssign() : parseNullCoalesce()));
      left = { kind: 'Binary', op: '??', left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseOr(): Expr {
    let left = parseAnd();
    while (eat('||')) {
      const right = parseAnd();
      left = { kind: 'Binary', op: '||', left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseAnd(): Expr {
    let left = parseBitOr();
    while (eat('&&')) {
      const right = parseBitOr();
      left = { kind: 'Binary', op: '&&', left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseBitOr(): Expr {
    let left = parseBitXor();
    while (eat('|')) {
      const right = parseBitXor();
      left = { kind: 'Binary', op: '|', left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseBitXor(): Expr {
    let left = parseBitAnd();
    while (eat('^')) {
      const right = parseBitAnd();
      left = { kind: 'Binary', op: '^', left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseBitAnd(): Expr {
    let left = parseEquality();
    while (eat('&')) {
      const right = parseEquality();
      left = { kind: 'Binary', op: '&', left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseEquality(): Expr {
    let left = parseRelational();
    while (is('==') || is('!=')) {
      const op = next().text;
      const right = parseRelational();
      left = { kind: 'Binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseRelational(): Expr {
    let left = parseShift();
    while (true) {
      if (is('<') || is('>') || is('<=') || is('>=')) {
        const op = next().text;
        const right = parseShift();
        left = { kind: 'Binary', op, left, right, start: left.start, end: right.end };
      } else if (eat('is')) {
        let patternType: string | undefined;
        let varName: string | undefined;
        let varSpan: Span | undefined;
        const parseSinglePattern = () => {
          eat('not');
          const isPatternVarToken = (): boolean => {
            if (peek().kind !== 'ident') return false;
            const txt = peek().text;
            if (txt === 'and' || txt === 'or') return false;
            if (txt === 'when') {
              const after = peek(1).text;
              if (![')', '&&', '||', ';', ',', '?', '??', ':', '==', '!=', '=>', ']'].includes(after)) return false;
            }
            if (queryDepth > 0 && ['select', 'where', 'orderby', 'group', 'let', 'join', 'from', 'into', 'by', 'ascending', 'descending'].includes(txt)) {
              const after = peek(1).text;
              return ['?', '&&', '||', ')', ';', ',', '.', '==', '!=', '??', ':'].includes(after);
            }
            return true;
          };
          if (is('<') || is('>') || is('<=') || is('>=')) {
            next();
            parseShift();
            return;
          }
          if (is('null') || is('true') || is('false') || peek().kind === 'number' || peek().kind === 'string' || peek().kind === 'char' || is('-') || is('+')) {
            parseShift();
            return;
          }
          if (is('{')) {
            skipBalanced('{', '}');
            if (isPatternVarToken()) {
              const vt = next();
              varName = vt.text;
              varSpan = { start: vt.start, end: vt.end };
            }
            return;
          }
          if (is('[')) {
            skipBalanced('[', ']');
            if (isPatternVarToken()) {
              const vt = next();
              varName = vt.text;
              varSpan = { start: vt.start, end: vt.end };
            }
            return;
          }
          if (is('(')) {
            if (looksLikeCast(true)) {
              parseUnary();
            } else {
              skipBalanced('(', ')');
              // Tuple/tuple-array type pattern: `is (string?, string?)[] items` or positional pattern `(1, 2) pt`
              while (is('[') || is('?[')) {
                if (is(']', 1) || is(',', 1)) skipBalanced('[', ']');
                else break;
              }
              if (is('{')) skipBalanced('{', '}');
              if (isPatternVarToken()) {
                const vt = next();
                varName = vt.text;
                varSpan = { start: vt.start, end: vt.end };
              }
            }
            return;
          }
          const t = parseTypeRef(true);
          if (!patternType && t.text) patternType = t.text;
          if (is('(')) skipBalanced('(', ')');
          if (is('{')) skipBalanced('{', '}');
          if (isPatternVarToken()) {
            const vt = next();
            varName = vt.text;
            varSpan = { start: vt.start, end: vt.end };
          }
        };
        parseSinglePattern();
        while (is('and') || is('or')) {
          next();
          parseSinglePattern();
        }
        left = { kind: 'Is', expr: left, patternType, varName, varSpan, start: left.start, end: tokens[Math.max(0, pos - 1)].end };
      } else if (eat('as')) {
        const t = parseTypeRef();
        left = { kind: 'As', expr: left, type: t.text, start: left.start, end: t.span.end };
      } else {
        break;
      }
    }
    return left;
  }

  function parseShift(): Expr {
    let left = parseAdditive();
    while (is('<<') || is('>>') || is('>>>')) {
      const op = next().text;
      const right = parseAdditive();
      left = { kind: 'Binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseAdditive(): Expr {
    let left = parseMultiplicative();
    while (is('+') || is('-')) {
      const op = next().text;
      const right = parseMultiplicative();
      left = { kind: 'Binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseMultiplicative(): Expr {
    let left = parseRange();
    while (is('*') || is('/') || is('%')) {
      const op = next().text;
      const right = parseRange();
      left = { kind: 'Binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseRange(): Expr {
    if (eat('..')) {
      const start = tokens[pos - 1].start;
      const right = !is(']') && !is(',') && !is(')') && !is(';') && !is('}') ? parseUnary() : undefined;
      if (right) return { kind: 'Unary', op: '..', operand: right, prefix: true, start, end: right.end };
      return { kind: 'Literal', litKind: 'null', raw: '..', start, end: tokens[pos - 1].end };
    }
    let left = parseUnary();
    if (eat('..')) {
      const right = !is(']') && !is(',') && !is(')') && !is(';') && !is('}') ? parseUnary() : { kind: 'Literal' as const, litKind: 'null' as const, raw: '', start: peek().start, end: peek().start };
      left = { kind: 'Binary', op: '..', left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseUnary(): Expr {
    const start = peek().start;
    const fallback = (): Expr => ({ kind: 'Literal', litKind: 'null', raw: '', start: peek().start, end: peek().start });
    if (
      is('await')
      && !ASSIGN_OPS.has(peek(1).text)
      && !['.', '?.', ')', ',', ';', ']', '}', '==', '!=', '&&', '||', '<', '>', '<=', '>=', '?', '??', ':', '[', '?[', '++', '--', 'as', 'is'].includes(peek(1).text)
    ) {
      next();
      const expr = enter(fallback(), () => parseUnary());
      return { kind: 'Await', expr, start, end: expr.end };
    }
    if (is('+') || is('-') || is('!') || is('~') || is('++') || is('--') || is('^') || is('&') || is('*') || is('ref')) {
      const op = next().text;
      const operand = enter(fallback(), () => parseUnary());
      return { kind: 'Unary', op, operand, prefix: true, start, end: operand.end };
    }
    // Cast `(Type)expr`
    if (is('(') && looksLikeCast()) {
      next(); // (
      const t = parseTypeRef();
      expect(')');
      const expr = enter(fallback(), () => parseUnary());
      return { kind: 'Cast', type: t.text, expr, start, end: expr.end };
    }
    return parsePostfix();
  }

  function looksLikeCast(inIsPattern = false): boolean {
    const saved = pos;
    const savedGt = pendingGt;
    const prevLimit = specLimit;
    specLimit = prevLimit >= 0 ? Math.min(prevLimit, pos + 128) : pos + 128;
    try {
      if (!eat('(')) return false;
      if (!isIdentLike(peek()) && !is('(') && !(is('delegate') && is('*', 1))) return false;
      const t = parseTypeRef();
      if (!t.text || !eat(')')) return false;
      const nextTok = peek();
      if (t.text.endsWith('*') || t.text.startsWith('delegate*') || PRIMITIVE_TYPES.has(t.text.replace(/\?$/, ''))) {
        if (nextTok.kind === 'eof') return false;
        if ([';', ',', ')', '}', ']', '.', '=>', ':', '?', '??', '==', '!=', '&&', '||', '<', '>', '<=', '>=', 'is', 'as'].includes(nextTok.text)) return false;
        if (inIsPattern && (nextTok.text === 'or' || nextTok.text === 'and')) return false;
        return true;
      }
      if (nextTok.text === '[') {
        // C# 12 cast to collection expression: `(IEnumerable<T>?)[]`, `(int[])[1, 2]`, `(MyList)[]`, `(MyList)[.. items]`
        // Keep `(expr)[0]` as an Index expression on a plain parenthesized identifier.
        if (t.text.includes('<') || t.text.includes('?') || t.text.includes('[') || t.text.endsWith('*') || PRIMITIVE_TYPES.has(t.text)) {
          return true;
        }
        return is(']', 1) || is('..', 1);
      }
      return nextTok.kind === 'ident' || nextTok.kind === 'number' || nextTok.kind === 'string' || nextTok.kind === 'char'
        || PRIMITIVE_TYPES.has(nextTok.text)
        || nextTok.text === '(' || nextTok.text === 'new' || nextTok.text === 'this' || nextTok.text === 'base' || nextTok.text === 'await'
        || nextTok.text === 'null' || nextTok.text === 'true' || nextTok.text === 'false' || nextTok.text === 'default'
        || nextTok.text === 'checked' || nextTok.text === 'unchecked' || nextTok.text === 'unsafe' || nextTok.text === 'nameof'
        || nextTok.text === 'typeof' || nextTok.text === 'sizeof' || nextTok.text === 'stackalloc'
        || nextTok.text === 'delegate' || nextTok.text === 'static'
        || nextTok.text === '~' || nextTok.text === '!';
    } finally {
      specLimit = prevLimit;
      pos = saved;
      pendingGt = savedGt;
    }
  }

  function parseArgList(): ArgNode[] {
    const args: ArgNode[] = [];
    if (!eat('(')) return args;
    while (!atEnd() && !is(')')) {
      const start = peek().start;
      let name: string | undefined;
      let nameSpan: Span | undefined;
      if ((peek().kind === 'ident' || peek().kind === 'keyword') && is(':', 1)) {
        const nt = next();
        name = nt.text;
        nameSpan = { start: nt.start, end: nt.end };
        next(); // :
      }
      let modifier: string | undefined;
      let declType: string | undefined;
      if (is('ref') || is('out') || is('in')) {
        modifier = next().text;
        // `out var x`, `out int x`, `out string? x`, `out List<int> x`
        if (modifier === 'out') {
          const saved = pos;
          const savedGt = pendingGt;
          const savedErrs = errors.length;
          if (is('var')) {
            next();
            declType = 'var';
          } else if (isIdentLike(peek()) || is('(') || (is('delegate') && is('*', 1))) {
            const prevLimit = specLimit;
            specLimit = prevLimit >= 0 ? Math.min(prevLimit, pos + 128) : pos + 128;
            let t: { text: string; span: Span };
            try {
              t = parseTypeRef();
            } finally {
              specLimit = prevLimit;
            }
            if (t.text && peek().kind === 'ident') {
              declType = t.text;
            } else {
              pos = saved;
              pendingGt = savedGt;
              errors.length = savedErrs;
            }
          }
        }
      }
      const expr = parseExpr();
      args.push({ kind: 'Arg', name, nameSpan, modifier, declType, expr, start, end: expr.end });
      if (!eat(',')) break;
    }
    expect(')');
    return args;
  }

  function parsePostfix(): Expr {
    let expr = parsePrimary();
    while (!atEnd()) {
      if (is('.') || is('?.') || is('::') || is('->') || (is('?') && is('.', 1))) {
        const op = is('?') && is('.', 1) ? (next(), next(), '?.') : next().text;
        if (peek().kind === 'ident' || peek().kind === 'keyword') {
          const m = next();
          expr = {
            kind: 'Member',
            object: expr,
            member: m.text,
            memberSpan: { start: m.start, end: m.end },
            nullConditional: op === '?.',
            start: expr.start,
            end: m.end,
          };
        } else {
          // Incomplete member access like `user.` during completion
          expr = {
            kind: 'Member',
            object: expr,
            member: '',
            memberSpan: { start: peek().start, end: peek().start },
            nullConditional: op === '?.',
            start: expr.start,
            end: tokens[Math.max(0, pos - 1)].end,
          };
          break;
        }
      } else if (is('<')) {
        const afterIdx = scanGenericArgListEnd(0, true);
        const afterTok = afterIdx >= 0 ? peek(afterIdx).text : '';
        if (afterIdx >= 0 && (afterTok === '(' || afterTok === '.' || afterTok === ')' || afterTok === ',' || afterTok === ';' || afterTok === ']' || afterTok === '}' || afterTok === ':')) {
          const taText = parseTypeArgListText();
          const typeArgs = taText.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
          if (is('(')) {
            const args = parseArgList();
            expr = { kind: 'Call', callee: expr, typeArgs, args, start: expr.start, end: tokens[Math.max(0, pos - 1)].end };
          } else {
            // Generic type qualifier (`Policy<int>.Handle`) or generic method group (`GetAttribute<T>`)
            // Keep `expr`'s exact identifier span so hovering type arguments resolves the type argument itself.
          }
        } else {
          break;
        }
      } else if (is('(')) {
        const args = parseArgList();
        expr = { kind: 'Call', callee: expr, args, start: expr.start, end: tokens[Math.max(0, pos - 1)].end };
      } else if (is('[') || is('?[')) {
        const nc = next().text === '?[';
        const args: ArgNode[] = [];
        while (!atEnd() && !is(']')) {
          const as = peek().start;
          let name: string | undefined;
          let nameSpan: Span | undefined;
          if ((peek().kind === 'ident' || peek().kind === 'keyword') && is(':', 1)) {
            const nt = next();
            name = nt.text;
            nameSpan = { start: nt.start, end: nt.end };
            next(); // :
          }
          const e = parseExpr();
          args.push({ kind: 'Arg', name, nameSpan, expr: e, start: as, end: e.end });
          if (!eat(',')) break;
        }
        const close = expect(']');
        expr = { kind: 'Index', object: expr, args, nullConditional: nc, start: expr.start, end: close.end };
      } else if (is('++') || is('--')) {
        const op = next();
        expr = { kind: 'Unary', op: op.text, operand: expr, prefix: false, start: expr.start, end: op.end };
      } else if (is('!') && !is('=', 1)) {
        // Null-forgiving operator `expr!`
        const bang = next();
        expr = { kind: 'Unary', op: '!', operand: expr, prefix: false, start: expr.start, end: bang.end };
      } else if (is('switch') && is('{', 1)) {
        next(); // switch
        next(); // {
        const arms: SwitchArm[] = [];
        while (!atEnd() && !is('}')) {
          const armStart = peek().start;
          const patStartIdx = pos;
          // Scan pattern tokens until `when` or `=>`
          while (!atEnd() && !is('=>') && !is('when') && !is('}')) {
            if (is('{')) skipBalanced('{', '}');
            else if (is('[')) skipBalanced('[', ']');
            else if (is('(')) skipBalanced('(', ')');
            else next();
          }
          const patEndIdx = pos;
          let patternType: string | undefined;
          let varName: string | undefined;
          let varSpan: Span | undefined;
          if (patEndIdx - patStartIdx >= 2) {
            const lastTok = tokens[patEndIdx - 1];
            const prevTok = tokens[patEndIdx - 2];
            if (
              lastTok.kind === 'ident'
              && lastTok.text !== '_'
              && lastTok.text !== 'and'
              && lastTok.text !== 'or'
              && lastTok.text !== 'not'
              && prevTok.text !== '.'
              && prevTok.text !== '::'
              && prevTok.text !== 'and'
              && prevTok.text !== 'or'
            ) {
              varName = lastTok.text;
              varSpan = { start: lastTok.start, end: lastTok.end };
              // Capture leading type name (before `{`, `(`, or variable name)
              const firstTok = tokens[patStartIdx];
              if (firstTok.text === 'var') {
                patternType = 'var';
              } else if (firstTok.kind === 'ident' || (firstTok.kind === 'keyword' && PRIMITIVE_TYPES.has(firstTok.text))) {
                let typeEnd = patStartIdx + 1;
                let angle = 0;
                while (typeEnd < patEndIdx - 1) {
                  const tt = tokens[typeEnd].text;
                  if (tt === '<') angle++;
                  else if (tt === '>') angle = Math.max(0, angle - 1);
                  else if (angle === 0 && (tt === '{' || tt === '(' || tt === '[' || tt === 'and' || tt === 'or')) break;
                  typeEnd++;
                }
                const rawTy = src.slice(firstTok.start, tokens[typeEnd - 1].end).trim();
                if (rawTy) patternType = rawTy;
              }
            }
          }
          let when: Expr | undefined;
          if (eat('when')) {
            when = enter<Expr>({ kind: 'Literal', litKind: 'null', raw: '', start: peek().start, end: peek().end }, () => parseTernary());
          }
          if (eat('=>')) {
            const result = parseExpr();
            arms.push({ kind: 'SwitchArm', patternType, varName, varSpan, when, result, start: armStart, end: result.end });
          } else {
            break;
          }
          eat(',');
        }
        const close = expect('}');
        expr = { kind: 'SwitchExpr', expr, arms, start: expr.start, end: close.end };
      } else if (is('with') && is('{', 1)) {
        next(); // with
        skipBalanced('{', '}');
        expr = { kind: 'Unary', op: 'with', operand: expr, prefix: false, start: expr.start, end: tokens[Math.max(0, pos - 1)].end };
      } else {
        break;
      }
    }
    return expr;
  }

  function parseInitializerList(): Expr[] {
    const out: Expr[] = [];
    if (!eat('{')) return out;
    while (!atEnd() && !is('}')) {
      const before = pos;
      if (is('{')) {
        // Nested collection initializer `{ key, val }`
        skipBalanced('{', '}');
      } else {
        out.push(parseExpr());
      }
      eat(',');
      if (pos === before) next();
    }
    expect('}');
    return out;
  }

  function isTupleArrayNew(): boolean {
    if (!is('(')) return false;
    let i = 1;
    let parens = 1;
    while (i < 64 && pos + i < tokens.length - 1 && parens > 0) {
      const t = peek(i);
      if (t.text === '(') parens++;
      else if (t.text === ')') parens--;
      i++;
    }
    return parens === 0 && (is('[', i) || is('?[', i) || (is('?', i) && is('[', i + 1)));
  }

  function parsePrimary(): Expr {
    const t = peek();
    if (t.kind === 'number') {
      next();
      return { kind: 'Literal', litKind: 'number', raw: t.text, start: t.start, end: t.end };
    }
    if (t.kind === 'string') {
      next();
      return { kind: 'Literal', litKind: 'string', raw: t.text, start: t.start, end: t.end };
    }
    if (t.kind === 'char') {
      next();
      return { kind: 'Literal', litKind: 'char', raw: t.text, start: t.start, end: t.end };
    }
    if (is('true') || is('false')) {
      next();
      return { kind: 'Literal', litKind: 'bool', raw: t.text, start: t.start, end: t.end };
    }
    if (is('null')) {
      next();
      return { kind: 'Literal', litKind: 'null', raw: 'null', start: t.start, end: t.end };
    }
    if (is('this') || is('base')) {
      next();
      return { kind: 'Ident', name: t.text, start: t.start, end: t.end };
    }
    if (
      is('delegate')
      || ((is('async') || is('static')) && (is('delegate', 1) || ((is('async', 1) || is('static', 1)) && is('delegate', 2))))
    ) {
      let isAsync = false;
      while (is('async') || is('static')) {
        if (next().text === 'async') isAsync = true;
      }
      expect('delegate');
      const params = is('(') ? parseParamList() : [];
      const body = is('{') ? parseBlock() : { kind: 'Block' as const, stmts: [], start: peek().start, end: peek().start };
      return { kind: 'Lambda', isAsync, params, body, start: t.start, end: body.end };
    }
    if ((is('checked') || is('unchecked') || is('unsafe')) && is('(', 1)) {
      next();
      expect('(');
      const inner = parseExpr();
      const close = expect(')');
      return { ...inner, start: t.start, end: close.end };
    }
    if (is('nameof') && is('(', 1)) {
      next();
      expect('(');
      const target = parseExpr();
      const close = expect(')');
      return { kind: 'NameOf', target, start: t.start, end: close.end };
    }
    if (eat('typeof')) {
      expect('(');
      const ty = parseTypeRef();
      const close = expect(')');
      return { kind: 'TypeOf', type: ty.text, start: t.start, end: close.end };
    }
    if (eat('sizeof')) {
      expect('(');
      const ty = parseTypeRef();
      const close = expect(')');
      return { kind: 'TypeOf', type: ty.text, isSizeOf: true, start: t.start, end: close.end };
    }
    if (eat('default')) {
      let type: string | undefined;
      if (eat('(')) {
        type = parseTypeRef().text;
        expect(')');
      }
      return { kind: 'Default', type, start: t.start, end: tokens[Math.max(0, pos - 1)].end };
    }
    if (eat('new')) {
      // Distinguish tuple array creation `new (string A, int B)[] { ... }` from target-typed `new(...)`
      if (is('(') && !isTupleArrayNew()) {
        const args = parseArgList();
        const initializer = is('{') ? parseInitializerList() : undefined;
        return { kind: 'New', args, initializer, start: t.start, end: tokens[Math.max(0, pos - 1)].end };
      }
      if (is('{')) {
        const initializer = parseInitializerList();
        return { kind: 'New', isAnonymous: true, args: [], initializer, start: t.start, end: tokens[Math.max(0, pos - 1)].end };
      }
      if (is('[')) {
        skipBalanced('[', ']');
        const initializer = is('{') ? parseInitializerList() : undefined;
        return { kind: 'New', type: 'Array', args: [], initializer, start: t.start, end: tokens[Math.max(0, pos - 1)].end };
      }
      const typeRef = parseTypeRef();
      let args: ArgNode[] = [];
      let isArrayNew = false;
      if (is('(')) args = parseArgList();
      else if (is('[') || is('?[')) {
        isArrayNew = true;
        if (is('?[')) typeRef.text += '?';
        skipBalanced('[', ']');
        while (is('[')) skipBalanced('[', ']');
      }
      const initializer = is('{') ? parseInitializerList() : undefined;
      const resolvedNewType = typeRef.text ? (isArrayNew && !typeRef.text.endsWith('[]') ? `${typeRef.text}[]` : typeRef.text) : undefined;
      return {
        kind: 'New',
        type: resolvedNewType,
        typeSpan: typeRef.text ? typeRef.span : undefined,
        args,
        initializer,
        start: t.start,
        end: tokens[Math.max(0, pos - 1)].end,
      };
    }
    if (eat('stackalloc')) {
      const ty = parseTypeRef();
      if (is('[') || is('?[')) skipBalanced('[', ']');
      const initializer = is('{') ? parseInitializerList() : undefined;
      return { kind: 'New', type: ty.text, args: [], initializer, start: t.start, end: tokens[Math.max(0, pos - 1)].end };
    }
    // Array initializer expression `{ a, b, c }`
    if (is('{')) {
      const elements = parseInitializerList();
      return { kind: 'Collection', elements, start: t.start, end: tokens[Math.max(0, pos - 1)].end };
    }
    // Collection expression (C# 12+): `[1, 2, ..other]`
    if (eat('[')) {
      const elements: Expr[] = [];
      while (!atEnd() && !is(']')) {
        eat('..');
        elements.push(parseExpr());
        if (!eat(',')) break;
      }
      const close = expect(']');
      return { kind: 'Collection', elements, isBracket: true, start: t.start, end: close.end };
    }
    // Parenthesized expression or tuple `(a, b)` / `(Id: 1, Name: "Ada")`
    if (eat('(')) {
      if (eat(')')) {
        return { kind: 'Tuple', elements: [], start: t.start, end: tokens[pos - 1].end };
      }
      const elements: { name?: string; expr: Expr }[] = [];
      while (!atEnd() && !is(')')) {
        let name: string | undefined;
        if (peek().kind === 'ident' && is(':', 1)) {
          name = next().text;
          next(); // :
        }
        const e = parseExpr();
        elements.push({ name, expr: e });
        if (!eat(',')) break;
      }
      const close = expect(')');
      if (elements.length === 1 && !elements[0].name) {
        return { ...elements[0].expr, start: t.start, end: close.end };
      }
      return { kind: 'Tuple', elements, start: t.start, end: close.end };
    }

    if (t.kind === 'ident' || (t.kind === 'keyword' && PRIMITIVE_TYPES.has(t.text))) {
      next();
      return { kind: 'Ident', name: t.text, start: t.start, end: t.end };
    }

    // Error recovery: do not stall
    if (!atEnd()) {
      err(`Unexpected token '${t.text}'`, t);
      next();
    }
    return { kind: 'Literal', litKind: 'null', raw: '', start: t.start, end: t.end };
  }

  function looksLikeTopDecl(): boolean {
    let off = 0;
    while (is('[', off) && off < 128) {
      let br = 1;
      off++;
      while (pos + off < tokens.length - 1 && br > 0 && off < 128) {
        const t = peek(off).text;
        if (t === '[') br++;
        else if (t === ']') br--;
        off++;
      }
      if (br !== 0) return false;
    }
    if (is('[', off)) return false;
    while (off < 128 && (MODIFIERS.has(peek(off).text) || is('closed', off) || is('safe', off))) off++;
    return is('class', off) || is('struct', off) || is('interface', off) || is('enum', off) || is('record', off)
      || is('delegate', off) || is('namespace', off)
      || (is('extension', off) && is('(', off + 1))
      || (is('union', off) && peek(off + 1).kind === 'ident' && (is('(', off + 2) || is('<', off + 2) || is('{', off + 2) || is(':', off + 2) || is(';', off + 2)));
  }

  // Top-level CompilationUnit
  const usings: UsingDecl[] = [];
  const attributes: AttributeNode[] = [];
  const members: Decl[] = [];
  const topLevelStmts: Stmt[] = [];

  while (!atEnd()) {
    const before = pos;
    if (is('global') && is('using', 1)) {
      const gs = next().start;
      usings.push(parseUsingDecl(true, gs));
      continue;
    }
    if (looksLikeUsingDirective()) {
      usings.push(parseUsingDecl(false, peek().start));
      continue;
    }
    if (is('[') && (is('assembly', 1) || is('module', 1)) && is(':', 2)) {
      attributes.push(...parseAttributes());
      continue;
    }
    if (is('namespace')) {
      members.push(parseNamespaceDecl());
      continue;
    }
    // Check if top-level type/delegate declaration (bounded lookahead prevents O(N^2) backtracking on top-level statements)
    if (looksLikeTopDecl()) {
      const saved = pos;
      const decl = parseTopOrNamespaceMember();
      if (decl) {
        members.push(decl);
        continue;
      }
      pos = saved;
    }
    topLevelStmts.push(parseStmt());
    if (pos === before) next();
  }

  const ast: CompilationUnit = {
    kind: 'CompilationUnit',
    usings,
    attributes,
    members,
    topLevelStmts,
    start: 0,
    end: src.length,
  };

  return { ast, tokens, comments, errors };
}

/**
 * C# compile-time rules that apply to syntactically valid trees.
 */
import type { CompilationUnit, Decl, MethodDecl, ParamNode, ParseError, TypeDecl } from './ast';
import { walk } from './ast';

export function compileErrors(ast: CompilationUnit): ParseError[] {
  const errors: ParseError[] = [];

  function checkParams(params: readonly ParamNode[]): void {
    const seen = new Set<string>();
    for (const p of params) {
      if (p.name === '_') continue;
      if (seen.has(p.name)) {
        errors.push({
          message: `The parameter name '${p.name}' is a duplicate`,
          start: p.nameSpan.start,
          end: p.nameSpan.end,
        });
      }
      seen.add(p.name);
    }
  }

  function checkMethodBody(m: MethodDecl): void {
    checkParams(m.params);
    const isAsync = m.modifiers.includes('async');
    if (!isAsync && (m.body || m.exprBody)) {
      const root = m.body ?? m.exprBody!;
      walk(root, (node) => {
        // Do not descend into nested async lambdas or local functions
        if (node.kind === 'Lambda' && node.isAsync) return false;
        if (node.kind === 'LocalFunc' && node.modifiers.includes('async')) return false;
        if (node.kind === 'Await') {
          errors.push({
            message: `The 'await' operator can only be used within an async method`,
            start: node.start,
            end: node.start + 5,
          });
        }
      });
    }
  }

  function checkType(td: TypeDecl): void {
    const isStatic = td.modifiers.includes('static') && td.name !== '$extension';
    const isAbstract = td.modifiers.includes('abstract') || td.typeKind === 'interface';
    const isSealed = td.modifiers.includes('sealed');

    if (isAbstract && (isSealed || isStatic) && td.typeKind === 'class') {
      errors.push({
        message: `'${td.name}': an abstract class cannot be sealed or static`,
        start: td.nameSpan.start,
        end: td.nameSpan.end,
      });
    }

    if (isStatic && td.bases.length > 0) {
      errors.push({
        message: `Static class '${td.name}' cannot derive from type '${td.bases[0].name}'`,
        start: td.bases[0].span.start,
        end: td.bases[0].span.end,
      });
    }

    if (td.primaryParams) checkParams(td.primaryParams);

    const seenFieldsProps = new Set<string>();
    for (const m of td.members) {
      if (m.kind === 'Type') {
        checkType(m);
      } else if (m.kind === 'Method') {
        checkMethodBody(m);
        if (m.modifiers.includes('abstract') && !isAbstract && !td.modifiers.includes('partial')) {
          errors.push({
            message: `'${td.name}.${m.name}' is abstract but it is contained in non-abstract type '${td.name}'`,
            start: m.nameSpan.start,
            end: m.nameSpan.end,
          });
        }
        if (isStatic && !m.modifiers.includes('static') && !m.isOperator) {
          errors.push({
            message: `'${m.name}': cannot declare instance members in a static class`,
            start: m.nameSpan.start,
            end: m.nameSpan.end,
          });
        }
      } else if (m.kind === 'Constructor') {
        checkParams(m.params);
      } else if (m.kind === 'Property' || m.kind === 'Field') {
        const isExtProp = m.kind === 'Property' && m.extensionTarget !== undefined;
        const isIndexer = m.kind === 'Property' && m.isIndexer;
        if (m.name && !isExtProp && !isIndexer && seenFieldsProps.has(m.name) && !m.modifiers.includes('partial')) {
          errors.push({
            message: `Type '${td.name}' already contains a definition for '${m.name}'`,
            start: m.nameSpan.start,
            end: m.nameSpan.end,
          });
        }
        if (m.name && !isExtProp) seenFieldsProps.add(m.name);
        if (isStatic && !isExtProp && !m.modifiers.includes('static') && !m.modifiers.includes('const')) {
          errors.push({
            message: `'${m.name}': cannot declare instance members in a static class`,
            start: m.nameSpan.start,
            end: m.nameSpan.end,
          });
        }
      }
    }
  }

  function visitDecl(d: Decl): void {
    if (d.kind === 'Namespace') {
      for (const m of d.members) visitDecl(m);
    } else if (d.kind === 'Type') {
      checkType(d);
    }
  }

  for (const m of ast.members) visitDecl(m);
  return errors;
}

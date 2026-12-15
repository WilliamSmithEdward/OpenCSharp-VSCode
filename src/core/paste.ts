/**
 * Determines which `using` directives pasted C# code needs in the destination file.
 */
import { addUsingEdit } from './actions';
import { lex } from './lexer';
import type { Doc, Service, TextEdit } from './service';

function withParentNamespaces(namespaces: readonly string[]): string[] {
  const out: string[] = [];
  for (const ns of namespaces) {
    let cur = ns;
    while (cur) {
      out.push(cur);
      const dot = cur.lastIndexOf('.');
      cur = dot > 0 ? cur.slice(0, dot) : '';
    }
  }
  return out;
}

export function pasteUsingEdits(fromDoc: Doc, copiedText: string, toDoc: Doc, service: Service): TextEdit[] {
  const { tokens } = lex(copiedText);
  const existing = new Set<string>([
    ...withParentNamespaces(toDoc.info.namespaces),
    ...toDoc.info.usings.filter((u) => !u.alias && !u.isStatic).map((u) => u.target),
    ...service.index.globalUsings,
  ]);
  const inScopeFrom = new Set<string>([
    ...withParentNamespaces(fromDoc.info.namespaces),
    ...fromDoc.info.usings.filter((u) => !u.alias && !u.isStatic).map((u) => u.target),
    ...service.index.globalUsings,
  ]);
  const needed = new Set<string>();
  const checkedTypes = new Set<string>();
  const checkedAttrs = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== 'ident') continue;
    const prev = i > 0 ? tokens[i - 1].text : '';
    if (prev === '.' || prev === '?.' || prev === '::') continue;
    const isAttrPos = prev === '[' || prev === ',';
    const seenSet = isAttrPos ? checkedAttrs : checkedTypes;
    if (seenSet.has(tok.text)) continue;
    seenSet.add(tok.text);
    let sym = isAttrPos && checkedTypes.has(tok.text)
      ? undefined
      : service.index.resolveType(tok.text, fromDoc.info, fromDoc.info.namespaces[0]);
    checkedTypes.add(tok.text);
    if (!sym && isAttrPos) {
      sym = service.index.resolveType(`${tok.text}Attribute`, fromDoc.info, fromDoc.info.namespaces[0]);
    }
    if (sym && sym.namespace && inScopeFrom.has(sym.namespace) && !existing.has(sym.namespace)) {
      needed.add(sym.namespace);
    }
  }

  const sorted = [...needed].sort();
  if (sorted.length === 0) return [];
  const first = addUsingEdit(toDoc, sorted[0]);
  if (!first) return [];
  if (sorted.length === 1) return [first];
  const combined = sorted.map((ns) => `using ${ns};`).join('\n') + '\n';
  const needsLeadingNl = first.newText.startsWith('\n');
  const needsTrailingNl = first.newText.endsWith('\n\n');
  return [{ span: first.span, newText: `${needsLeadingNl ? '\n' : ''}${combined}${needsTrailingNl ? '\n' : ''}` }];
}

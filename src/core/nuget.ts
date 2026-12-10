/**
 * Zero-dependency parser for NuGet `.xml` documentation files
 * (`~/.nuget/packages/<id>/<version>/lib/<tfm>/*.xml`).
 * Turns public `T:`, `M:`, `P:`, `F:`, and `E:` XML doc entries into indexed `Sym` stubs.
 */
import type { FileInfo, ParamSym, Sym } from './symbols';
import { parseXmlDoc } from './xmldoc';

function cleanClrType(raw: string, typeParams?: readonly string[]): string {
  return raw
    .replace(/``(\d+)/g, (_, i: string) => (i === '0' ? 'T' : `T${i}`))
    .replace(/(^|[{,<(\s])`(\d+)/g, (_, pre: string, i: string) => `${pre}${typeParams?.[Number(i)] ?? (i === '0' ? 'T' : `T${i}`)}`)
    .replace(/`\d+/g, '')
    .replace(/\{/g, '<')
    .replace(/\}/g, '>')
    .replace(/@$/, '')
    .replace(/\b(?:[A-Za-z_]\w*\.)+([A-Za-z_]\w*)/g, '$1');
}

function splitParamTypes(sig: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < sig.length; i++) {
    const ch = sig[i];
    if (ch === '{' || ch === '<' || ch === '[') depth++;
    else if (ch === '}' || ch === '>' || ch === ']') depth--;
    if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseNugetXml(xml: string, uri: string): FileInfo {
  const types = new Map<string, Sym>();
  const namespaces = new Set<string>();
  const span0 = { start: 0, end: 0 };

  const ensureType = (fqn: string): Sym => {
    const cleanFqn = fqn.replace(/`\d+/g, '');
    let t = types.get(cleanFqn);
    if (!t) {
      const dot = cleanFqn.lastIndexOf('.');
      const ns = dot > 0 ? cleanFqn.slice(0, dot) : '';
      const name = dot > 0 ? cleanFqn.slice(dot + 1) : cleanFqn;
      if (ns) namespaces.add(ns);
      t = {
        kind: 'class',
        name,
        fqn: cleanFqn,
        namespace: ns,
        uri,
        span: span0,
        nameSpan: span0,
        modifiers: ['public'],
        members: [],
        attributes: [],
      };
      types.set(cleanFqn, t);
    }
    return t;
  };

  for (const m of xml.matchAll(/<member\s+name="([TMPFE]):([^"]+)"\s*>([\s\S]*?)<\/member>/gi)) {
    const prefix = m[1].toUpperCase();
    const fullName = m[2];
    const body = m[3];
    const doc = parseXmlDoc(body);

    if (prefix === 'T') {
      const t = ensureType(fullName);
      t.doc = doc;
      if (doc.typeParams.size > 0 && !t.typeParams) {
        t.typeParams = [...doc.typeParams.keys()];
      }
      if (t.name.startsWith('I') && t.name.length > 1 && /[A-Z]/.test(t.name[1])) {
        t.kind = 'interface';
      }
      continue;
    }

    // Member: split optional `(paramTypes)` and conversion return `~ReturnType` from member FQN
    const paren = fullName.indexOf('(');
    const closeParen = paren >= 0 ? fullName.lastIndexOf(')') : -1;
    const head = paren >= 0 ? fullName.slice(0, paren) : fullName;
    const paramsRaw = paren >= 0 && closeParen > paren ? fullName.slice(paren + 1, closeParen) : '';
    const tilde = closeParen >= 0 ? fullName.indexOf('~', closeParen) : -1;
    const returnRaw = tilde >= 0 ? fullName.slice(tilde + 1) : '';
    const lastDot = head.lastIndexOf('.');
    if (lastDot <= 0) continue;

    const ownerFqn = head.slice(0, lastDot);
    const rawMemberName = head.slice(lastDot + 1).replace(/``\d+/g, '');
    if (rawMemberName === '#cctor' || (rawMemberName.includes('#') && rawMemberName !== '#ctor')) continue;
    const owner = ensureType(ownerFqn);

    if (prefix === 'M') {
      const isCtor = rawMemberName === '#ctor';
      const paramTypes = paramsRaw ? splitParamTypes(paramsRaw) : [];
      const docParamNames = [...doc.params.keys()];
      const params: ParamSym[] = paramTypes.map((pt, idx) => ({
        name: docParamNames[idx] ?? `arg${idx + 1}`,
        type: cleanClrType(pt, owner.typeParams),
        hasDefault: false,
        modifiers: pt.endsWith('@') ? ['ref'] : [],
      }));
      owner.members!.push({
        kind: isCtor ? 'constructor' : 'method',
        name: isCtor ? owner.name : rawMemberName,
        fqn: isCtor ? `${owner.fqn}..ctor` : `${owner.fqn}.${rawMemberName}`,
        namespace: owner.namespace,
        container: owner.fqn,
        uri,
        span: span0,
        nameSpan: span0,
        modifiers: ['public'],
        type: isCtor ? undefined : (returnRaw ? cleanClrType(returnRaw, owner.typeParams) : 'object'),
        params,
        doc,
        attributes: [],
      });
    } else if (prefix === 'P' || prefix === 'F' || prefix === 'E') {
      const kind = prefix === 'P' ? 'property' : prefix === 'E' ? 'event' : 'field';
      owner.members!.push({
        kind,
        name: rawMemberName,
        fqn: `${owner.fqn}.${rawMemberName}`,
        namespace: owner.namespace,
        container: owner.fqn,
        uri,
        span: span0,
        nameSpan: span0,
        modifiers: ['public'],
        type: 'object',
        doc,
        attributes: [],
      });
    }
  }

  return {
    uri,
    isStub: true,
    namespaces: [...namespaces],
    usings: [],
    globalUsings: [],
    symbols: [...types.values()],
    keys: [],
  };
}

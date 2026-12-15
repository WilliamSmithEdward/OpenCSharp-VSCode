/**
 * Zero-dependency parser for NuGet `.xml` documentation files
 * (`~/.nuget/packages/<id>/<version>/lib/<tfm>/*.xml`).
 * Turns public `T:`, `M:`, `P:`, `F:`, and `E:` XML doc entries into indexed `Sym` stubs.
 */
import { detach, detachDoc, type FileInfo, type ParamSym, type Sym } from './symbols';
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
  const safeUri = detach(uri);

  const ensureType = (fqn: string): Sym => {
    const cleanFqn = detach(fqn.replace(/`\d+/g, ''));
    let t = types.get(cleanFqn);
    if (!t) {
      const dot = cleanFqn.lastIndexOf('.');
      const ns = dot > 0 ? detach(cleanFqn.slice(0, dot)) : '';
      const name = dot > 0 ? detach(cleanFqn.slice(dot + 1)) : cleanFqn;
      if (ns) namespaces.add(ns);
      t = {
        kind: 'class',
        name,
        fqn: cleanFqn,
        namespace: ns,
        uri: safeUri,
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

  // Linear-time `<member name="X:...">...</member>` scanner (avoids quadratic regex backtracking on unclosed tags)
  const lower = xml.toLowerCase();
  let scanPos = 0;
  while (scanPos < xml.length) {
    const openIdx = lower.indexOf('<member', scanPos);
    if (openIdx < 0) break;
    const afterTag = openIdx + 7;
    if (afterTag >= xml.length || !/\s/.test(xml[afterTag])) {
      scanPos = afterTag;
      continue;
    }
    const openEnd = xml.indexOf('>', afterTag);
    if (openEnd < 0) break;
    const closeIdx = lower.indexOf('</member>', openEnd + 1);
    if (closeIdx < 0) break;
    scanPos = closeIdx + 9;

    const header = xml.slice(afterTag, openEnd);
    const nameMatch = /\bname\s*=\s*"([TMPFE]):([^"]+)"/i.exec(header);
    if (!nameMatch) continue;
    const prefix = nameMatch[1].toUpperCase();
    const fullName = nameMatch[2];
    const body = xml.slice(openEnd + 1, closeIdx);
    const doc = detachDoc(parseXmlDoc(body))!;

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
    const rawMemberName = detach(head.slice(lastDot + 1).replace(/``\d+/g, ''));
    if (rawMemberName === '#cctor' || (rawMemberName.includes('#') && rawMemberName !== '#ctor')) continue;
    const owner = ensureType(ownerFqn);

    if (prefix === 'M') {
      const isCtor = rawMemberName === '#ctor';
      const paramTypes = paramsRaw ? splitParamTypes(paramsRaw) : [];
      const docParamNames = [...doc.params.keys()];
      const params: ParamSym[] = paramTypes.map((pt, idx) => ({
        name: detach(docParamNames[idx] ?? `arg${idx + 1}`),
        type: detach(cleanClrType(pt, owner.typeParams)),
        hasDefault: false,
        modifiers: pt.endsWith('@') ? ['ref'] : [],
      }));
      owner.members!.push({
        kind: isCtor ? 'constructor' : 'method',
        name: isCtor ? owner.name : rawMemberName,
        fqn: isCtor ? `${owner.fqn}..ctor` : `${owner.fqn}.${rawMemberName}`,
        namespace: owner.namespace,
        container: owner.fqn,
        uri: safeUri,
        span: span0,
        nameSpan: span0,
        modifiers: ['public'],
        type: isCtor ? undefined : (returnRaw ? detach(cleanClrType(returnRaw, owner.typeParams)) : 'object'),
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
        uri: safeUri,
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
    uri: safeUri,
    isStub: true,
    namespaces: [...namespaces],
    usings: [],
    globalUsings: [],
    symbols: [...types.values()],
    keys: [],
  };
}

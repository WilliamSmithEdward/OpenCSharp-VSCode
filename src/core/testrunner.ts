/**
 * Test discovery and result parsing for xUnit, NUnit, and MSTest via `dotnet test`.
 */
import type { Span } from './ast';
import type { FileInfo } from './symbols';

export interface DiscoveredTest {
  id: string;
  fqn: string;
  className: string;
  methodName: string;
  framework: 'xunit' | 'nunit' | 'mstest';
  uri: string;
  span: Span;
}

export interface TrxResult {
  testName: string;
  outcome: 'Passed' | 'Failed' | 'Skipped';
  durationMs: number;
  message?: string;
}

export function discoverTests(info: FileInfo): DiscoveredTest[] {
  if (info.isStub) return [];
  const out: DiscoveredTest[] = [];
  const visitType = (sym: FileInfo['symbols'][number]): void => {
    if (sym.kind !== 'class' && sym.kind !== 'record') return;
    for (const m of sym.members ?? []) {
      if (m.kind === 'method' && m.isTest && m.testFramework) {
        const fqn = `${sym.fqn}.${m.name}`;
        out.push({
          id: fqn,
          fqn,
          className: sym.fqn,
          methodName: m.name,
          framework: m.testFramework,
          uri: info.uri,
          span: m.nameSpan,
        });
      } else if (m.kind === 'class' || m.kind === 'record') {
        visitType(m);
      }
    }
  };
  for (const sym of info.symbols) visitType(sym);
  return out;
}

const MAX_TEST_FILTER_CHARS = 16_000;

/**
 * Builds a `dotnet test --filter` expression, capping length below Windows' 32 KB CreateProcess limit.
 * Returns an empty string when no targets are given or the expression exceeds `maxChars`.
 */
export function buildDotnetTestFilter(fqns: readonly string[], maxChars = MAX_TEST_FILTER_CHARS): string {
  if (fqns.length === 0) return '';
  const parts: string[] = [];
  let total = 0;
  for (const f of fqns) {
    const seg = `FullyQualifiedName~${f}`;
    const addLen = seg.length + (parts.length > 0 ? 1 : 0);
    if (total + addLen > maxChars) return '';
    parts.push(seg);
    total += addLen;
  }
  return parts.join('|');
}

const TRX_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&#xd;': '\r',
  '&#13;': '\r',
  '&#xa;': '\n',
  '&#10;': '\n',
  '&amp;': '&',
};

function decodeXml(s: string): string {
  return s.replace(/&(?:lt|gt|quot|apos|#39|#xD|#13|#xA|#10|amp);/gi, (ent) => TRX_ENTITIES[ent.toLowerCase()] ?? ent);
}

/** Linear-time scanner for `<tag .../>` or `<tag ...>...</tag>` elements (avoids quadratic regex backtracking). */
function scanXmlTag(xml: string, tagName: string): { attrs: string; body: string }[] {
  const out: { attrs: string; body: string }[] = [];
  const lower = xml.toLowerCase();
  const openNeedle = `<${tagName.toLowerCase()}`;
  const closeNeedle = `</${tagName.toLowerCase()}>`;
  let pos = 0;
  while (pos < xml.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start < 0) break;
    const afterName = start + openNeedle.length;
    if (afterName < xml.length && !/[\s/>]/.test(xml[afterName])) {
      pos = afterName;
      continue;
    }
    const gt = xml.indexOf('>', afterName);
    if (gt < 0) break;
    const selfClosing = gt > afterName && xml[gt - 1] === '/';
    const attrs = xml.slice(afterName, selfClosing ? gt - 1 : gt);
    if (selfClosing) {
      out.push({ attrs, body: '' });
      pos = gt + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeNeedle, gt + 1);
    if (closeIdx < 0) break;
    out.push({ attrs, body: xml.slice(gt + 1, closeIdx) });
    pos = closeIdx + closeNeedle.length;
  }
  return out;
}

/** Parses Visual Studio `.trx` XML test results without external XML dependencies. */
export function parseTrx(xml: string): TrxResult[] {
  const results: TrxResult[] = [];
  for (const { attrs, body } of scanXmlTag(xml, 'UnitTestResult')) {
    const testNameRaw = /\btestName="([^"]+)"/i.exec(attrs)?.[1];
    const outcomeRaw = /\boutcome="([^"]+)"/i.exec(attrs)?.[1] ?? '';
    const durRaw = /\bduration="([^"]+)"/i.exec(attrs)?.[1];
    if (!testNameRaw) continue;
    const testName = decodeXml(testNameRaw);

    let outcome: TrxResult['outcome'] = 'Skipped';
    if (/^passed$/i.test(outcomeRaw)) outcome = 'Passed';
    else if (/^failed$/i.test(outcomeRaw)) outcome = 'Failed';

    let durationMs = 0;
    if (durRaw) {
      const dm = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(durRaw);
      if (dm) durationMs = Math.round((Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3])) * 1000);
    }

    const msgMatch = scanXmlTag(body, 'Message')[0]?.body;
    const stackMatch = scanXmlTag(body, 'StackTrace')[0]?.body;
    const msgText = msgMatch ? decodeXml(msgMatch).trim() : '';
    const stackText = stackMatch ? decodeXml(stackMatch).trim() : '';
    const message = msgText && stackText ? `${msgText}\n${stackText}` : (msgText || stackText || undefined);
    results.push({ testName, outcome, durationMs, message });
  }
  return results;
}

/** Parses Cobertura XML line coverage into file -> covered 1-based line numbers. */
export function parseCobertura(xml: string): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const { attrs, body } of scanXmlTag(xml, 'class')) {
    const file = /\bfilename="([^"]+)"/i.exec(attrs)?.[1];
    if (!file) continue;
    const lines = map.get(file) ?? [];
    for (const { attrs: lineAttrs } of scanXmlTag(body, 'line')) {
      const numM = /\bnumber="(\d+)"/i.exec(lineAttrs);
      const hitsM = /\bhits="(\d+)"/i.exec(lineAttrs);
      if (numM && hitsM && Number(hitsM[1]) > 0) lines.push(Number(numM[1]));
    }
    if (lines.length > 0) map.set(file, [...new Set(lines)].sort((a, b) => a - b));
  }
  return map;
}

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

export function buildDotnetTestFilter(fqns: readonly string[]): string {
  return fqns.map((f) => `FullyQualifiedName~${f}`).join('|');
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

/** Parses Visual Studio `.trx` XML test results without external XML dependencies. */
export function parseTrx(xml: string): TrxResult[] {
  const results: TrxResult[] = [];
  for (const m of xml.matchAll(/<UnitTestResult\b([^>]*)(?:\/>|>([\s\S]*?)<\/UnitTestResult>)/gi)) {
    const attrs = m[1];
    const body = m[2] ?? '';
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

    const msgMatch = /<Message>([\s\S]*?)<\/Message>/i.exec(body);
    const stackMatch = /<StackTrace>([\s\S]*?)<\/StackTrace>/i.exec(body);
    const msgText = msgMatch ? decodeXml(msgMatch[1]).trim() : '';
    const stackText = stackMatch ? decodeXml(stackMatch[1]).trim() : '';
    const message = msgText && stackText ? `${msgText}\n${stackText}` : (msgText || stackText || undefined);
    results.push({ testName, outcome, durationMs, message });
  }
  return results;
}

/** Parses Cobertura XML line coverage into file -> covered 1-based line numbers. */
export function parseCobertura(xml: string): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const cm of xml.matchAll(/<class\b[^>]*\bfilename="([^"]+)"[^>]*>([\s\S]*?)<\/class>/gi)) {
    const file = cm[1];
    const lines = map.get(file) ?? [];
    for (const lm of cm[2].matchAll(/<line\b[^>]*\bnumber="(\d+)"[^>]*\bhits="(\d+)"/gi)) {
      if (Number(lm[2]) > 0) lines.push(Number(lm[1]));
    }
    if (lines.length > 0) map.set(file, [...new Set(lines)].sort((a, b) => a - b));
  }
  return map;
}

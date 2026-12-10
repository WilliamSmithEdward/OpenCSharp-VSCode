/**
 * Computes namespace and `using` updates when a C# file is moved to another folder.
 */
import type { Doc, TextEdit } from './service';

function sanitizeNsSegment(seg: string): string {
  const cleaned = seg.trim().replace(/[^A-Za-z0-9_]/g, '_');
  if (!cleaned) return '';
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function namespaceForPath(rootNamespace: string, relativeDir: string): string {
  const rootSegs = rootNamespace
    .split('.')
    .map(sanitizeNsSegment)
    .filter(Boolean);
  const segs = relativeDir
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .map(sanitizeNsSegment)
    .filter(Boolean);
  return [...rootSegs, ...segs].join('.');
}

export function namespaceMoveEdits(doc: Doc, oldNs: string, newNs: string): TextEdit[] {
  if (!oldNs || !newNs || oldNs === newNs) return [];
  const edits: TextEdit[] = [];
  for (const m of doc.ast.members) {
    if (m.kind === 'Namespace' && m.name === oldNs) {
      edits.push({ span: m.nameSpan, newText: newNs });
    }
  }
  return edits;
}

export function usingUpdateEdits(doc: Doc, oldNs: string, newNs: string): TextEdit[] {
  if (!oldNs || !newNs || oldNs === newNs) return [];
  const edits: TextEdit[] = [];
  const seen = new Set<string>();
  for (const u of [...doc.info.usings, ...doc.info.globalUsings]) {
    if (u.target === oldNs) {
      const key = `${u.targetSpan.start}:${u.targetSpan.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edits.push({ span: u.targetSpan, newText: newNs });
    }
  }
  return edits;
}

/**
 * VS Code language providers for Razor and Blazor files (`.razor`, `.cshtml`):
 * directive completion, outline symbols, and folding ranges.
 */
import * as vscode from 'vscode';
import { extractRazorCodeMembers, parseRazor, RAZOR_DIRECTIVES, type RazorDoc } from './core/razor';
import type { SymKind } from './core/symbols';

const MAX_RAZOR_BYTES = 2_000_000;
const MAX_RAZOR_SYMBOLS = 1000;

function mapRazorMemberKind(k: SymKind): vscode.SymbolKind {
  switch (k) {
    case 'method': return vscode.SymbolKind.Method;
    case 'property': return vscode.SymbolKind.Property;
    case 'const': return vscode.SymbolKind.Constant;
    case 'event': return vscode.SymbolKind.Event;
    case 'class':
    case 'record':
    case 'delegate': return vscode.SymbolKind.Class;
    case 'struct': return vscode.SymbolKind.Struct;
    case 'enum': return vscode.SymbolKind.Enum;
    default: return vscode.SymbolKind.Field;
  }
}

export function registerRazor(): vscode.Disposable[] {
  const selector: vscode.DocumentSelector = [
    { pattern: '**/*.razor' },
    { pattern: '**/*.cshtml' },
  ];
  const parsedCache = new Map<string, { version: number; parsed?: RazorDoc }>();

  const parseCached = (document: vscode.TextDocument): { src: string; parsed: RazorDoc } | undefined => {
    const key = document.uri.toString();
    const hit = parsedCache.get(key);
    if (hit && hit.version === document.version) {
      if (!hit.parsed) return undefined;
      return { src: document.getText(), parsed: hit.parsed };
    }
    const src = document.getText();
    const parsed = src.length <= MAX_RAZOR_BYTES ? parseRazor(src) : undefined;
    parsedCache.set(key, { version: document.version, parsed });
    return parsed ? { src, parsed } : undefined;
  };

  const completion = vscode.languages.registerCompletionItemProvider(selector, {
    provideCompletionItems(document, position) {
      const lineBefore = document.lineAt(position.line).text.slice(0, position.character);
      if (!/@\w*$/.test(lineBefore)) return [];
      return RAZOR_DIRECTIVES.map((d) => {
        const item = new vscode.CompletionItem(`@${d.name}`, vscode.CompletionItemKind.Keyword);
        item.detail = d.detail;
        item.filterText = d.name;
        item.insertText = new vscode.SnippetString(d.snippet);
        return item;
      });
    },
  }, '@');

  const outline = vscode.languages.registerDocumentSymbolProvider(selector, {
    provideDocumentSymbols(document) {
      const entry = parseCached(document);
      if (!entry) return [];
      const { src, parsed } = entry;
      const out: vscode.DocumentSymbol[] = [];
      let count = 0;
      const maxLine = Math.max(0, document.lineCount - 1);
      for (const d of parsed.directives) {
        if (count >= MAX_RAZOR_SYMBOLS) break;
        const ln = Math.min(d.line, maxLine);
        const range = new vscode.Range(ln, 0, ln, document.lineAt(ln).text.length);
        out.push(new vscode.DocumentSymbol(d.name, d.argument, vscode.SymbolKind.Property, range, range));
        count++;
      }
      for (const b of parsed.codeBlocks) {
        if (count >= MAX_RAZOR_SYMBOLS) break;
        const startLn = Math.min(b.startLine, maxLine);
        const endLn = Math.max(startLn, Math.min(b.endLine, maxLine));
        const range = new vscode.Range(startLn, 0, endLn, document.lineAt(endLn).text.length);
        const blockSym = new vscode.DocumentSymbol(`@${b.kind}`, 'C# code block', vscode.SymbolKind.Module, range, range);
        count++;
        const members = extractRazorCodeMembers(src, b);
        const children: vscode.DocumentSymbol[] = [];
        for (const m of members) {
          if (count >= MAX_RAZOR_SYMBOLS) break;
          const full = new vscode.Range(document.positionAt(m.span.start), document.positionAt(m.span.end));
          const sel = new vscode.Range(document.positionAt(m.nameSpan.start), document.positionAt(m.nameSpan.end));
          children.push(new vscode.DocumentSymbol(m.name, m.detail, mapRazorMemberKind(m.kind), full, sel.intersection(full) ?? full));
          count++;
        }
        blockSym.children = children;
        out.push(blockSym);
      }
      return out;
    },
  });

  const folding = vscode.languages.registerFoldingRangeProvider(selector, {
    provideFoldingRanges(document) {
      const key = document.uri.toString();
      const hit = parsedCache.get(key);
      let parsed: RazorDoc | undefined;
      if (hit && hit.version === document.version) {
        parsed = hit.parsed;
      } else {
        const src = document.getText();
        parsed = src.length <= MAX_RAZOR_BYTES ? parseRazor(src) : undefined;
        parsedCache.set(key, { version: document.version, parsed });
      }
      if (!parsed) return [];
      return parsed.codeBlocks
        .filter((b) => b.endLine > b.startLine)
        .map((b) => new vscode.FoldingRange(b.startLine, b.endLine));
    },
  });

  const onClose = vscode.workspace.onDidCloseTextDocument((doc) => {
    parsedCache.delete(doc.uri.toString());
  });

  return [completion, outline, folding, onClose, new vscode.Disposable(() => parsedCache.clear())];
}

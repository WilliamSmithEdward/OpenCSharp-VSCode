/**
 * Thin VS Code language provider adapters bridging VS Code APIs to `src/core/`.
 */
import { existsSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import * as vscode from 'vscode';
import { addUsingEdit, codeActions, organizeUsings, unusedUsingTargets } from './core/actions';
import { walk } from './core/ast';
import { checkDoc } from './core/checks';
import { compileErrors } from './core/compile';
import { isRunnableProject } from './core/csproj';
import { formatCSharp, formatCSharpRange } from './core/format';
import { compileGlob, matchesAny, type GlobMatcher } from './core/glob';
import { KEYWORDS } from './core/lexer';
import { namespaceForPath } from './core/move';
import { documentLinks, foldingRanges, selectionRanges } from './core/ranges';
import {
  entryPointSpan, openDoc, SEMANTIC_TOKEN_MODIFIERS, SEMANTIC_TOKEN_TYPES,
  type CodeLensEntry, type CompletionEntry, type Doc, type ScopeLocalsCache,
} from './core/service';
import type { Sym } from './core/symbols';
import { versionErrors } from './core/versions';
import type { ToolsController } from './tools';
import { decodeSource, isRealDocumentUri, offsetOf, rangeOf, readFileBounded, type Text, type Workspace } from './workspace';

export const SELECTOR: vscode.DocumentSelector = { language: 'csharp' };

const LEGEND = new vscode.SemanticTokensLegend(
  [...SEMANTIC_TOKEN_TYPES],
  [...SEMANTIC_TOKEN_MODIFIERS],
);
const MAX_TODO_DECORATIONS = 500;
const MAX_CODELENS = 500;
const MAX_DOC_LINKS = 500;
const MAX_HIERARCHY_ITEMS = 500;
const MAX_DIAGNOSTICS_PER_FILE = 500;
const MAX_REFERENCES = 2000;

function mapCompletionKind(k: CompletionEntry['kind']): vscode.CompletionItemKind {
  switch (k) {
    case 'class': return vscode.CompletionItemKind.Class;
    case 'struct': return vscode.CompletionItemKind.Struct;
    case 'interface': return vscode.CompletionItemKind.Interface;
    case 'enum': return vscode.CompletionItemKind.Enum;
    case 'enumMember': return vscode.CompletionItemKind.EnumMember;
    case 'method': return vscode.CompletionItemKind.Method;
    case 'property': return vscode.CompletionItemKind.Property;
    case 'field': return vscode.CompletionItemKind.Field;
    case 'const': return vscode.CompletionItemKind.Constant;
    case 'event': return vscode.CompletionItemKind.Event;
    case 'param':
    case 'variable': return vscode.CompletionItemKind.Variable;
    case 'namespace': return vscode.CompletionItemKind.Module;
    case 'snippet': return vscode.CompletionItemKind.Snippet;
    default: return vscode.CompletionItemKind.Keyword;
  }
}

function mapSymbolKind(k: Sym['kind']): vscode.SymbolKind {
  switch (k) {
    case 'namespace': return vscode.SymbolKind.Namespace;
    case 'class':
    case 'record':
    case 'delegate': return vscode.SymbolKind.Class;
    case 'struct': return vscode.SymbolKind.Struct;
    case 'interface': return vscode.SymbolKind.Interface;
    case 'enum': return vscode.SymbolKind.Enum;
    case 'enumMember': return vscode.SymbolKind.EnumMember;
    case 'constructor': return vscode.SymbolKind.Constructor;
    case 'method': return vscode.SymbolKind.Method;
    case 'property': return vscode.SymbolKind.Property;
    case 'const': return vscode.SymbolKind.Constant;
    case 'event': return vscode.SymbolKind.Event;
    default: return vscode.SymbolKind.Field;
  }
}

function toLocation(doc: Text | undefined, uriStr: string, span: { start: number; end: number }, fallbackSrc?: string): vscode.Location {
  const uri = vscode.Uri.parse(uriStr);
  if (doc) return new vscode.Location(uri, rangeOf(doc, span));
  if (fallbackSrc !== undefined) return new vscode.Location(uri, rangeOf({ src: fallbackSrc }, span));
  return new vscode.Location(uri, new vscode.Range(0, 0, 0, 0));
}

export function registerTodos(workspace: Workspace): { disposables: vscode.Disposable[]; shown: Map<string, vscode.Range[]> } {
  const shown = new Map<string, vscode.Range[]>();
  let disposed = false;
  let cachedReKey = '';
  let cachedRe: RegExp | undefined;
  const deco = vscode.window.createTextEditorDecorationType({
    color: new vscode.ThemeColor('opencsharp.todoForeground'),
    fontWeight: 'bold',
    overviewRulerColor: new vscode.ThemeColor('opencsharp.todoForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  const update = (editor: vscode.TextEditor | undefined): void => {
    if (disposed || !editor || editor.document.isClosed || editor.document.languageId !== 'csharp' || !isRealDocumentUri(editor.document.uri) || workspace.isStubUri(editor.document.uri)) return;
    const keywords = vscode.workspace.getConfiguration('opencsharp', editor.document.uri)
      .get<string[]>('todo.keywords', ['TODO', 'FIXME', 'HACK', 'XXX', 'BUG']);
    if (keywords.length === 0) {
      shown.set(editor.document.uri.toString(), []);
      editor.setDecorations(deco, []);
      return;
    }
    const key = keywords.join('\0');
    if (key !== cachedReKey) {
      cachedReKey = key;
      const escaped = keywords.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
      cachedRe = escaped.length > 0 ? new RegExp(`\\b(?:${escaped.join('|')})\\b`, 'g') : undefined;
    }
    if (!cachedRe) return;
    const doc = workspace.doc(editor.document);
    if (!doc.src) {
      shown.set(editor.document.uri.toString(), []);
      editor.setDecorations(deco, []);
      return;
    }
    const ranges: vscode.Range[] = [];
    for (const c of doc.comments) {
      if (ranges.length >= MAX_TODO_DECORATIONS) break;
      if (c.kind === 'directive') continue;
      cachedRe.lastIndex = 0;
      for (const m of c.text.matchAll(cachedRe)) {
        if (ranges.length >= MAX_TODO_DECORATIONS) break;
        const s = c.start + (m.index ?? 0);
        ranges.push(rangeOf(doc, { start: s, end: s + m[0].length }));
      }
    }
    shown.set(editor.document.uri.toString(), ranges);
    editor.setDecorations(deco, ranges);
  };

  for (const ed of vscode.window.visibleTextEditors) update(ed);

  const todoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const scheduleTodo = (uriKey: string): void => {
    if (disposed) return;
    const prev = todoTimers.get(uriKey);
    if (prev) clearTimeout(prev);
    todoTimers.set(uriKey, setTimeout(() => {
      todoTimers.delete(uriKey);
      if (disposed) return;
      for (const ed of vscode.window.visibleTextEditors) {
        if (ed.document.uri.toString() === uriKey) update(ed);
      }
    }, 150));
  };

  return {
    shown,
    disposables: [
      deco,
      new vscode.Disposable(() => {
        disposed = true;
        for (const t of todoTimers.values()) clearTimeout(t);
        todoTimers.clear();
        shown.clear();
      }),
      vscode.window.onDidChangeActiveTextEditor(update),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const ed of editors) update(ed);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (disposed || e.contentChanges.length === 0 || e.document.languageId !== 'csharp' || !isRealDocumentUri(e.document.uri) || workspace.isStubUri(e.document.uri)) return;
        const key = e.document.uri.toString();
        if (vscode.window.visibleTextEditors.some((v) => v.document.uri.toString() === key)) {
          scheduleTodo(key);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        const key = d.uri.toString();
        const prev = todoTimers.get(key);
        if (prev) { clearTimeout(prev); todoTimers.delete(key); }
        shown.delete(key);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!disposed && e.affectsConfiguration('opencsharp.todo.keywords')) {
          cachedReKey = '';
          for (const ed of vscode.window.visibleTextEditors) update(ed);
        }
      }),
    ],
  };
}

export function registerProviders(workspace: Workspace, tools: ToolsController): vscode.Disposable[] {
  let disposed = false;
  const diags = vscode.languages.createDiagnosticCollection('OpenCSharp');
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusBar.command = 'opencsharp.openSettings';
  const tfmStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 89);
  tfmStatusBar.command = 'opencsharp.selectTargetFramework';

  const updateStatusBar = (): void => {
    if (disposed) return;
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'csharp') {
      statusBar.hide();
      tfmStatusBar.hide();
      return;
    }
    const ver = workspace.targetVersion(ed.document.uri);
    const verText = ver ? `C# ${ver}` : 'C#';
    const fileCount = workspace.workspaceFileCount;
    const symCount = workspace.workspaceSymbolCount;
    statusBar.text = `$(symbol-class) ${verText} · ${fileCount} files`;
    statusBar.tooltip = vscode.l10n.t('OpenCSharp: {0} files, {1} symbols indexed', fileCount, symCount);
    statusBar.show();

    const tfms = workspace.availableTfms();
    if (tfms.length > 1) {
      const active = workspace.activeTfm ?? tfms[0];
      tfmStatusBar.text = `$(layers) ${active}`;
      tfmStatusBar.tooltip = vscode.l10n.t('Click to switch active TargetFramework ({0})', tfms.join(', '));
      tfmStatusBar.show();
    } else {
      tfmStatusBar.hide();
    }
  };

  const diagExcludeCache = new Map<string, GlobMatcher[]>();
  const getDiagExcludes = (cfg: vscode.WorkspaceConfiguration): GlobMatcher[] => {
    const globs = cfg.get<string[]>('diagnostics.exclude', ['**/bin/**', '**/obj/**', '**/*.Designer.cs', '**/*.g.cs', '**/*.g.i.cs']);
    const key = globs.join('\0');
    let list = diagExcludeCache.get(key);
    if (!list) {
      list = globs.map(compileGlob);
      diagExcludeCache.set(key, list);
    }
    return list;
  };

  const computeDiagnosticsForDoc = (uri: vscode.Uri, doc: Doc): void => {
    if (disposed) return;
    if (!isRealDocumentUri(uri) || workspace.isStubUri(uri) || !doc.src) {
      diags.delete(uri);
      return;
    }
    const cfg = vscode.workspace.getConfiguration('opencsharp', uri);
    if (!cfg.get<boolean>('diagnostics.enable', true)) {
      diags.delete(uri);
      return;
    }
    if (matchesAny(uri.fsPath || uri.path, getDiagExcludes(cfg))) {
      diags.delete(uri);
      return;
    }

    const out: vscode.Diagnostic[] = [];

    for (const e of doc.errors) {
      if (out.length >= MAX_DIAGNOSTICS_PER_FILE) break;
      const d = new vscode.Diagnostic(rangeOf(doc, e), e.message, vscode.DiagnosticSeverity.Error);
      d.source = 'OpenCSharp';
      d.code = 'syntax';
      out.push(d);
    }

    if (doc.errors.length === 0) {
      for (const ce of compileErrors(doc.ast)) {
        if (out.length >= MAX_DIAGNOSTICS_PER_FILE) break;
        const d = new vscode.Diagnostic(rangeOf(doc, ce), ce.message, vscode.DiagnosticSeverity.Error);
        d.source = 'OpenCSharp';
        d.code = 'compile';
        out.push(d);
      }

      const targetVer = workspace.targetVersion(uri);
      if (targetVer && out.length < MAX_DIAGNOSTICS_PER_FILE) {
        for (const ve of versionErrors(doc.ast, doc.tokens, targetVer)) {
          if (out.length >= MAX_DIAGNOSTICS_PER_FILE) break;
          const d = new vscode.Diagnostic(rangeOf(doc, ve), ve.message, vscode.DiagnosticSeverity.Error);
          d.source = 'OpenCSharp';
          d.code = 'lang-version';
          out.push(d);
        }
      }

      if (out.length < MAX_DIAGNOSTICS_PER_FILE) {
        const problems = checkDoc(doc, workspace.service, {
          problems: cfg.get<boolean>('diagnostics.problems', true),
          severity: cfg.get<Record<string, string>>('diagnostics.severity', {}),
        });
        for (const p of problems) {
          if (out.length >= MAX_DIAGNOSTICS_PER_FILE) break;
          const sev = p.severity === 'error'
            ? vscode.DiagnosticSeverity.Error
            : p.severity === 'warning'
              ? vscode.DiagnosticSeverity.Warning
              : p.severity === 'information'
                ? vscode.DiagnosticSeverity.Information
                : vscode.DiagnosticSeverity.Hint;
          const d = new vscode.Diagnostic(rangeOf(doc, p.span), p.message, sev);
          d.source = 'OpenCSharp';
          d.code = p.code;
          if (p.unnecessary) d.tags = [vscode.DiagnosticTag.Unnecessary];
          if (p.deprecated) d.tags = [...(d.tags ?? []), vscode.DiagnosticTag.Deprecated];
          out.push(d);
        }
      }
    }

    diags.set(uri, out);
  };

  const diagTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const computeDiagnostics = (document: vscode.TextDocument): void => {
    if (disposed || document.isClosed || document.languageId !== 'csharp') return;
    const key = document.uri.toString();
    const pending = diagTimers.get(key);
    if (pending) { clearTimeout(pending); diagTimers.delete(key); }
    if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) {
      diags.delete(document.uri);
      return;
    }
    computeDiagnosticsForDoc(document.uri, workspace.doc(document));
  };

  const pruneStaleDiagnostics = (workspaceScope: boolean): void => {
    const openUris = new Set(
      vscode.workspace.textDocuments
        .filter((d) => !d.isClosed && d.languageId === 'csharp' && isRealDocumentUri(d.uri) && !workspace.isStubUri(d.uri))
        .map((d) => d.uri.toString()),
    );
    const staleUris: vscode.Uri[] = [];
    diags.forEach((uri) => {
      const key = uri.toString();
      if (!isRealDocumentUri(uri) || workspace.isStubUri(uri)) {
        staleUris.push(uri);
      } else if (!openUris.has(key) && (!workspaceScope || !workspace.index.files.has(key))) {
        staleUris.push(uri);
      }
    });
    for (const uri of staleUris) diags.delete(uri);
  };

  let wsSweepTicket = 0;
  let wsSweepTimer: ReturnType<typeof setTimeout> | undefined;
  const sweepWorkspaceDiagnostics = async (): Promise<void> => {
    if (disposed) return;
    const scope = vscode.workspace.getConfiguration('opencsharp').get<string>('diagnostics.scope', 'open');
    pruneStaleDiagnostics(scope === 'workspace');
    if (scope !== 'workspace') return;
    const ticket = ++wsSweepTicket;
    const openUris = new Set(
      vscode.workspace.textDocuments
        .filter((d) => !d.isClosed && d.languageId === 'csharp' && isRealDocumentUri(d.uri))
        .map((d) => d.uri.toString()),
    );
    let processed = 0;
    for (const [uriStr, info] of workspace.index.files) {
      if (disposed || ticket !== wsSweepTicket) return;
      if (info.isStub || openUris.has(uriStr)) continue;
      const uri = vscode.Uri.parse(uriStr);
      if (!isRealDocumentUri(uri) || uri.scheme === 'untitled' || workspace.isStubUri(uri)) continue;
      try {
        const limit = workspace.maxFileSize(uri);
        let src: string | undefined;
        if (uri.scheme === 'file') {
          const buf = await readFileBounded(uri.fsPath, limit);
          if (buf) src = decodeSource(buf);
        } else {
          const bytes = await vscode.workspace.fs.readFile(uri);
          if (bytes.byteLength <= limit) src = decodeSource(bytes);
        }
        if (disposed || ticket !== wsSweepTicket) continue;
        if (src === undefined) {
          diags.delete(uri);
          continue;
        }
        // Skip if opened while reading from disk so stale disk bytes never overwrite live editor changes
        if (vscode.workspace.textDocuments.some((d) => !d.isClosed && d.uri.toString() === uriStr)) continue;
        computeDiagnosticsForDoc(uri, openDoc(uriStr, src, false, workspace.activeDefines(uri)));
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
        if (code === 'ENOENT' || code === 'FileNotFound') diags.delete(uri);
      }
      if (++processed % 25 === 0) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }
  };
  const scheduleWorkspaceSweep = (): void => {
    if (disposed) return;
    if (wsSweepTimer) clearTimeout(wsSweepTimer);
    wsSweepTimer = setTimeout(() => {
      wsSweepTimer = undefined;
      void sweepWorkspaceDiagnostics();
    }, 500);
  };

  const scheduleDiag = (document: vscode.TextDocument): void => {
    if (disposed || document.isClosed || document.languageId !== 'csharp' || !isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) return;
    const key = document.uri.toString();
    const prev = diagTimers.get(key);
    if (prev) clearTimeout(prev);
    diagTimers.set(key, setTimeout(() => {
      diagTimers.delete(key);
      if (disposed || document.isClosed) return;
      computeDiagnostics(document);
    }, 120));
  };

  const refreshOpenDiagnostics = (skipUri?: string): void => {
    if (disposed) return;
    const scope = vscode.workspace.getConfiguration('opencsharp').get<string>('diagnostics.scope', 'open');
    pruneStaleDiagnostics(scope === 'workspace');
    for (const td of vscode.workspace.textDocuments) {
      if (!td.isClosed && td.languageId === 'csharp' && isRealDocumentUri(td.uri) && !workspace.isStubUri(td.uri) && td.uri.toString() !== skipUri) {
        computeDiagnostics(td);
      }
    }
    scheduleWorkspaceSweep();
    updateStatusBar();
  };

  let declDiagTimer: ReturnType<typeof setTimeout> | undefined;
  let declSkipUri: string | undefined | null = null;
  const scheduleDeclRefresh = (changedUri: string): void => {
    if (disposed) return;
    declSkipUri = declSkipUri === null || declSkipUri === changedUri ? changedUri : undefined;
    if (declDiagTimer) clearTimeout(declDiagTimer);
    declDiagTimer = setTimeout(() => {
      declDiagTimer = undefined;
      const skip = declSkipUri ?? undefined;
      declSkipUri = null;
      refreshOpenDiagnostics(skip);
    }, 250);
  };

  const resolveTextForUri = async (uriStr: string, cache?: Map<string, Text | undefined>): Promise<Text | undefined> => {
    if (cache?.has(uriStr)) return cache.get(uriStr);
    const openTd = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uriStr);
    if (openTd) {
      const d = workspace.doc(openTd);
      cache?.set(uriStr, d);
      return d;
    }
    try {
      const uri = vscode.Uri.parse(uriStr);
      const limit = Math.max(workspace.maxFileSize(uri), 2_500_000);
      let src: string;
      if (uri.scheme === 'file') {
        const buf = await readFileBounded(uri.fsPath, limit);
        if (!buf) {
          cache?.set(uriStr, undefined);
          return undefined;
        }
        src = decodeSource(buf);
      } else {
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.byteLength > limit) {
          cache?.set(uriStr, undefined);
          return undefined;
        }
        src = decodeSource(bytes);
      }
      const text: Text = { src };
      cache?.set(uriStr, text);
      return text;
    } catch {
      cache?.set(uriStr, undefined);
      return undefined;
    }
  };

  const resolveDocForUri = async (uriStr: string): Promise<Doc | undefined> => {
    const openTd = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uriStr);
    if (openTd) return workspace.doc(openTd);
    const text = await resolveTextForUri(uriStr);
    if (!text) return undefined;
    const uri = vscode.Uri.parse(uriStr);
    return openDoc(uriStr, text.src, false, workspace.activeDefines(uri));
  };

  const toLocations = async (hits: readonly { uri: string; span: { start: number; end: number } }[], cache = new Map<string, Text | undefined>()): Promise<vscode.Location[]> => {
    const out: vscode.Location[] = [];
    for (const h of hits) {
      const d = await resolveTextForUri(h.uri, cache);
      out.push(toLocation(d, h.uri, h.span));
    }
    return out;
  };

  const encodeSemanticTokens = (doc: Doc, range?: vscode.Range): vscode.SemanticTokens => {
    const builder = new vscode.SemanticTokensBuilder(LEGEND);
    if (!doc.src) return builder.build();
    const span = range ? { start: offsetOf(doc, range.start), end: offsetOf(doc, range.end) } : undefined;
    const entries = workspace.service.semanticTokens(doc, span);
    for (const e of entries) {
      const r = rangeOf(doc, { start: e.start, end: e.start + e.length });
      if (r.start.line === r.end.line) {
        builder.push(r.start.line, r.start.character, e.length, e.type, e.modifiers);
      }
    }
    return builder.build();
  };

  const pendingCodeLenses = new WeakMap<vscode.CodeLens, { entry: CodeLensEntry; docUri: vscode.Uri; range: vscode.Range }>();
  const pendingDocLinks = new WeakMap<vscode.DocumentLink, Sym>();
  const pendingWorkspaceSymbols = new WeakMap<vscode.SymbolInformation, Sym>();

  const disposables: vscode.Disposable[] = [
    new vscode.Disposable(() => {
      disposed = true;
      wsSweepTicket++;
      for (const t of diagTimers.values()) clearTimeout(t);
      diagTimers.clear();
      if (wsSweepTimer) { clearTimeout(wsSweepTimer); wsSweepTimer = undefined; }
      if (declDiagTimer) { clearTimeout(declDiagTimer); declDiagTimer = undefined; }
      diagExcludeCache.clear();
    }),
    diags,
    statusBar,
    tfmStatusBar,
    vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar()),
    workspace.onDidChange(() => refreshOpenDiagnostics()),
    workspace.onDidChangeDeclarations((changedUri) => scheduleDeclRefresh(changedUri)),
    vscode.workspace.onDidOpenTextDocument((d) => {
      if (d.languageId === 'csharp') {
        if (isRealDocumentUri(d.uri) && !workspace.isStubUri(d.uri)) computeDiagnostics(d);
        else diags.delete(d.uri);
      }
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0 && e.document.languageId === 'csharp' && isRealDocumentUri(e.document.uri) && !workspace.isStubUri(e.document.uri)) {
        scheduleDiag(e.document);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      const key = d.uri.toString();
      const pending = diagTimers.get(key);
      if (pending) { clearTimeout(pending); diagTimers.delete(key); }
      const scope = vscode.workspace.getConfiguration('opencsharp', d.uri).get<string>('diagnostics.scope', 'open');
      if (scope !== 'workspace' || d.uri.scheme === 'untitled' || !isRealDocumentUri(d.uri) || !workspace.index.files.has(key)) {
        diags.delete(d.uri);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('opencsharp.diagnostics') || e.affectsConfiguration('opencsharp.csharp')) {
        diagExcludeCache.clear();
        diags.clear();
        refreshOpenDiagnostics();
      }
    }),

    // 1. Hover
    vscode.languages.registerHoverProvider(SELECTOR, {
      provideHover(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return undefined;
        const h = workspace.service.hover(doc, document.offsetAt(position));
        if (!h) return undefined;
        const md = new vscode.MarkdownString(h.markdown);
        md.isTrusted = false;
        return new vscode.Hover(md, rangeOf(doc, h.span));
      },
    }),

    // 2. Completion
    vscode.languages.registerCompletionItemProvider(SELECTOR, {
      provideCompletionItems(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const items = workspace.service.complete(doc, document.offsetAt(position));
        return items.map((c) => {
          const item = new vscode.CompletionItem(c.label, mapCompletionKind(c.kind));
          if (c.detail) item.detail = c.detail;
          if (c.doc) item.documentation = new vscode.MarkdownString(c.doc);
          if (c.sortText) item.sortText = c.sortText;
          if (c.deprecated) item.tags = [vscode.CompletionItemTag.Deprecated];
          if (c.insertText) {
            item.insertText = c.isSnippet ? new vscode.SnippetString(c.insertText) : c.insertText;
          }
          const extraEdits: vscode.TextEdit[] = [];
          if (c.autoUsing) {
            const edit = addUsingEdit(doc, c.autoUsing);
            if (edit) extraEdits.push(vscode.TextEdit.replace(rangeOf(doc, edit.span), edit.newText));
          }
          if (c.additionalEdits) {
            for (const ed of c.additionalEdits) {
              extraEdits.push(vscode.TextEdit.replace(rangeOf(doc, ed.span), ed.newText));
            }
          }
          if (extraEdits.length > 0) item.additionalTextEdits = extraEdits;
          return item;
        });
      },
    }, '.', ':', ' ', '[', '/'),

    // 3. Signature Help
    vscode.languages.registerSignatureHelpProvider(SELECTOR, {
      provideSignatureHelp(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return undefined;
        const res = workspace.service.signatureHelp(doc, document.offsetAt(position));
        if (!res || res.signatures.length === 0) return undefined;
        const help = new vscode.SignatureHelp();
        help.signatures = res.signatures.map((sig) => {
          const info = new vscode.SignatureInformation(sig.label, sig.doc ? new vscode.MarkdownString(sig.doc) : undefined);
          info.parameters = sig.params.map((p) => new vscode.ParameterInformation(p.label, p.doc));
          return info;
        });
        help.activeSignature = res.activeSignature;
        help.activeParameter = res.activeParam;
        return help;
      },
    }, '(', ','),

    // 4. Definition
    vscode.languages.registerDefinitionProvider(SELECTOR, {
      provideDefinition(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        return toLocations(workspace.service.definition(doc, document.offsetAt(position)));
      },
    }),

    // 5. Declaration
    vscode.languages.registerDeclarationProvider(SELECTOR, {
      provideDeclaration(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        return toLocations(workspace.service.declaration(doc, document.offsetAt(position)));
      },
    }),

    // 6. Type Definition
    vscode.languages.registerTypeDefinitionProvider(SELECTOR, {
      provideTypeDefinition(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        return toLocations(workspace.service.typeDefinition(doc, document.offsetAt(position)));
      },
    }),

    // 7. Implementation
    vscode.languages.registerImplementationProvider(SELECTOR, {
      provideImplementation(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        return toLocations(workspace.service.implementations(doc, document.offsetAt(position)));
      },
    }),

    // 8. References (streamed per batch so large workspaces never retain all ASTs in RAM)
    vscode.languages.registerReferenceProvider(SELECTOR, {
      async provideReferences(document, position, context, token) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const offset = document.offsetAt(position);
        const res = workspace.service.resolve(doc, offset);
        if (!res) return [];
        if (res.local) {
          return workspace.service.highlights(doc, offset).map((h) => new vscode.Location(document.uri, rangeOf(doc, h.span)));
        }
        if (!res.sym) return [];
        const target = res.sym;
        const allowed = workspace.service.allowedContainersFor(target);
        const seen = new Set<string>();
        const locations: vscode.Location[] = [];
        const linked = new vscode.CancellationTokenSource();
        const cancelSub = token.onCancellationRequested(() => linked.cancel());
        try {
          await workspace.visitCandidateDocs(target.name, (d) => {
            if (locations.length >= MAX_REFERENCES) {
              linked.cancel();
              return;
            }
            const dUri = vscode.Uri.parse(d.uri);
            for (const h of workspace.service.referencesInDoc(target, d, context.includeDeclaration, allowed, seen)) {
              locations.push(new vscode.Location(dUri, rangeOf(d, h.span)));
              if (locations.length >= MAX_REFERENCES) {
                linked.cancel();
                break;
              }
            }
          }, linked.token);
        } finally {
          cancelSub.dispose();
          linked.dispose();
        }
        return locations;
      },
    }),

    // 9. Document Highlights
    vscode.languages.registerDocumentHighlightProvider(SELECTOR, {
      provideDocumentHighlights(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        return workspace.service.highlights(doc, document.offsetAt(position)).map((h) =>
          new vscode.DocumentHighlight(rangeOf(doc, h.span), h.write ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read)
        );
      },
    }),

    // 10. Document Symbols
    vscode.languages.registerDocumentSymbolProvider(SELECTOR, {
      provideDocumentSymbols(document) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const symDetail = (s: Sym): string => {
          if (s.kind === 'method' || s.kind === 'constructor') {
            const ps = (s.params ?? []).map((p) => p.type ? `${p.type} ${p.name}` : p.name).join(', ');
            return s.kind === 'method' && s.type ? `(${ps}) -> ${s.type}` : `(${ps})`;
          }
          return s.type ?? '';
        };
        const toSym = (s: Sym): vscode.DocumentSymbol => {
          const ds = new vscode.DocumentSymbol(s.name, symDetail(s), mapSymbolKind(s.kind), rangeOf(doc, s.span), rangeOf(doc, s.nameSpan));
          if (s.members) ds.children = s.members.map(toSym);
          return ds;
        };
        return doc.info.symbols.map(toSym);
      },
    }),

    // 11. Workspace Symbols (defers closed-file range resolution until selection to prevent disk-read storms during Ctrl+T typing)
    vscode.languages.registerWorkspaceSymbolProvider({
      provideWorkspaceSymbols(query, token) {
        if (token.isCancellationRequested) return [];
        workspace.flush();
        const openMap = new Map<string, Doc>();
        for (const d of workspace.openDocs()) openMap.set(d.uri, d);
        const syms = workspace.service.workspaceSymbols(query);
        const out: vscode.SymbolInformation[] = [];
        for (const s of syms) {
          if (token.isCancellationRequested) return [];
          const openDoc = openMap.get(s.uri);
          const loc = openDoc
            ? toLocation(openDoc, s.uri, s.nameSpan)
            : new vscode.Location(vscode.Uri.parse(s.uri), new vscode.Range(0, 0, 0, 0));
          const info = new vscode.SymbolInformation(s.name, mapSymbolKind(s.kind), s.container ?? s.namespace, loc);
          if (!openDoc) pendingWorkspaceSymbols.set(info, s);
          out.push(info);
        }
        return out;
      },
      async resolveWorkspaceSymbol(symbol, token) {
        const sym = pendingWorkspaceSymbols.get(symbol);
        if (!sym || token.isCancellationRequested) return symbol;
        const d = await resolveTextForUri(sym.uri);
        if (d && !token.isCancellationRequested) {
          symbol.location = toLocation(d, sym.uri, sym.nameSpan);
        }
        return symbol;
      },
    }),

    // 12 & 13. Semantic Tokens (Full + Range)
    vscode.languages.registerDocumentSemanticTokensProvider(SELECTOR, {
      provideDocumentSemanticTokens(document) {
        return encodeSemanticTokens(workspace.doc(document));
      },
    }, LEGEND),
    vscode.languages.registerDocumentRangeSemanticTokensProvider(SELECTOR, {
      provideDocumentRangeSemanticTokens(document, range) {
        return encodeSemanticTokens(workspace.doc(document), range);
      },
    }, LEGEND),

    // 14. Inlay Hints
    vscode.languages.registerInlayHintsProvider(SELECTOR, {
      provideInlayHints(document, range) {
        const cfg = vscode.workspace.getConfiguration('opencsharp', document.uri);
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const hints = workspace.service.inlayHints(
          doc,
          {
            parameterNames: cfg.get<'none' | 'literals' | 'all'>('inlayHints.parameterNames', 'literals'),
            varTypes: cfg.get<boolean>('inlayHints.varTypes', false),
            returnTypes: cfg.get<boolean>('inlayHints.returnTypes', false),
          },
          { start: document.offsetAt(range.start), end: document.offsetAt(range.end) },
        );
        return hints.map((h) => {
          const pos = rangeOf(doc, { start: h.offset, end: h.offset }).start;
          const hint = new vscode.InlayHint(pos, h.label, h.kind === 'type' ? vscode.InlayHintKind.Type : vscode.InlayHintKind.Parameter);
          hint.paddingRight = h.kind === 'parameter';
          if (h.insertText) {
            hint.textEdits = [vscode.TextEdit.insert(pos, h.insertText)];
          }
          return hint;
        });
      },
    }),

    // 15. Type Hierarchy
    vscode.languages.registerTypeHierarchyProvider(SELECTOR, {
      async prepareTypeHierarchy(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return undefined;
        const res = workspace.service.resolve(doc, document.offsetAt(position));
        const s = res?.sym;
        if (!s || !['class', 'struct', 'interface', 'enum', 'record', 'delegate'].includes(s.kind)) return undefined;
        const targetDoc = s.uri === doc.uri ? doc : await resolveTextForUri(s.uri);
        const fullRange = targetDoc ? rangeOf(targetDoc, s.span) : new vscode.Range(0, 0, 0, 0);
        const selRange = targetDoc ? rangeOf(targetDoc, s.nameSpan) : fullRange;
        return new vscode.TypeHierarchyItem(mapSymbolKind(s.kind), s.name, s.container ?? s.namespace, vscode.Uri.parse(s.uri), fullRange, selRange);
      },
      async provideTypeHierarchySupertypes(item, token) {
        const sym = workspace.index.byFqnAll(item.detail ? `${item.detail}.${item.name}` : item.name)[0];
        if (!sym || token.isCancellationRequested) return [];
        const cache = new Map<string, Text | undefined>();
        const out: vscode.TypeHierarchyItem[] = [];
        const seen = new Set<string>([sym.fqn]);
        // Return direct bases only (VS Code expands supertypes recursively)
        const parts = workspace.index.byFqnAll(sym.fqn);
        for (const p of parts.length ? parts : [sym]) {
          if (token.isCancellationRequested) break;
          const pFile = workspace.index.files.get(p.uri);
          for (const rawBase of p.bases ?? []) {
            if (token.isCancellationRequested) break;
            const base = workspace.index.resolveType(rawBase, pFile, p.container ?? p.namespace);
            if (!base || seen.has(base.fqn)) continue;
            seen.add(base.fqn);
            const d = await resolveTextForUri(base.uri, cache);
            const full = d ? rangeOf(d, base.span) : new vscode.Range(0, 0, 0, 0);
            const sel = d ? rangeOf(d, base.nameSpan) : full;
            out.push(new vscode.TypeHierarchyItem(mapSymbolKind(base.kind), base.name, base.container ?? base.namespace, vscode.Uri.parse(base.uri), full, sel));
          }
        }
        return out;
      },
      async provideTypeHierarchySubtypes(item, token) {
        const sym = workspace.index.byFqnAll(item.detail ? `${item.detail}.${item.name}` : item.name)[0];
        if (!sym || token.isCancellationRequested) return [];
        const cache = new Map<string, Text | undefined>();
        const out: vscode.TypeHierarchyItem[] = [];
        for (const sub of workspace.index.subtypesOf(sym)) {
          if (token.isCancellationRequested || out.length >= MAX_HIERARCHY_ITEMS) break;
          const d = await resolveTextForUri(sub.uri, cache);
          const full = d ? rangeOf(d, sub.span) : new vscode.Range(0, 0, 0, 0);
          const sel = d ? rangeOf(d, sub.nameSpan) : full;
          out.push(new vscode.TypeHierarchyItem(mapSymbolKind(sub.kind), sub.name, sub.container ?? sub.namespace, vscode.Uri.parse(sub.uri), full, sel));
        }
        return out;
      },
    }),

    // 16. Call Hierarchy
    vscode.languages.registerCallHierarchyProvider(SELECTOR, {
      async prepareCallHierarchy(document, position) {
        const doc = workspace.doc(document);
        if (!doc.src) return undefined;
        const res = workspace.service.resolve(doc, document.offsetAt(position));
        if (!res?.sym) return undefined;
        const s = res.sym;
        const targetDoc = s.uri === doc.uri ? doc : await resolveTextForUri(s.uri);
        const fullRange = targetDoc ? rangeOf(targetDoc, s.span) : new vscode.Range(0, 0, 0, 0);
        const selRange = targetDoc ? rangeOf(targetDoc, s.nameSpan) : fullRange;
        return new vscode.CallHierarchyItem(mapSymbolKind(s.kind), s.name, s.container ?? s.namespace, vscode.Uri.parse(s.uri), fullRange, selRange);
      },
      async provideCallHierarchyIncomingCalls(item, token) {
        const targetUri = item.uri.toString();
        const grouped = new Map<string, { caller: vscode.CallHierarchyItem; ranges: vscode.Range[] }>();
        const linked = new vscode.CancellationTokenSource();
        const cancelSub = token.onCancellationRequested(() => linked.cancel());
        try {
          await workspace.visitCandidateDocs(item.name, (d) => {
            if (grouped.size >= MAX_HIERARCHY_ITEMS) {
              linked.cancel();
              return;
            }
            const scopeLocalsCache: ScopeLocalsCache = new Map();
            for (const tok of d.tokens) {
              if (linked.token.isCancellationRequested || grouped.size >= MAX_HIERARCHY_ITEMS) {
                linked.cancel();
                break;
              }
              if (tok.kind !== 'ident' || tok.text !== item.name) continue;
              const ctx = workspace.service.enclosingContext(d, tok.start);
              if (!ctx.method || !('name' in ctx.method)) continue;
              if (tok.start === ctx.method.nameSpan.start && d.uri === targetUri) continue;
              const res = workspace.service.resolve(d, tok.start, scopeLocalsCache);
              if (!res?.sym || res.sym.name !== item.name) continue;
              if (res.sym.uri !== targetUri && item.detail && res.sym.container && res.sym.container !== item.detail) continue;
              const callerKey = `${d.uri}:${ctx.method.start}`;
              let entry = grouped.get(callerKey);
              if (!entry) {
                const typeParts = ctx.path.filter((n): n is Extract<typeof n, { kind: 'Type' }> => n.kind === 'Type').map((t) => t.name);
                const ownerFqn = [ctx.ns, ...typeParts].filter(Boolean).join('.');
                const caller = new vscode.CallHierarchyItem(
                  ctx.method.kind === 'Constructor' ? vscode.SymbolKind.Constructor : vscode.SymbolKind.Method,
                  ctx.method.name,
                  ownerFqn,
                  vscode.Uri.parse(d.uri),
                  rangeOf(d, ctx.method),
                  rangeOf(d, ctx.method.nameSpan),
                );
                entry = { caller, ranges: [] };
                grouped.set(callerKey, entry);
              }
              entry.ranges.push(rangeOf(d, tok));
            }
          }, linked.token);
        } finally {
          cancelSub.dispose();
          linked.dispose();
        }
        return [...grouped.values()].map((g) => new vscode.CallHierarchyIncomingCall(g.caller, g.ranges));
      },
      async provideCallHierarchyOutgoingCalls(item, token) {
        if (token.isCancellationRequested) return [];
        const doc = await resolveDocForUri(item.uri.toString());
        if (!doc || !doc.src || token.isCancellationRequested) return [];
        const startOff = offsetOf(doc, item.range.start);
        const endOff = offsetOf(doc, item.range.end);
        const calls: vscode.CallHierarchyOutgoingCall[] = [];
        const grouped = new Map<string, { sym: Sym; spans: { start: number; end: number }[] }>();
        const scopeLocalsCache: ScopeLocalsCache = new Map();
        walk(doc.ast, (node) => {
          if (token.isCancellationRequested || grouped.size >= MAX_HIERARCHY_ITEMS) return false;
          if (node.end < startOff || node.start > endOff) return false;
          if (node.kind === 'Call' && node.start >= startOff && node.end <= endOff) {
            const targetOff = node.callee.kind === 'Member' ? node.callee.memberSpan.start : node.callee.start;
            const res = workspace.service.resolve(doc, targetOff, scopeLocalsCache);
            if (res?.sym) {
              let g = grouped.get(res.sym.fqn);
              if (!g) {
                g = { sym: res.sym, spans: [] };
                grouped.set(res.sym.fqn, g);
              }
              g.spans.push(node.callee);
            }
          }
        });
        const textCache = new Map<string, Text | undefined>();
        for (const { sym, spans } of grouped.values()) {
          if (token.isCancellationRequested) break;
          const targetDoc = sym.uri === doc.uri ? doc : await resolveTextForUri(sym.uri, textCache);
          const fullRange = targetDoc ? rangeOf(targetDoc, sym.span) : new vscode.Range(0, 0, 0, 0);
          const selRange = targetDoc ? rangeOf(targetDoc, sym.nameSpan) : fullRange;
          const targetItem = new vscode.CallHierarchyItem(
            mapSymbolKind(sym.kind),
            sym.name,
            sym.container ?? sym.namespace,
            vscode.Uri.parse(sym.uri),
            fullRange,
            selRange,
          );
          calls.push(new vscode.CallHierarchyOutgoingCall(targetItem, spans.map((sp) => rangeOf(doc, sp))));
        }
        return calls;
      },
    }),

    // 17. CodeLens (defers closed-file disk I/O to `resolveCodeLens` so only visible lenses read disk)
    vscode.languages.registerCodeLensProvider(SELECTOR, {
      provideCodeLenses(document) {
        if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) return [];
        const cfg = vscode.workspace.getConfiguration('opencsharp', document.uri);
        const opts = {
          references: cfg.get<boolean>('codeLens.references', true),
          implementations: cfg.get<boolean>('codeLens.implementations', true),
          overrides: cfg.get<boolean>('codeLens.overrides', true),
        };
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const out: vscode.CodeLens[] = [];

        // Entry-point `Run | Debug` CodeLens above `static Main(...)` or top-level `Program.cs` statements
        if (vscode.workspace.isTrusted) {
          const ep = entryPointSpan(doc);
          if (ep) {
            const epRange = rangeOf(doc, ep);
            const nearest = document.uri.scheme === 'file' ? workspace.projectFor(document.uri) : undefined;
            if (nearest && isRunnableProject(nearest.proj)) {
              const arg = { dir: nearest.dir, proj: nearest.proj };
              out.push(
                new vscode.CodeLens(epRange, { title: '$(play) Run', command: 'opencsharp.runProject', arguments: [arg] }),
                new vscode.CodeLens(epRange, { title: '$(debug-alt) Debug', command: 'opencsharp.debugProject', arguments: [arg] }),
              );
            } else {
              out.push(
                new vscode.CodeLens(epRange, { title: '$(play) Run', command: 'opencsharp.runFile' }),
                new vscode.CodeLens(epRange, { title: '$(debug-alt) Debug', command: 'opencsharp.debugProject', arguments: [{ file: document.uri.toString() }] }),
              );
            }
          }
        }

        if (!opts.references && !opts.implementations && !opts.overrides) return out;
        const openDocs = workspace.openDocs();
        const openMap = new Map<string, Doc>();
        for (const d of openDocs) openMap.set(d.uri, d);
        const lenses = workspace.service.codeLenses(doc, opts, () => openDocs);
        let emitted = 0;
        for (const l of lenses) {
          if (emitted >= MAX_CODELENS) break;
          emitted++;
          const r = rangeOf(doc, l.span);
          if (l.kind === 'override' && l.target) {
            const openTarget = openMap.get(l.target.uri);
            if (openTarget) {
              const targetLoc = toLocation(openTarget, l.target.uri, l.target.span);
              out.push(new vscode.CodeLens(r, {
                title: l.title,
                command: 'vscode.open',
                arguments: [targetLoc.uri, { selection: targetLoc.range }],
              }));
            } else {
              const lens = new vscode.CodeLens(r);
              pendingCodeLenses.set(lens, { entry: l, docUri: document.uri, range: r });
              out.push(lens);
            }
          } else {
            const allOpen = !l.locations || l.locations.every((hit) => openMap.has(hit.uri));
            if (allOpen) {
              const locs = (l.locations ?? []).map((hit) => toLocation(openMap.get(hit.uri), hit.uri, hit.span));
              out.push(new vscode.CodeLens(r, {
                title: l.title,
                command: 'editor.action.showReferences',
                arguments: [document.uri, r.start, locs],
              }));
            } else {
              const lens = new vscode.CodeLens(r);
              pendingCodeLenses.set(lens, { entry: l, docUri: document.uri, range: r });
              out.push(lens);
            }
          }
        }
        return out;
      },
      async resolveCodeLens(lens, token) {
        const pending = pendingCodeLenses.get(lens);
        if (!pending || token.isCancellationRequested) return lens;
        const { entry, docUri, range } = pending;
        if (entry.kind === 'override' && entry.target) {
          const targetDoc = await resolveTextForUri(entry.target.uri);
          const targetLoc = toLocation(targetDoc, entry.target.uri, entry.target.span);
          lens.command = {
            title: entry.title,
            command: 'vscode.open',
            arguments: [targetLoc.uri, { selection: targetLoc.range }],
          };
        } else {
          const locs = entry.locations ? await toLocations(entry.locations) : [];
          lens.command = {
            title: entry.title,
            command: 'editor.action.showReferences',
            arguments: [docUri, range.start, locs],
          };
        }
        return lens;
      },
    }),

    // 18. Folding Ranges
    vscode.languages.registerFoldingRangeProvider(SELECTOR, {
      provideFoldingRanges(document) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        return foldingRanges(doc).map((f) => new vscode.FoldingRange(
          f.startLine,
          f.endLine,
          f.kind === 'comment' ? vscode.FoldingRangeKind.Comment : f.kind === 'imports' ? vscode.FoldingRangeKind.Imports : f.kind === 'region' ? vscode.FoldingRangeKind.Region : undefined,
        ));
      },
    }),

    // 19. Selection Ranges (Smart Select)
    vscode.languages.registerSelectionRangeProvider(SELECTOR, {
      provideSelectionRanges(document, positions) {
        const doc = workspace.doc(document);
        if (!doc.src) return positions.map((pos) => new vscode.SelectionRange(new vscode.Range(pos, pos)));
        return positions.map((pos) => {
          const spans = selectionRanges(doc, document.offsetAt(pos));
          let cur: vscode.SelectionRange | undefined;
          for (let i = spans.length - 1; i >= 0; i--) {
            cur = new vscode.SelectionRange(rangeOf(doc, spans[i]), cur);
          }
          return cur ?? new vscode.SelectionRange(new vscode.Range(pos, pos));
        });
      },
    }),

    // 20. Document Links (`<see cref="Type"/>` and `<see cref="Type.Member"/>`; closed-file targets resolve lazily on hover/click)
    vscode.languages.registerDocumentLinkProvider(SELECTOR, {
      provideDocumentLinks(document) {
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const openByUri = new Map<string, vscode.TextDocument>();
        for (const td of vscode.workspace.textDocuments) {
          if (!td.isClosed && isRealDocumentUri(td.uri)) openByUri.set(td.uri.toString(), td);
        }
        const out: vscode.DocumentLink[] = [];
        for (const l of documentLinks(doc)) {
          if (out.length >= MAX_DOC_LINKS) break;
          let sym = workspace.index.resolveType(l.targetName, doc.info, doc.info.namespaces[0]);
          if (!sym && l.targetName.includes('.')) {
            const dot = l.targetName.lastIndexOf('.');
            const owner = workspace.index.resolveType(l.targetName.slice(0, dot), doc.info, doc.info.namespaces[0]);
            const memberName = l.targetName.slice(dot + 1);
            if (owner) sym = workspace.index.membersNamed(owner, memberName, false)[0];
          }
          if (!sym) continue;
          const r = rangeOf(doc, l.span);
          if (sym.uri === doc.uri) {
            const targetLine = rangeOf(doc, sym.nameSpan).start.line + 1;
            out.push(new vscode.DocumentLink(r, vscode.Uri.parse(sym.uri).with({ fragment: `L${targetLine}` })));
          } else {
            const openTd = openByUri.get(sym.uri);
            if (openTd) {
              const openDoc = workspace.doc(openTd);
              const targetLine = openDoc.src ? rangeOf(openDoc, sym.nameSpan).start.line + 1 : 1;
              out.push(new vscode.DocumentLink(r, vscode.Uri.parse(sym.uri).with({ fragment: `L${targetLine}` })));
            } else {
              const link = new vscode.DocumentLink(r);
              pendingDocLinks.set(link, sym);
              out.push(link);
            }
          }
        }
        return out;
      },
      async resolveDocumentLink(link, token) {
        const sym = pendingDocLinks.get(link);
        if (!sym || token.isCancellationRequested) return link;
        const targetDoc = await resolveTextForUri(sym.uri);
        const targetLine = targetDoc ? rangeOf(targetDoc, sym.nameSpan).start.line + 1 : 1;
        link.target = vscode.Uri.parse(sym.uri).with({ fragment: `L${targetLine}` });
        return link;
      },
    }),

    // 21. Code Actions
    vscode.languages.registerCodeActionsProvider(SELECTOR, {
      provideCodeActions(document, range, context) {
        if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) return [];
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const codes = context.diagnostics
          .map((d) => (typeof d.code === 'object' && d.code !== null ? String(d.code.value) : String(d.code ?? '')))
          .filter(Boolean);
        if (context.only?.contains(vscode.CodeActionKind.SourceOrganizeImports)) {
          codes.push('source.organizeImports');
        }
        const acts = codeActions(doc, { start: document.offsetAt(range.start), end: document.offsetAt(range.end) }, workspace.service, codes);
        return acts.map((a) => {
          const kind = a.kind === 'quickfix'
            ? vscode.CodeActionKind.QuickFix
            : a.kind === 'source.organizeImports'
              ? vscode.CodeActionKind.SourceOrganizeImports
              : vscode.CodeActionKind.Refactor;
          const ca = new vscode.CodeAction(a.title, kind);
          ca.isPreferred = a.isPreferred;
          const edit = new vscode.WorkspaceEdit();
          for (const e of a.edits) {
            edit.replace(document.uri, rangeOf(doc, e.span), e.newText);
          }
          if (a.createFile && document.uri.scheme === 'file') {
            const targetPath = join(dirname(document.uri.fsPath), a.createFile.fileName);
            if (existsSync(targetPath)) return undefined;
            const targetUri = vscode.Uri.file(targetPath);
            edit.createFile(targetUri, { ignoreIfExists: false, overwrite: false });
            edit.insert(targetUri, new vscode.Position(0, 0), a.createFile.content);
          }
          ca.edit = edit;
          return ca;
        }).filter((a): a is vscode.CodeAction => a !== undefined);
      },
    }),

    // 22. Rename
    vscode.languages.registerRenameProvider(SELECTOR, {
      prepareRename(document, position) {
        if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) {
          throw new Error('Cannot rename this symbol.');
        }
        const doc = workspace.doc(document);
        if (!doc.src) throw new Error('Cannot rename this symbol.');
        const res = workspace.service.resolve(doc, document.offsetAt(position));
        if (!res || (res.sym && workspace.index.files.get(res.sym.uri)?.isStub)) {
          throw new Error('Cannot rename this symbol.');
        }
        return rangeOf(doc, res.span);
      },
      async provideRenameEdits(document, position, newName, token) {
        if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) return undefined;
        if (!/^@?[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || (!newName.startsWith('@') && KEYWORDS.has(newName))) {
          throw new Error(`'${newName}' is not a valid C# identifier.`);
        }
        const doc = workspace.doc(document);
        if (!doc.src) return undefined;
        const offset = document.offsetAt(position);
        const target = workspace.service.prepareRenameTarget(doc, offset, newName);
        if (!target) return undefined;
        const wsEdit = new vscode.WorkspaceEdit();
        if (target.kind === 'local') {
          for (const h of target.hits) wsEdit.replace(document.uri, rangeOf(doc, h.span), newName);
          return wsEdit;
        }
        const seen = new Set<string>();
        await workspace.visitCandidateDocs(target.sym.name, (d) => {
          const uri = vscode.Uri.parse(d.uri);
          for (const h of workspace.service.referencesInDoc(target.sym, d, true, target.allowedContainers, seen)) {
            wsEdit.replace(uri, rangeOf(d, h.span), newName);
          }
        }, token);
        return wsEdit;
      },
    }),

    // 23-25. Formatting (Document, Range, On-Type)
    vscode.languages.registerDocumentFormattingEditProvider(SELECTOR, {
      async provideDocumentFormattingEdits(document, options) {
        if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) return [];
        const cfg = vscode.workspace.getConfiguration('opencsharp', document.uri);
        if (cfg.get<string>('format.engine', 'opencsharp') === 'dotnetFormat') {
          return tools.formatDocument(document);
        }
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const formatted = formatCSharp(doc.src, {
          tabSize: options.tabSize,
          insertSpaces: options.insertSpaces,
          braces: cfg.get<'allman' | 'kr' | 'keep'>('format.braces', 'allman'),
        }, workspace.activeDefines(document.uri), doc);
        if (!formatted) return [];
        const full = new vscode.Range(document.positionAt(0), document.positionAt(doc.src.length));
        return [vscode.TextEdit.replace(full, formatted)];
      },
    }),
    vscode.languages.registerDocumentRangeFormattingEditProvider(SELECTOR, {
      provideDocumentRangeFormattingEdits(document, range, options) {
        if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) return [];
        const cfg = vscode.workspace.getConfiguration('opencsharp', document.uri);
        const doc = workspace.doc(document);
        if (!doc.src) return [];
        const res = formatCSharpRange(doc.src, range.start.line, range.end.line, {
          tabSize: options.tabSize,
          insertSpaces: options.insertSpaces,
          braces: cfg.get<'allman' | 'kr' | 'keep'>('format.braces', 'allman'),
        }, workspace.activeDefines(document.uri), doc);
        if (!res) return [];
        const editRange = new vscode.Range(
          res.startLine,
          0,
          res.endLine,
          document.lineAt(res.endLine).text.length,
        );
        return [vscode.TextEdit.replace(editRange, res.newText)];
      },
    }),
    vscode.languages.registerOnTypeFormattingEditProvider(SELECTOR, {
      provideOnTypeFormattingEdits(document, position, ch, options) {
        if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) return [];
        const doc = workspace.doc(document);
        // Keep interactive `;`/`}` keystrokes well under budget on giant generated files
        if (!doc.src || doc.src.length > 250_000) return [];
        const cfg = vscode.workspace.getConfiguration('opencsharp', document.uri);
        const startLine = ch === '}' ? Math.max(0, position.line - 20) : position.line;
        const res = formatCSharpRange(doc.src, startLine, position.line, {
          tabSize: options.tabSize,
          insertSpaces: options.insertSpaces,
          braces: cfg.get<'allman' | 'kr' | 'keep'>('format.braces', 'allman'),
        }, workspace.activeDefines(document.uri), doc);
        if (!res) return [];
        const editRange = new vscode.Range(
          res.startLine,
          0,
          res.endLine,
          document.lineAt(res.endLine).text.length,
        );
        return [vscode.TextEdit.replace(editRange, res.newText)];
      },
    }, ';', '}'),

    // Commands: Copy Qualified Name, Organize Usings, Go to Test, Show Dependencies/Dependants, Format Files
    vscode.commands.registerCommand('opencsharp.copyQualifiedName', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.languageId !== 'csharp') return;
      const doc = workspace.doc(ed.document);
      const qn = workspace.service.qualifiedName(doc, ed.document.offsetAt(ed.selection.active));
      if (qn) {
        await vscode.env.clipboard.writeText(qn);
        void vscode.window.setStatusBarMessage(vscode.l10n.t('Copied {0}', qn), 2500);
      }
    }),

    vscode.commands.registerCommand('opencsharp.organizeUsings', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.languageId !== 'csharp' || !isRealDocumentUri(ed.document.uri) || workspace.isStubUri(ed.document.uri)) return;
      const doc = workspace.doc(ed.document);
      const edits = organizeUsings(doc, unusedUsingTargets(doc, workspace.service));
      if (edits.length === 0) return;
      const wsEdit = new vscode.WorkspaceEdit();
      for (const e of edits) wsEdit.replace(ed.document.uri, rangeOf(doc, e.span), e.newText);
      await vscode.workspace.applyEdit(wsEdit);
    }),

    vscode.commands.registerCommand('opencsharp.goToTest', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.languageId !== 'csharp') return;
      const base = basename(ed.document.uri.fsPath, '.cs');
      const isTest = base.endsWith('Tests') || base.endsWith('Test');
      const targetNames = isTest
        ? [base.replace(/Tests?$/, '') + '.cs']
        : [`${base}Tests.cs`, `${base}Test.cs`];
      const exclude = workspace.excludeGlob() || '{**/bin/**,**/obj/**}';
      for (const name of targetNames) {
        const found = await vscode.workspace.findFiles(`**/${name}`, exclude);
        if (found.length > 0) {
          const td = await vscode.workspace.openTextDocument(found[0]);
          await vscode.window.showTextDocument(td);
          return;
        }
      }
      if (!isTest) {
        const safeBase = base.replace(/[^A-Za-z0-9_]/g, '');
        const classBase = /^[A-Za-z_]/.test(safeBase) ? safeBase : `_${safeBase || 'Generated'}`;
        const choice = await vscode.window.showInformationMessage(
          vscode.l10n.t('No test file found for {0}. Create {0}Tests.cs?', classBase),
          vscode.l10n.t('Create'),
        );
        if (choice === vscode.l10n.t('Create')) {
          const testPath = join(dirname(ed.document.uri.fsPath), `${classBase}Tests.cs`);
          const testUri = vscode.Uri.file(testPath);
          if (!existsSync(testPath)) {
            const allPkgs = [...workspace.index.projects.values()].flatMap((p) => p.packages.map((pkg) => pkg.name.toLowerCase()));
            const isNunit = allPkgs.some((n) => n === 'nunit' || n.startsWith('nunit.'));
            const isMstest = !isNunit && allPkgs.some((n) => n.startsWith('mstest.'));
            const nearest = workspace.projectFor(ed.document.uri);
            const wsFolder = vscode.workspace.getWorkspaceFolder(ed.document.uri);
            const rootNs = nearest?.proj.rootNamespace ?? nearest?.proj.name ?? wsFolder?.name;
            const baseDir = nearest?.dir ?? wsFolder?.uri.fsPath;
            const ns = rootNs && baseDir ? namespaceForPath(rootNs, relative(baseDir, dirname(ed.document.uri.fsPath))) : '';
            const nsHeader = ns ? `namespace ${ns};\n\n` : '';
            const stub = isNunit
              ? `using NUnit.Framework;\n\n${nsHeader}public class ${classBase}Tests\n{\n    [Test]\n    public void ${classBase}_Works()\n    {\n    }\n}\n`
              : isMstest
                ? `using Microsoft.VisualStudio.TestTools.UnitTesting;\n\n${nsHeader}[TestClass]\npublic class ${classBase}Tests\n{\n    [TestMethod]\n    public void ${classBase}_Works()\n    {\n    }\n}\n`
                : `using Xunit;\n\n${nsHeader}public class ${classBase}Tests\n{\n    [Fact]\n    public void ${classBase}_Works()\n    {\n    }\n}\n`;
            await vscode.workspace.fs.writeFile(testUri, Buffer.from(stub, 'utf8'));
          }
          const td = await vscode.workspace.openTextDocument(testUri);
          await vscode.window.showTextDocument(td);
        }
      }
    }),

    vscode.commands.registerCommand('opencsharp.showDependencies', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.languageId !== 'csharp') return;
      const doc = workspace.doc(ed.document);
      const items = doc.info.usings.map((u) => {
        const nsSyms = workspace.index.inNamespace(u.target).filter((s) => !workspace.index.files.get(s.uri)?.isStub);
        return {
          label: u.target,
          description: nsSyms.length > 0 ? `${nsSyms.length} workspace ${nsSyms.length === 1 ? 'type' : 'types'}` : undefined,
          syms: nsSyms,
        };
      });
      if (items.length === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No dependencies found in this file.'));
        return;
      }
      const picked = await vscode.window.showQuickPick(items, { placeHolder: vscode.l10n.t('Dependencies of {0}', basename(ed.document.uri.fsPath)) });
      if (!picked || picked.syms.length === 0) return;
      let target = picked.syms[0];
      if (picked.syms.length > 1) {
        const chosen = await vscode.window.showQuickPick(
          picked.syms.map((s) => ({ label: s.name, description: vscode.workspace.asRelativePath(vscode.Uri.parse(s.uri)), sym: s })),
          { placeHolder: picked.label },
        );
        if (!chosen) return;
        target = chosen.sym;
      }
      const td = await vscode.workspace.openTextDocument(vscode.Uri.parse(target.uri));
      await vscode.window.showTextDocument(td, { selection: rangeOf(workspace.doc(td), target.nameSpan) });
    }),

    vscode.commands.registerCommand('opencsharp.showDependants', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.languageId !== 'csharp') return;
      const doc = workspace.doc(ed.document);
      const activeOff = ed.document.offsetAt(ed.selection.active);
      const atCursor = workspace.service.resolve(doc, activeOff)?.sym;
      const sym = atCursor ?? doc.info.symbols[0];
      if (!sym) return;
      const allowed = workspace.service.allowedContainersFor(sym);
      const seen = new Set<string>();
      const byUri = new Map<string, { uri: vscode.Uri; firstRange: vscode.Range; count: number }>();
      await workspace.visitCandidateDocs(sym.name, (d) => {
        if (d.uri === doc.uri) return;
        const hits = workspace.service.referencesInDoc(sym, d, false, allowed, seen);
        if (hits.length === 0) return;
        const cur = byUri.get(d.uri);
        if (cur) {
          cur.count += hits.length;
        } else {
          byUri.set(d.uri, { uri: vscode.Uri.parse(d.uri), firstRange: rangeOf(d, hits[0].span), count: hits.length });
        }
      });
      if (byUri.size === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No dependants found for {0}.', sym.name));
        return;
      }
      const picks = [...byUri.values()].map((e) => ({
        label: vscode.workspace.asRelativePath(e.uri),
        description: `L${e.firstRange.start.line + 1} (${e.count} ${e.count === 1 ? 'ref' : 'refs'})`,
        entry: e,
      }));
      const picked = await vscode.window.showQuickPick(picks, { placeHolder: vscode.l10n.t('Files referencing {0}', sym.name) });
      if (picked) {
        const td = await vscode.workspace.openTextDocument(picked.entry.uri);
        await vscode.window.showTextDocument(td, { selection: picked.entry.firstRange });
      }
    }),

    vscode.commands.registerCommand('opencsharp.formatFiles', async (targetUri?: vscode.Uri) => {
      const pattern = targetUri
        ? new vscode.RelativePattern(targetUri, '**/*.cs')
        : '**/*.cs';
      const files = await vscode.workspace.findFiles(pattern, workspace.excludeGlob());
      let changed = 0;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Formatting C# files...'), cancellable: true },
        async (_progress, token) => {
          const openEdit = new vscode.WorkspaceEdit();
          let openChanged = 0;
          const enc = new TextEncoder();
          for (const uri of files) {
            if (token.isCancellationRequested) break;
            const openTd = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uri.toString());
            let src: string;
            if (openTd) {
              src = openTd.getText();
            } else {
              try {
                const limit = workspace.maxFileSize(uri);
                if (uri.scheme === 'file') {
                  const buf = await readFileBounded(uri.fsPath, limit);
                  if (!buf) continue;
                  src = decodeSource(buf);
                } else {
                  const bytes = await vscode.workspace.fs.readFile(uri);
                  if (bytes.byteLength > limit) continue;
                  src = decodeSource(bytes);
                }
              } catch {
                continue;
              }
            }
            const cfg = vscode.workspace.getConfiguration('opencsharp', uri);
            const editorCfg = vscode.workspace.getConfiguration('editor', uri);
            const formatted = formatCSharp(src, {
              tabSize: editorCfg.get<number>('tabSize', 4),
              insertSpaces: editorCfg.get<boolean>('insertSpaces', true),
              braces: cfg.get<'allman' | 'kr' | 'keep'>('format.braces', 'allman'),
            }, workspace.activeDefines(uri));
            if (!formatted) continue;
            if (openTd) {
              const endRange = rangeOf({ src }, { start: 0, end: src.length });
              openEdit.replace(uri, endRange, formatted);
              openChanged++;
              changed++;
            } else {
              // Write untouched closed files directly so bulk formatting does not load hundreds of documents into VS Code's editor model
              try {
                await vscode.workspace.fs.writeFile(uri, enc.encode(formatted));
                changed++;
              } catch {
                // Skip read-only or inaccessible file
              }
            }
          }
          if (openChanged > 0) {
            await vscode.workspace.applyEdit(openEdit);
          }
        },
      );
      if (changed > 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t('Formatted {0} C# files.', changed));
      } else {
        void vscode.window.setStatusBarMessage(vscode.l10n.t('All C# files are already formatted.'), 2500);
      }
    }),
  ];

  refreshOpenDiagnostics();
  return disposables;
}

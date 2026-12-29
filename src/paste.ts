/**
 * Paste with automatic `using` additions for C# files.
 */
import * as vscode from 'vscode';
import { pasteUsingEdits } from './core/paste';
import { isRealDocumentUri, rangeOf, type Workspace } from './workspace';

export interface PasteController {
  disposables: vscode.Disposable[];
}

export function registerPaste(workspace: Workspace): PasteController {
  const registerFn = (vscode.languages as unknown as {
    registerDocumentPasteEditProvider?: (
      selector: vscode.DocumentSelector,
      provider: unknown,
      metadata: unknown,
    ) => vscode.Disposable;
  }).registerDocumentPasteEditProvider;

  if (!registerFn) return { disposables: [] };

  let lastCopyUri: string | undefined;
  const MIME = 'application/vnd.opencsharp.source';

  const provider = {
    prepareDocumentPaste(document: vscode.TextDocument, _ranges: readonly vscode.Range[], dataTransfer: vscode.DataTransfer) {
      lastCopyUri = document.uri.toString();
      dataTransfer.set(MIME, new vscode.DataTransferItem(document.uri.toString()));
    },
    async provideDocumentPasteEdits(
      document: vscode.TextDocument,
      _ranges: readonly vscode.Range[],
      dataTransfer: vscode.DataTransfer,
    ) {
      if (!isRealDocumentUri(document.uri) || workspace.isStubUri(document.uri)) {
        return undefined;
      }
      if (!vscode.workspace.getConfiguration('opencsharp', document.uri).get<boolean>('paste.addUsings', true)) {
        return undefined;
      }
      const textItem = dataTransfer.get('text/plain');
      const copied = textItem ? await textItem.asString() : '';
      if (!copied || copied.length > 200_000) return undefined;
      const mimeUri = await dataTransfer.get(MIME)?.asString();
      const sourceUri = mimeUri || lastCopyUri;
      if (!sourceUri || sourceUri === document.uri.toString()) return undefined;
      const fromTextDoc = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === sourceUri);
      if (!fromTextDoc) return undefined;
      const fromDoc = workspace.doc(fromTextDoc);
      const toDoc = workspace.doc(document);
      if (!fromDoc.src || !toDoc.src) return undefined;
      if (!mimeUri && !fromDoc.src.includes(copied)) return undefined;
      const edits = pasteUsingEdits(fromDoc, copied, toDoc, workspace.service);
      if (edits.length === 0) return undefined;

      const wsEdit = new vscode.WorkspaceEdit();
      for (const e of edits) {
        wsEdit.replace(document.uri, rangeOf(toDoc, e.span), e.newText);
      }
      const kindCtor = (vscode as unknown as {
        DocumentDropOrPasteEditKind?: { Empty?: { append(...parts: string[]): unknown } };
      }).DocumentDropOrPasteEditKind;
      const editKind = kindCtor?.Empty?.append('opencsharp', 'usings');
      return [{ insertText: copied, title: vscode.l10n.t('Paste with usings'), kind: editKind, additionalEdit: wsEdit }];
    },
  };

  const kindCtor = (vscode as unknown as {
    DocumentDropOrPasteEditKind?: { Empty?: { append(...parts: string[]): unknown } };
  }).DocumentDropOrPasteEditKind;
  const pasteKind = kindCtor?.Empty?.append('opencsharp', 'usings');
  const disposable = registerFn(
    { language: 'csharp' },
    provider,
    { providedPasteEditKinds: pasteKind ? [pasteKind] : [], copyMimeTypes: [MIME], pasteMimeTypes: ['text/plain', MIME] },
  );

  return { disposables: [disposable, new vscode.Disposable(() => { lastCopyUri = undefined; })] };
}

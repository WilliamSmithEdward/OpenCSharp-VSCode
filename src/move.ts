/**
 * Updates namespace and `using` directives when a `.cs` file is moved between folders.
 */
import { dirname, relative } from 'node:path';
import * as vscode from 'vscode';
import { namespaceForPath, namespaceMoveEdits, usingUpdateEdits } from './core/move';
import { rangeOf, type Workspace } from './workspace';

export function registerMove(workspace: Workspace): vscode.Disposable[] {
  const handler = vscode.workspace.onDidRenameFiles(async (e) => {
    try {
      const pending: {
        newUri: vscode.Uri;
        oldNs: string;
        newNs: string;
        mode: string;
        edits: { range: vscode.Range; newText: string }[];
      }[] = [];

      for (const { oldUri, newUri } of e.files) {
        if (!newUri.path.toLowerCase().endsWith('.cs')) continue;
        const mode = vscode.workspace.getConfiguration('opencsharp', newUri).get<string>('files.updateNamespaces', 'prompt');
        if (mode === 'never') continue;

        const folder = vscode.workspace.getWorkspaceFolder(newUri);
        if (!folder) continue;
        const oldProj = workspace.projectFor(oldUri);
        const newProj = workspace.projectFor(newUri);
        const oldRootNs = oldProj?.proj.rootNamespace ?? oldProj?.proj.name ?? folder.name;
        const newRootNs = newProj?.proj.rootNamespace ?? newProj?.proj.name ?? folder.name;
        const oldNs = namespaceForPath(oldRootNs, relative(oldProj?.dir ?? folder.uri.fsPath, dirname(oldUri.fsPath)));
        const newNs = namespaceForPath(newRootNs, relative(newProj?.dir ?? folder.uri.fsPath, dirname(newUri.fsPath)));
        if (!oldNs || !newNs || oldNs === newNs) continue;

        let textDoc: vscode.TextDocument;
        try {
          textDoc = await vscode.workspace.openTextDocument(newUri);
        } catch {
          continue;
        }
        const doc = workspace.doc(textDoc);
        const moveEdits = namespaceMoveEdits(doc, oldNs, newNs);
        if (moveEdits.length === 0) continue;
        pending.push({
          newUri,
          oldNs,
          newNs,
          mode,
          edits: moveEdits.map((ed) => ({ range: rangeOf(doc, ed.span), newText: ed.newText })),
        });
      }

      if (pending.length === 0) return;

      const needsPrompt = pending.some((p) => p.mode === 'prompt');
      if (needsPrompt) {
        const updateBtn = vscode.l10n.t('Update');
        const skipBtn = vscode.l10n.t('Skip');
        const msg = pending.length === 1
          ? vscode.l10n.t("Update namespace from '{0}' to '{1}'?", pending[0].oldNs, pending[0].newNs)
          : vscode.l10n.t('Update namespaces for {0} moved C# files?', pending.length);
        const choice = await vscode.window.showInformationMessage(msg, updateBtn, skipBtn);
        if (choice !== updateBtn) return;
      }

      const wsEdit = new vscode.WorkspaceEdit();
      const nsChanges = new Map<string, string>();
      for (const item of pending) {
        for (const ed of item.edits) {
          wsEdit.replace(item.newUri, ed.range, ed.newText);
        }
        nsChanges.set(item.oldNs, item.newNs);
      }
      for (const [oldNs, newNs] of nsChanges) {
        const searchWord = oldNs.split('.').pop() ?? oldNs;
        await workspace.visitCandidateDocs(searchWord, (other) => {
          const otherUri = vscode.Uri.parse(other.uri);
          for (const ed of usingUpdateEdits(other, oldNs, newNs)) {
            wsEdit.replace(otherUri, rangeOf(other, ed.span), ed.newText);
          }
        });
      }
      if (wsEdit.size > 0) {
        await vscode.workspace.applyEdit(wsEdit);
      }
    } catch {
      // Never leak unhandled rejections from rename listener
    }
  });

  return [handler];
}

/**
 * Updates namespace and `using` directives when a `.cs` file is moved between folders.
 */
import { dirname, relative } from 'node:path';
import * as vscode from 'vscode';
import { namespaceForPath, namespaceMoveEdits, usingUpdateEdits } from './core/move';
import { rangeOf, type Workspace } from './workspace';

export function registerMove(workspace: Workspace): vscode.Disposable[] {
  const handler = vscode.workspace.onDidRenameFiles(async (e) => {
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

      const textDoc = await vscode.workspace.openTextDocument(newUri);
      const doc = workspace.doc(textDoc);
      const moveEdits = namespaceMoveEdits(doc, oldNs, newNs);
      if (moveEdits.length === 0) continue;

      if (mode === 'prompt') {
        const choice = await vscode.window.showInformationMessage(
          vscode.l10n.t("Update namespace from '{0}' to '{1}'?", oldNs, newNs),
          vscode.l10n.t('Update'),
          vscode.l10n.t('Skip'),
        );
        if (choice !== vscode.l10n.t('Update')) continue;
      }

      const wsEdit = new vscode.WorkspaceEdit();
      for (const ed of moveEdits) {
        wsEdit.replace(newUri, rangeOf(doc, ed.span), ed.newText);
      }
      for (const other of await workspace.candidateDocs(oldNs.split('.').pop() ?? oldNs)) {
        for (const ed of usingUpdateEdits(other, oldNs, newNs)) {
          wsEdit.replace(vscode.Uri.parse(other.uri), rangeOf(other, ed.span), ed.newText);
        }
      }
      if (wsEdit.size > 0) {
        await vscode.workspace.applyEdit(wsEdit);
      }
    }
  });

  return [handler];
}

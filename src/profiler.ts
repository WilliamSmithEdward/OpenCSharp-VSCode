/**
 * Profile tree view and inline hot-line editor decorations for `.speedscope.json` .NET CPU profiles.
 */
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import { parseSpeedscope, type ParsedProfile, type ProfileFunc } from './core/profile';

const MAX_PROFILE_BYTES = 50 * 1024 * 1024;

export interface ProfilerController {
  disposables: vscode.Disposable[];
  shown: Map<string, string[]>;
}

export function registerProfiler(): ProfilerController {
  let disposed = false;
  let profile: ParsedProfile | undefined;
  let order: 'self' | 'inclusive' = 'self';
  const shown = new Map<string, string[]>();
  const emitter = new vscode.EventEmitter<ProfileFunc | undefined>();

  const deco = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 1.5em' },
  });

  const updateDecorations = (): void => {
    if (disposed) return;
    shown.clear();
    for (const editor of vscode.window.visibleTextEditors) {
      if (!profile || editor.document.languageId !== 'csharp') {
        editor.setDecorations(deco, []);
        continue;
      }
      const normPath = (p: string) => p.replace(/\\/g, '/').toLowerCase();
      const editorFull = normPath(editor.document.uri.fsPath);
      const baseName = editorFull.split('/').pop() ?? '';
      const bestPerLine = new Map<number, ProfileFunc>();
      for (const fn of profile.functions) {
        if (!fn.file || !fn.line) continue;
        const fnNorm = normPath(fn.file);
        const matchesFile = isAbsolute(fn.file)
          ? fnNorm === editorFull
          : (baseName !== '' && (editorFull.endsWith(`/${fnNorm}`) || fnNorm.split('/').pop() === baseName));
        if (matchesFile) {
          const line = Math.max(0, fn.line - 1);
          if (line < editor.document.lineCount) {
            const cur = bestPerLine.get(line);
            const score = order === 'self' ? fn.selfMs : fn.inclusiveMs;
            const curScore = cur ? (order === 'self' ? cur.selfMs : cur.inclusiveMs) : -1;
            if (score > curScore) bestPerLine.set(line, fn);
          }
        }
      }
      const opts: vscode.DecorationOptions[] = [];
      const labels: string[] = [];
      for (const [line, fn] of [...bestPerLine.entries()].sort((a, b) => a[0] - b[0])) {
        const text = `${fn.selfMs.toFixed(1)} ms self / ${fn.inclusiveMs.toFixed(1)} ms total`;
        const endCol = editor.document.lineAt(line).text.length;
        opts.push({ range: new vscode.Range(line, endCol, line, endCol), renderOptions: { after: { contentText: text } } });
        labels.push(`${line + 1}: ${text}`);
      }
      shown.set(editor.document.uri.toString(), labels);
      editor.setDecorations(deco, opts);
    }
  };

  const setContext = async (): Promise<void> => {
    if (disposed) return;
    await vscode.commands.executeCommand('setContext', 'opencsharp.profileOpen', profile !== undefined);
    await vscode.commands.executeCommand('setContext', 'opencsharp.profileOrder', order);
    if (disposed) return;
    emitter.fire(undefined);
    updateDecorations();
  };

  const provider: vscode.TreeDataProvider<ProfileFunc> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(fn) {
      const item = new vscode.TreeItem(fn.name, vscode.TreeItemCollapsibleState.None);
      const val = order === 'self' ? fn.selfMs : fn.inclusiveMs;
      const pct = profile && profile.totalMs > 0 ? ((val / profile.totalMs) * 100).toFixed(1) : '0.0';
      item.description = `${val.toFixed(1)} ms (${pct}%)`;
      item.tooltip = `${fn.name}\nSelf: ${fn.selfMs.toFixed(2)} ms\nInclusive: ${fn.inclusiveMs.toFixed(2)} ms\nSamples/Calls: ${fn.calls}`;
      if (fn.file) {
        let fullPath: string | undefined;
        if (isAbsolute(fn.file) && existsSync(fn.file)) {
          fullPath = fn.file;
        } else {
          for (const f of vscode.workspace.workspaceFolders ?? []) {
            const candidate = resolve(f.uri.fsPath, fn.file);
            if (existsSync(candidate)) { fullPath = candidate; break; }
          }
        }
        if (fullPath) {
          const line = Math.max(0, (fn.line ?? 1) - 1);
          const pos = new vscode.Position(line, 0);
          item.command = {
            command: 'vscode.open',
            title: fn.name,
            arguments: [vscode.Uri.file(fullPath), { selection: new vscode.Range(pos, pos) }],
          };
        }
      }
      return item;
    },
    getChildren() {
      if (!profile) return [];
      return [...profile.functions]
        .sort((a, b) => (order === 'self' ? b.selfMs - a.selfMs : b.inclusiveMs - a.inclusiveMs))
        .slice(0, 100);
    },
  };

  const view = vscode.window.createTreeView('opencsharp.profile', { treeDataProvider: provider });

  const openFile = async (uri?: vscode.Uri): Promise<void> => {
    let target = uri;
    if (!target) {
      const picked = await vscode.window.showOpenDialog({
        filters: { 'Speedscope Profile': ['json'] },
        canSelectMany: false,
      });
      target = picked?.[0];
    }
    if (!target) return;
    let text: string;
    try {
      const st = await stat(target.fsPath);
      if (st.size > MAX_PROFILE_BYTES) {
        void vscode.window.showErrorMessage(vscode.l10n.t('CPU profile file exceeds the 50 MB size limit.'));
        return;
      }
      text = await readFile(target.fsPath, 'utf8');
    } catch {
      void vscode.window.showErrorMessage(vscode.l10n.t('Could not parse CPU profile file.'));
      return;
    }
    if (disposed) return;
    const parsed = parseSpeedscope(text);
    if (!parsed) {
      void vscode.window.showErrorMessage(vscode.l10n.t('Could not parse CPU profile file.'));
      return;
    }
    profile = parsed;
    await setContext();
  };

  return {
    shown,
    disposables: [
      new vscode.Disposable(() => {
        disposed = true;
        profile = undefined;
        shown.clear();
      }),
      view,
      emitter,
      deco,
      vscode.window.onDidChangeVisibleTextEditors(updateDecorations),
      vscode.commands.registerCommand('opencsharp.openProfile', openFile),
      vscode.commands.registerCommand('opencsharp.profileProject', () => openFile()),
      vscode.commands.registerCommand('opencsharp.profile.sortBySelf', async () => { order = 'self'; await setContext(); }),
      vscode.commands.registerCommand('opencsharp.profile.sortByInclusive', async () => { order = 'inclusive'; await setContext(); }),
      vscode.commands.registerCommand('opencsharp.profile.close', async () => { profile = undefined; await setContext(); }),
    ],
  };
}

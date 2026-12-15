/**
 * Runs external .NET project tools (`dotnet build`, `dotnet format`) in trusted workspaces.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import { parseMsBuildOutput, splitCommandArgs } from './core/tools';
import { activeFolder, detectDotnetVersion, dotnetEnvFor, dotnetExecutable, ensureDotnetSdk, killProcessTree } from './launchpad';
import { decodeSource, type Workspace } from './workspace';

export interface ToolsController {
  disposables: vscode.Disposable[];
  analyseWorkspace(): Promise<void>;
  formatDocument(doc: vscode.TextDocument): Promise<vscode.TextEdit[] | undefined>;
}

function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
  onSpawn?: (child: ChildProcess) => void,
  onDone?: (child: ChildProcess) => void,
): Promise<{ stdout: string; stderr: string }> {
  const extraEnv = dotnetEnvFor(cmd);
  return new Promise((res) => {
    const child = execFile(
      cmd,
      args,
      { cwd, timeout: 60000, maxBuffer: 8 * 1024 * 1024, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
      (_err, stdout, stderr) => {
        onDone?.(child);
        res({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    onSpawn?.(child);
  });
}

export function registerTools(log: vscode.LogOutputChannel, workspace?: Workspace): ToolsController {
  const collection = vscode.languages.createDiagnosticCollection('OpenCSharp Build');
  const folderTickets = new Map<string, number>();
  const activeByFolder = new Map<string, ChildProcess>();
  const activeChildren = new Set<ChildProcess>();
  let disposed = false;

  const analyseFolder = async (folder: vscode.WorkspaceFolder, clearFirst = true, notifyMissing = false): Promise<void> => {
    if (disposed || !vscode.workspace.isTrusted) return;
    const folderKey = folder.uri.toString();
    const ticket = (folderTickets.get(folderKey) ?? 0) + 1;
    folderTickets.set(folderKey, ticket);
    const prevChild = activeByFolder.get(folderKey);
    if (prevChild) {
      activeByFolder.delete(folderKey);
      killProcessTree(prevChild);
    }
    const custom = vscode.workspace.getConfiguration('opencsharp', folder.uri).get<string>('build.command', '').trim();
    let parts: string[];
    if (custom) {
      parts = splitCommandArgs(custom);
    } else if (notifyMissing) {
      const sdk = await ensureDotnetSdk(folder.uri);
      if (!sdk || disposed || folderTickets.get(folderKey) !== ticket) return;
      parts = [sdk.executable, 'build', '--no-restore', '-v', 'q'];
    } else {
      const exe = dotnetExecutable(folder.uri);
      if (!(await detectDotnetVersion(exe, folder.uri.fsPath)) || disposed || folderTickets.get(folderKey) !== ticket) return;
      parts = [exe, 'build', '--no-restore', '-v', 'q'];
    }
    if (parts.length === 0) return;
    log.info(`Running build diagnostics: ${parts.join(' ')}`);
    const { stdout, stderr } = await runCommand(
      parts[0],
      parts.slice(1),
      folder.uri.fsPath,
      (child) => {
        activeChildren.add(child);
        activeByFolder.set(folderKey, child);
      },
      (child) => {
        activeChildren.delete(child);
        if (activeByFolder.get(folderKey) === child) activeByFolder.delete(folderKey);
      },
    );
    if (disposed || folderTickets.get(folderKey) !== ticket) return;
    const parsed = parseMsBuildOutput(`${stdout}\n${stderr}`);

    const byUri = new Map<string, vscode.Diagnostic[]>();
    for (const d of parsed) {
      const baseDir = d.project && isAbsolute(d.project) ? dirname(d.project) : folder.uri.fsPath;
      const abs = resolve(baseDir, d.file);
      const uri = vscode.Uri.file(abs).toString();
      const endLine = d.endLine ?? d.line;
      const endCol = d.endColumn !== undefined ? Math.max(endLine === d.line ? d.column + 1 : 0, d.endColumn) : d.column + 1;
      const range = new vscode.Range(d.line, d.column, endLine, endCol);
      const sev = d.severity === 'error'
        ? vscode.DiagnosticSeverity.Error
        : d.severity === 'warning'
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Information;
      const diag = new vscode.Diagnostic(range, d.message, sev);
      diag.source = 'dotnet build';
      diag.code = d.code;
      const list = byUri.get(uri) ?? [];
      list.push(diag);
      byUri.set(uri, list);
    }
    if (clearFirst) {
      const rawPrefix = folder.uri.toString().replace(/\/?$/, '/');
      const prefix = process.platform === 'win32' ? rawPrefix.toLowerCase() : rawPrefix;
      collection.forEach((uri) => {
        const cur = process.platform === 'win32' ? uri.toString().toLowerCase() : uri.toString();
        if (cur.startsWith(prefix)) collection.delete(uri);
      });
    }
    for (const [uriStr, list] of byUri) {
      collection.set(vscode.Uri.parse(uriStr), list);
    }
  };

  const analyseWorkspace = async (): Promise<void> => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('External build analysis is disabled in untrusted workspaces.'));
      return;
    }
    collection.clear();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      await analyseFolder(folder, false, true);
    }
  };

  const formatDocument = async (doc: vscode.TextDocument): Promise<vscode.TextEdit[] | undefined> => {
    if (!vscode.workspace.isTrusted || doc.uri.scheme !== 'file') return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri) ?? activeFolder();
    if (!folder) return undefined;
    const before = doc.getText();
    if (doc.isDirty) await doc.save();
    const cwd = workspace?.projectFor(doc.uri)?.dir ?? folder.uri.fsPath;
    const custom = vscode.workspace.getConfiguration('opencsharp', doc.uri).get<string>('format.command', '').trim();
    let parts: string[];
    if (custom) {
      parts = splitCommandArgs(custom);
    } else {
      const sdk = await ensureDotnetSdk(doc.uri);
      if (!sdk) return undefined;
      parts = [sdk.executable, 'format', '--include', doc.uri.fsPath];
    }
    if (parts.length === 0) return undefined;
    await runCommand(
      parts[0],
      parts.slice(1),
      cwd,
      (child) => activeChildren.add(child),
      (child) => activeChildren.delete(child),
    );
    if (disposed) return undefined;
    try {
      const after = decodeSource(await readFile(doc.uri.fsPath));
      if (after && after !== before) {
        const full = new vscode.Range(doc.positionAt(0), doc.positionAt(before.length));
        return [vscode.TextEdit.replace(full, after)];
      }
    } catch {
      // Ignore transient read errors
    }
    return undefined;
  };

  const onSave = vscode.workspace.onDidSaveTextDocument((doc) => {
    if (doc.languageId !== 'csharp' || !vscode.workspace.isTrusted) return;
    const mode = vscode.workspace.getConfiguration('opencsharp', doc.uri).get<string>('build.run', 'never');
    if (mode === 'onSave') {
      const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (folder) void analyseFolder(folder);
    }
  });

  const cmd = vscode.commands.registerCommand('opencsharp.analyseWorkspace', () => void analyseWorkspace());

  return {
    disposables: [
      new vscode.Disposable(() => {
        disposed = true;
        for (const c of activeChildren) killProcessTree(c);
        activeChildren.clear();
        activeByFolder.clear();
        folderTickets.clear();
      }),
      collection,
      onSave,
      cmd,
    ],
    analyseWorkspace,
    formatDocument,
  };
}

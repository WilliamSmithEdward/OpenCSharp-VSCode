/**
 * Runs external .NET project tools (`dotnet build`, `dotnet format`) in trusted workspaces.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import { parseMsBuildOutput, splitCommandArgs } from './core/tools';
import { activeFolder, detectDotnetVersion, dotnetEnvFor, dotnetExecutable, ensureDotnetSdk, killProcessTree } from './launchpad';
import { decodeSource, readFileBounded, type Workspace } from './workspace';

const MAX_FORMAT_BYTES = 10_000_000;
const MAX_BUILD_DIAGS_PER_FILE = 500;
const MAX_BUILD_DIAGS_TOTAL = 5000;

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
    let totalDiags = 0;
    for (const d of parsed) {
      if (totalDiags >= MAX_BUILD_DIAGS_TOTAL) break;
      const baseDir = d.project && isAbsolute(d.project) ? dirname(d.project) : folder.uri.fsPath;
      const abs = resolve(baseDir, d.file);
      const uri = vscode.Uri.file(abs).toString();
      const list = byUri.get(uri) ?? [];
      if (list.length >= MAX_BUILD_DIAGS_PER_FILE) continue;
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
      list.push(diag);
      byUri.set(uri, list);
      totalDiags++;
    }
    if (clearFirst) {
      const rawPrefix = folder.uri.toString().replace(/\/?$/, '/');
      const prefix = process.platform === 'win32' ? rawPrefix.toLowerCase() : rawPrefix;
      const toDelete: vscode.Uri[] = [];
      collection.forEach((uri) => {
        const cur = process.platform === 'win32' ? uri.toString().toLowerCase() : uri.toString();
        if (cur.startsWith(prefix)) toDelete.push(uri);
      });
      for (const uri of toDelete) collection.delete(uri);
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
    if (disposed || !vscode.workspace.isTrusted || doc.uri.scheme !== 'file') return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri) ?? activeFolder();
    if (!folder) return undefined;
    if (doc.isDirty) await doc.save();
    if (disposed || doc.isClosed) return undefined;
    const startVersion = doc.version;
    const before = doc.getText();
    if (before.length > MAX_FORMAT_BYTES) return undefined;
    const cwd = workspace?.projectFor(doc.uri)?.dir ?? folder.uri.fsPath;
    const custom = vscode.workspace.getConfiguration('opencsharp', doc.uri).get<string>('format.command', '').trim();
    let parts: string[];
    if (custom) {
      parts = splitCommandArgs(custom);
    } else {
      const sdk = await ensureDotnetSdk(doc.uri);
      if (!sdk || disposed || doc.isClosed || doc.version !== startVersion) return undefined;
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
    if (disposed || doc.isClosed || doc.version !== startVersion) return undefined;
    try {
      const buf = await readFileBounded(doc.uri.fsPath, MAX_FORMAT_BYTES);
      if (!buf || disposed || doc.isClosed || doc.version !== startVersion) return undefined;
      const after = decodeSource(buf);
      if (after && after !== before) {
        const full = new vscode.Range(doc.positionAt(0), doc.positionAt(before.length));
        return [vscode.TextEdit.replace(full, after)];
      }
    } catch {
      // Ignore transient read errors
    }
    return undefined;
  };

  const normUriKey = (uri: vscode.Uri): string => (process.platform === 'win32' ? uri.toString().toLowerCase() : uri.toString());
  const isBuildRelevantUri = (uri: vscode.Uri): boolean => {
    const p = uri.path.toLowerCase();
    return p.endsWith('.cs') || p.endsWith('.csproj') || p.endsWith('/directory.build.props') || p.endsWith('/directory.packages.props');
  };
  const isBuildRelevantDoc = (doc: vscode.TextDocument): boolean => (
    doc.languageId === 'csharp' || isBuildRelevantUri(doc.uri)
  );
  const lastSaveByUri = new Map<string, number>();
  const diskBuildTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const pruneOldSaves = (now: number): void => {
    if (lastSaveByUri.size <= 64) return;
    for (const [k, ts] of lastSaveByUri) {
      if (now - ts >= 5000) lastSaveByUri.delete(k);
    }
  };

  const onSave = vscode.workspace.onDidSaveTextDocument((doc) => {
    if (doc.uri.scheme !== 'file' || !isBuildRelevantDoc(doc) || !vscode.workspace.isTrusted) return;
    if (workspace?.excluded(doc.uri) || workspace?.isStubUri(doc.uri)) return;
    const mode = vscode.workspace.getConfiguration('opencsharp', doc.uri).get<string>('build.run', 'never');
    if (mode === 'onSave') {
      const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (folder) {
        const now = Date.now();
        pruneOldSaves(now);
        lastSaveByUri.set(normUriKey(doc.uri), now);
        const fKey = folder.uri.toString();
        const pending = diskBuildTimers.get(fKey);
        if (pending) { clearTimeout(pending); diskBuildTimers.delete(fKey); }
        void analyseFolder(folder);
      }
    }
  });

  const csWatcher = vscode.workspace.createFileSystemWatcher('**/*.{cs,csproj,props}');
  const scheduleDiskBuild = (uri: vscode.Uri, allowFolderEvent = false): void => {
    if (disposed || uri.scheme !== 'file' || !vscode.workspace.isTrusted) return;
    if (!allowFolderEvent && !isBuildRelevantUri(uri)) return;
    if (workspace?.excluded(uri) || workspace?.isStubUri(uri)) return;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return;
    const mode = vscode.workspace.getConfiguration('opencsharp', uri).get<string>('build.run', 'never');
    if (mode !== 'onSave') return;
    const uKey = normUriKey(uri);
    if (!allowFolderEvent && Date.now() - (lastSaveByUri.get(uKey) ?? 0) < 1500) return;
    const fKey = folder.uri.toString();
    const prev = diskBuildTimers.get(fKey);
    if (prev) clearTimeout(prev);
    diskBuildTimers.set(fKey, setTimeout(() => {
      diskBuildTimers.delete(fKey);
      if (disposed || !vscode.workspace.isTrusted) return;
      if (!allowFolderEvent && Date.now() - (lastSaveByUri.get(uKey) ?? 0) < 1500) return;
      void analyseFolder(folder);
    }, 500));
  };
  const deleteUnderUri = (targetUri: vscode.Uri): void => {
    const raw = targetUri.toString().replace(/\/+$/, '');
    const matchTarget = process.platform === 'win32' ? raw.toLowerCase() : raw;
    const matchPrefix = `${matchTarget}/`;
    const toDelete: vscode.Uri[] = [];
    collection.forEach((uri) => {
      const cmp = process.platform === 'win32' ? uri.toString().toLowerCase() : uri.toString();
      if (cmp === matchTarget || cmp.startsWith(matchPrefix)) toDelete.push(uri);
    });
    for (const uri of toDelete) collection.delete(uri);
  };

  const onDiskChange = csWatcher.onDidChange((uri) => scheduleDiskBuild(uri));
  const onDiskCreate = csWatcher.onDidCreate((uri) => scheduleDiskBuild(uri));
  const onDiskDelete = csWatcher.onDidDelete((uri) => {
    if (!isBuildRelevantUri(uri)) return;
    deleteUnderUri(uri);
    scheduleDiskBuild(uri);
  });
  const onDeleteFiles = vscode.workspace.onDidDeleteFiles((e) => {
    for (const uri of e.files) {
      deleteUnderUri(uri);
      scheduleDiskBuild(uri, true);
    }
  });
  const onRenameFiles = vscode.workspace.onDidRenameFiles((e) => {
    for (const { oldUri, newUri } of e.files) {
      deleteUnderUri(oldUri);
      scheduleDiskBuild(newUri, true);
    }
  });
  const onWorkspaceFolders = vscode.workspace.onDidChangeWorkspaceFolders((e) => {
    for (const folder of e.removed) deleteUnderUri(folder.uri);
  });

  const cmd = vscode.commands.registerCommand('opencsharp.analyseWorkspace', () => void analyseWorkspace());

  return {
    disposables: [
      new vscode.Disposable(() => {
        disposed = true;
        for (const t of diskBuildTimers.values()) clearTimeout(t);
        diskBuildTimers.clear();
        lastSaveByUri.clear();
        for (const c of activeChildren) killProcessTree(c);
        activeChildren.clear();
        activeByFolder.clear();
        folderTickets.clear();
      }),
      collection,
      csWatcher,
      onDiskChange,
      onDiskCreate,
      onDiskDelete,
      onDeleteFiles,
      onRenameFiles,
      onWorkspaceFolders,
      onSave,
      cmd,
    ],
    analyseWorkspace,
    formatDocument,
  };
}

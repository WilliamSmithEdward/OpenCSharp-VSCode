/**
 * OpenCSharp Launchpad sidebar view and .NET SDK / project action commands.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync, rmSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import * as vscode from 'vscode';
import {
  defaultTfmForSdk, isRunnableProject, looseFileCsprojXml, parseDotnetMajorVersion, type CsProjInfo,
} from './core/csproj';
import { KEYWORDS } from './core/lexer';
import { namespaceForPath } from './core/move';
import { parseDotnetListSdks, parseGlobalJson, standardDotnetCandidates, updateGlobalJson } from './core/sdk';
import { isRealDocumentUri, readFileBounded, type Workspace } from './workspace';

const MAX_GLOBAL_JSON_BYTES = 262_144;
const activeSdkProbes = new Set<ChildProcess>();

const DOTNET_DOWNLOAD_URL = 'https://dotnet.microsoft.com/download';

export interface DiscoveredSdk {
  executable: string;
  version: string;
  major: number;
  sdkDir: string;
}

export function activeFolder(): vscode.WorkspaceFolder | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const f = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (f) return f;
  }
  return vscode.workspace.workspaceFolders?.[0];
}

export function dotnetExecutable(uri?: vscode.Uri): string {
  if (!vscode.workspace.isTrusted) return 'dotnet';
  const cfg = vscode.workspace.getConfiguration('opencsharp', uri).get<string>('dotnet.executable', '').trim();
  if (cfg) return cfg;
  for (const candidate of standardDotnetCandidates(process.platform, process.env, homedir())) {
    if (existsSync(candidate)) return candidate;
  }
  return 'dotnet';
}

export function dotnetEnvFor(exe: string): Record<string, string> | undefined {
  if (!isAbsolute(exe)) return undefined;
  return { DOTNET_ROOT: dirname(exe) };
}

export function detectDotnetVersion(exe: string, cwd?: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const extraEnv = dotnetEnvFor(exe);
    const child = execFile(
      exe,
      ['--version'],
      { timeout: 5000, cwd, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
      (err, stdout) => {
        activeSdkProbes.delete(child);
        if (err) resolve(undefined);
        else resolve(stdout.trim() || undefined);
      },
    );
    activeSdkProbes.add(child);
  });
}

function listSdksForExe(exe: string): Promise<DiscoveredSdk[]> {
  return new Promise((resolve) => {
    const extraEnv = dotnetEnvFor(exe);
    const child = execFile(
      exe,
      ['--list-sdks'],
      { timeout: 5000, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
      (err, stdout) => {
        activeSdkProbes.delete(child);
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(parseDotnetListSdks(stdout).map((s) => ({ executable: exe, ...s })));
      },
    );
    activeSdkProbes.add(child);
  });
}

/** Discovers all installed .NET SDKs across configured path, PATH, and standard OS install directories. */
export async function discoverDotnetSdks(uri?: vscode.Uri): Promise<DiscoveredSdk[]> {
  const rawPaths: string[] = [];
  if (vscode.workspace.isTrusted) {
    const cfg = vscode.workspace.getConfiguration('opencsharp', uri).get<string>('dotnet.executable', '').trim();
    if (cfg) rawPaths.push(cfg);
  }
  rawPaths.push(...standardDotnetCandidates(process.platform, process.env, homedir()));

  const uniqueExes: string[] = [];
  const seenReal = new Set<string>();
  for (const p of rawPaths) {
    if (!existsSync(p)) continue;
    let canonical = p;
    try {
      canonical = realpathSync(p);
    } catch { /* keep raw */ }
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (!seenReal.has(key)) {
      seenReal.add(key);
      uniqueExes.push(p);
    }
  }

  const lists = await Promise.all(uniqueExes.map(listSdksForExe));
  const merged: DiscoveredSdk[] = [];
  const seenSdk = new Set<string>();
  for (const list of lists) {
    for (const s of list) {
      const k = `${s.version}@${s.sdkDir.toLowerCase()}`;
      if (!seenSdk.has(k)) {
        seenSdk.add(k);
        merged.push(s);
      }
    }
  }
  merged.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  return merged;
}

export async function promptLocateDotnetExecutable(): Promise<string | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: vscode.l10n.t('Select dotnet Executable'),
    filters: process.platform === 'win32' ? { 'Executable': ['exe'] } : undefined,
  });
  const chosen = picked?.[0]?.fsPath;
  if (!chosen) return undefined;
  const ver = await detectDotnetVersion(chosen);
  if (!ver) {
    void vscode.window.showErrorMessage(vscode.l10n.t('"{0}" is not a valid dotnet SDK executable.', chosen));
    return undefined;
  }
  const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await vscode.workspace.getConfiguration('opencsharp').update('dotnet.executable', chosen, target);
  void vscode.window.setStatusBarMessage(vscode.l10n.t('Configured .NET SDK {0} ({1})', ver, chosen), 3500);
  return chosen;
}

/**
 * Ensures a working .NET SDK is available before invoking CLI commands;
 * if missing, shows an actionable prompt to download, locate, or configure `dotnet`.
 */
export async function ensureDotnetSdk(uri?: vscode.Uri): Promise<{ executable: string; version: string } | undefined> {
  const cwd = activeFolder()?.uri.fsPath;
  const exe = dotnetExecutable(uri);
  const ver = await detectDotnetVersion(exe, cwd);
  if (ver) return { executable: exe, version: ver };

  const downloadBtn = vscode.l10n.t('Download .NET SDK');
  const locateBtn = vscode.l10n.t('Locate dotnet...');
  const settingsBtn = vscode.l10n.t('Open Settings');
  const choice = await vscode.window.showWarningMessage(
    vscode.l10n.t('.NET SDK was not found. Install the .NET SDK or locate an existing dotnet executable. Editing and IntelliSense still work without it.'),
    downloadBtn,
    locateBtn,
    settingsBtn,
  );
  if (choice === downloadBtn) {
    void vscode.env.openExternal(vscode.Uri.parse(DOTNET_DOWNLOAD_URL));
  } else if (choice === locateBtn) {
    const located = await promptLocateDotnetExecutable();
    if (located) {
      const locatedVer = await detectDotnetVersion(located, cwd);
      if (locatedVer) return { executable: located, version: locatedVer };
    }
  } else if (choice === settingsBtn) {
    void vscode.commands.executeCommand('opencsharp.openSettings');
  }
  return undefined;
}

interface ActionRow {
  kind: 'action';
  label: string;
  tip: string;
  command: string;
  icon: string;
  trustedOnly?: boolean;
}

interface GroupRow {
  kind: 'group';
  label: string;
  children: ActionRow[];
}

type TreeRow = GroupRow | ActionRow | { kind: 'info'; label: string; tip: string; icon: string; command?: string };

const GROUPS: GroupRow[] = [
  {
    kind: 'group',
    label: 'Run & Debug',
    children: [
      { kind: 'action', label: 'Run Current C# File', tip: 'Run the active single-file C# script with dotnet run (.NET 10+)', command: 'opencsharp.runFile', icon: 'play', trustedOnly: true },
      { kind: 'action', label: 'Run Project', tip: 'Run the .NET project with dotnet run', command: 'opencsharp.runProject', icon: 'play', trustedOnly: true },
      { kind: 'action', label: 'Debug Project', tip: 'Start debugging the .NET project', command: 'opencsharp.debugProject', icon: 'debug-alt', trustedOnly: true },
      { kind: 'action', label: 'Build Project', tip: 'Compile the solution or project with dotnet build', command: 'opencsharp.buildProject', icon: 'tools', trustedOnly: true },
      { kind: 'action', label: 'Profile Project', tip: 'Open or collect a .NET CPU profile', command: 'opencsharp.profileProject', icon: 'dashboard', trustedOnly: true },
    ],
  },
  {
    kind: 'group',
    label: 'Project & Packages',
    children: [
      { kind: 'action', label: 'New .NET Project...', tip: 'Scaffold a new .NET project with dotnet new', command: 'opencsharp.newProject', icon: 'folder-library', trustedOnly: true },
      { kind: 'action', label: 'New C# Type...', tip: 'Create a new class, interface, record, struct, enum, or test class', command: 'opencsharp.newType', icon: 'new-file' },
      { kind: 'action', label: 'Add NuGet Package...', tip: 'Install a NuGet package into the project with dotnet add package', command: 'opencsharp.addPackage', icon: 'package', trustedOnly: true },
      { kind: 'action', label: 'Set Startup Project', tip: 'Choose which runnable .NET project F5 and Run Project launch by default', command: 'opencsharp.setStartupProject', icon: 'star-full' },
      { kind: 'action', label: 'Select .NET SDK', tip: 'Switch between multiple installed .NET SDKs or locate dotnet', command: 'opencsharp.selectDotnetSdk', icon: 'versions' },
      { kind: 'action', label: 'Select Target Framework', tip: 'Switch active TargetFramework for multi-targeted projects', command: 'opencsharp.selectTargetFramework', icon: 'layers' },
      { kind: 'action', label: 'Restore Packages', tip: 'Run dotnet restore for NuGet packages', command: 'opencsharp.restorePackages', icon: 'cloud-download', trustedOnly: true },
      { kind: 'action', label: 'Clean Project', tip: 'Run dotnet clean to clear build artifacts', command: 'opencsharp.cleanProject', icon: 'trash', trustedOnly: true },
      { kind: 'action', label: 'Analyse Workspace', tip: 'Run dotnet build diagnostics across the workspace', command: 'opencsharp.analyseWorkspace', icon: 'search', trustedOnly: true },
    ],
  },
  {
    kind: 'group',
    label: 'Workspace',
    children: [
      { kind: 'action', label: 'Run All Tests', tip: 'Runs all discovered xUnit, NUnit, and MSTest suites in the Testing view.', command: 'testing.runAll', icon: 'run-all' },
      { kind: 'action', label: 'Open Test Explorer', tip: 'Focuses the VS Code Testing view.', command: 'workbench.view.testing.focus', icon: 'beaker' },
      { kind: 'action', label: 'Go to Test or Tested Type', tip: 'Jump between a C# type and its test class', command: 'opencsharp.goToTest', icon: 'go-to-file' },
      { kind: 'action', label: 'Reindex Workspace', tip: 'Rescan all C# files and projects', command: 'opencsharp.reindex', icon: 'refresh' },
      { kind: 'action', label: 'Open Settings', tip: 'Configure OpenCSharp in the visual settings page', command: 'opencsharp.openSettings', icon: 'gear' },
      { kind: 'action', label: 'Show Output Log', tip: 'Open the OpenCSharp output log channel', command: 'opencsharp.showLog', icon: 'output' },
      { kind: 'action', label: 'Get Started', tip: 'Opens the OpenCSharp walkthrough: SDK, debugging, and tests.', command: 'workbench.action.openWalkthrough', icon: 'mortar-board' },
    ],
  },
];

export function projectCwdFromArg(arg?: unknown): string | undefined {
  if (arg && typeof arg === 'object' && 'dir' in arg && typeof (arg as { dir: unknown }).dir === 'string') {
    return (arg as { dir: string }).dir;
  }
  return undefined;
}

export function defaultProjectDir(workspace: Workspace, arg?: unknown): string | undefined {
  const fromArg = projectCwdFromArg(arg);
  if (fromArg) return fromArg;
  const ed = vscode.window.activeTextEditor;
  if (ed) {
    const nearest = workspace.projectFor(ed.document.uri);
    if (nearest) return nearest.dir;
  }
  const startup = workspace.startupProject();
  if (startup) return startup.dir;
  const all = [...workspace.index.projects.values()];
  if (all.length === 1) return dirname(vscode.Uri.parse(all[0].uri).fsPath);
  return undefined;
}

/** Saves any dirty C# / project files before building, running, or debugging so stale code is never executed. */
export async function saveDirtyCSharpFiles(): Promise<void> {
  const dirty = vscode.workspace.textDocuments.filter((d) =>
    !d.isClosed && d.isDirty && d.uri.scheme === 'file'
    && (d.languageId === 'csharp' || /\.(?:cs|csproj|props|targets|razor|cshtml)$/i.test(d.uri.fsPath))
  );
  await Promise.all(dirty.map((d) => d.save()));
}

/** Resolves the best runnable project from an explicit arg, active editor, Startup Project, or interactive QuickPick. */
export async function resolveRunnableProject(
  workspace: Workspace,
  arg?: unknown,
  allowPrompt = true,
): Promise<{ proj: CsProjInfo; dir: string } | undefined> {
  if (arg && typeof arg === 'object' && 'proj' in arg && (arg as { proj?: CsProjInfo }).proj) {
    const proj = (arg as { proj: CsProjInfo }).proj;
    return { proj, dir: projectCwdFromArg(arg) ?? dirname(vscode.Uri.parse(proj.uri).fsPath) };
  }
  const fromArg = projectCwdFromArg(arg);
  if (fromArg) {
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    for (const proj of workspace.index.projects.values()) {
      const dir = dirname(vscode.Uri.parse(proj.uri).fsPath);
      if (norm(dir) === norm(fromArg)) return { proj, dir };
    }
  }
  const ed = vscode.window.activeTextEditor;
  const nearest = ed && ed.document.uri.scheme === 'file' ? workspace.projectFor(ed.document.uri) : undefined;
  if (nearest && isRunnableProject(nearest.proj)) return nearest;

  const startup = workspace.startupProject();
  if (startup) return startup;

  const runnable = workspace.runnableProjects();
  if (allowPrompt && runnable.length > 1) {
    const picked = await vscode.window.showQuickPick(
      runnable.map((r) => ({
        label: r.proj.name,
        description: r.proj.targetFramework ?? '',
        detail: vscode.workspace.asRelativePath(vscode.Uri.parse(r.proj.uri)),
        entry: r,
      })),
      { placeHolder: vscode.l10n.t('Select a Startup Project to run') },
    );
    if (!picked) return undefined;
    workspace.setStartupProject(picked.entry.proj.uri);
    return picked.entry;
  }

  if (nearest) return nearest;
  const all = [...workspace.index.projects.values()];
  if (all.length === 1) return { proj: all[0], dir: dirname(vscode.Uri.parse(all[0].uri).fsPath) };
  return undefined;
}

/** Terminates a child process and its descendant process tree cleanly without leaving orphaned .NET/testhost processes. */
export function killProcessTree(child: ChildProcess | undefined): void {
  if (!child || child.killed || child.exitCode !== null) return;
  const pid = child.pid;
  if (pid && process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { /* fallback below */ });
    } catch { /* fallback below */ }
  } else if (pid) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch { /* process may not be group leader; fall through to direct kill */ }
  }
  try {
    child.kill();
  } catch { /* already exited */ }
}

const MAX_LOOSE_RUN_DIRS = 16;
const looseRunDirs = new Map<string, string>();

/** Removes all ephemeral loose-file run directories created during this session. */
export function cleanupLooseRunDirs(): void {
  for (const dir of looseRunDirs.values()) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* best-effort temp cleanup */ }
  }
  looseRunDirs.clear();
}

async function ensureLooseRunDir(key: string): Promise<string> {
  const existing = looseRunDirs.get(key);
  if (existing) {
    // Refresh LRU position so recently used scripts stay cached
    looseRunDirs.delete(key);
    looseRunDirs.set(key, existing);
    return existing;
  }
  const dir = await mkdtemp(join(tmpdir(), 'opencsharp-run-'));
  looseRunDirs.set(key, dir);
  while (looseRunDirs.size > MAX_LOOSE_RUN_DIRS) {
    const oldest = looseRunDirs.entries().next().value;
    if (!oldest) break;
    looseRunDirs.delete(oldest[0]);
    void rm(oldest[1], { recursive: true, force: true }).catch(() => undefined);
  }
  return dir;
}

/**
 * Prepares `dotnet run` arguments for a standalone `.cs` file or untitled C# scratch buffer.
 * Uses native `dotnet run <file.cs>` on .NET 10+ and a cached ephemeral `.csproj` wrapper on .NET 6-9.
 */
export async function prepareLooseFileRun(
  doc: vscode.TextDocument,
  sdkVersion?: string,
  forceProject = false,
): Promise<{ args: string[]; cwd: string; projectPath?: string }> {
  const isFile = doc.uri.scheme === 'file';
  if (isFile && doc.isDirty) await doc.save();
  const sourceText = doc.getText();
  const sdkMajor = parseDotnetMajorVersion(sdkVersion);

  if (isFile && !forceProject && sdkMajor !== undefined && sdkMajor >= 10) {
    return { args: ['run', doc.uri.fsPath], cwd: dirname(doc.uri.fsPath) };
  }

  const key = isFile ? doc.uri.fsPath : doc.uri.toString();
  const tempDir = await ensureLooseRunDir(key);

  const hasFileDirectives = /^#:/m.test(sourceText.slice(0, 4096));
  let compileTarget: string;
  if (!isFile || hasFileDirectives) {
    const mirrorPath = join(tempDir, 'Program.cs');
    const sanitized = hasFileDirectives ? sourceText.replace(/^#:/gm, '// #:') : sourceText;
    await writeFile(mirrorPath, sanitized, 'utf8');
    compileTarget = mirrorPath;
  } else {
    compileTarget = doc.uri.fsPath;
  }

  const csprojPath = join(tempDir, 'Run.csproj');
  const xml = looseFileCsprojXml(compileTarget, defaultTfmForSdk(sdkVersion), sourceText);
  const existingXml = await readFile(csprojPath, 'utf8').catch(() => undefined);
  if (existingXml !== xml) {
    await writeFile(csprojPath, xml, 'utf8');
  }
  const cwd = isFile ? dirname(doc.uri.fsPath) : (activeFolder()?.uri.fsPath ?? tempDir);
  return { args: ['run', '--project', csprojPath], cwd, projectPath: csprojPath };
}

async function runDotnetTask(name: string, args: string[], folder?: vscode.WorkspaceFolder, cwdOverride?: string): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage(vscode.l10n.t('OpenCSharp cannot run .NET commands in an untrusted workspace.'));
    return;
  }
  const target = folder ?? activeFolder();
  const sdk = await ensureDotnetSdk(target?.uri);
  if (!sdk) return;
  const extraEnv = dotnetEnvFor(sdk.executable);
  const exec = new vscode.ProcessExecution(sdk.executable, args, {
    cwd: cwdOverride ?? target?.uri.fsPath,
    ...(extraEnv ? { env: extraEnv } : {}),
  });
  const task = new vscode.Task({ type: 'opencsharp', task: name }, target ?? vscode.TaskScope.Workspace, name, 'OpenCSharp', exec);
  void vscode.tasks.executeTask(task);
}

export function registerLaunchpad(workspace: Workspace, log: vscode.LogOutputChannel): vscode.Disposable[] {
  let disposed = false;
  let sdkProbed = false;
  let sdkRefreshSeq = 0;
  let sdkVersion: string | undefined;
  let activeExe = 'dotnet';
  let installedSdks: DiscoveredSdk[] = [];
  const emitter = new vscode.EventEmitter<TreeRow | undefined>();

  const refreshSdk = async (): Promise<void> => {
    if (disposed) return;
    sdkProbed = true;
    const seq = ++sdkRefreshSeq;
    const folder = activeFolder();
    const exe = dotnetExecutable(folder?.uri);
    const [ver, all] = await Promise.all([
      detectDotnetVersion(exe, folder?.uri.fsPath),
      discoverDotnetSdks(folder?.uri),
    ]);
    if (disposed || seq !== sdkRefreshSeq) return;
    activeExe = exe;
    sdkVersion = ver;
    installedSdks = all;
    await vscode.commands.executeCommand('setContext', 'opencsharp.dotnetFound', sdkVersion !== undefined);
    if (!disposed) emitter.fire(undefined);
  };
  const ensureSdkProbed = (): void => {
    if (!sdkProbed && !disposed) void refreshSdk();
  };
  const hasCSharpContext = (): boolean => (
    workspace.workspaceFileCount > 0
    || workspace.index.projects.size > 0
    || vscode.workspace.textDocuments.some((d) => !d.isClosed && d.languageId === 'csharp' && isRealDocumentUri(d.uri))
  );
  if (hasCSharpContext()) ensureSdkProbed();

  const provider: vscode.TreeDataProvider<TreeRow> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(row) {
      if (row.kind === 'group') {
        const item = new vscode.TreeItem(vscode.l10n.t(row.label), vscode.TreeItemCollapsibleState.Collapsed);
        return item;
      }
      if (row.kind === 'info') {
        const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
        item.tooltip = row.tip;
        item.iconPath = new vscode.ThemeIcon(row.icon);
        if (row.command) {
          item.command = { command: row.command, title: row.label };
        }
        return item;
      }
      const item = new vscode.TreeItem(vscode.l10n.t(row.label), vscode.TreeItemCollapsibleState.None);
      item.tooltip = vscode.l10n.t(row.tip);
      item.iconPath = new vscode.ThemeIcon(row.icon);
      const args = row.command === 'workbench.action.openWalkthrough' ? ['WilliamSmithE.opencsharp#opencsharp.start', false] : undefined;
      item.command = { command: row.command, title: vscode.l10n.t(row.label), arguments: args };
      return item;
    },
    getChildren(row) {
      if (!row) {
        ensureSdkProbed();
        const multiSuffix = installedSdks.length > 1 ? ` (${installedSdks.length} SDKs)` : '';
        const sdkLabel = sdkVersion
          ? `${vscode.l10n.t('.NET SDK {0}', sdkVersion)}${multiSuffix}`
          : vscode.l10n.t('.NET SDK not found (click to set up)');
        const sdkListTip = installedSdks.length > 1
          ? `\n${installedSdks.map((s) => `${s.version} (${s.executable})`).join('\n')}`
          : '';
        const infoRow: TreeRow = {
          kind: 'info',
          label: sdkLabel,
          tip: sdkVersion
            ? `${vscode.l10n.t('Detected .NET SDK {0}', sdkVersion)} (${activeExe})${sdkListTip}\n${vscode.l10n.t('Click to switch .NET SDK')}`
            : vscode.l10n.t('Click to download the .NET SDK or locate an existing dotnet executable'),
          icon: sdkVersion ? 'check' : 'warning',
          command: 'opencsharp.selectDotnetSdk',
        };
        const indexRow: TreeRow = {
          kind: 'info',
          label: workspace.indexing
            ? vscode.l10n.t('Indexing workspace...')
            : vscode.l10n.t('{0} files, {1} symbols', workspace.workspaceFileCount, workspace.workspaceSymbolCount),
          tip: vscode.l10n.t(
            'Workspace index ({0} files, {1} symbols) plus {2} .NET BCL/NuGet stub symbols',
            workspace.workspaceFileCount,
            workspace.workspaceSymbolCount,
            workspace.index.stubSymbolCount,
          ),
          icon: 'database',
        };
        return [infoRow, indexRow, ...GROUPS];
      }
      if (row.kind === 'group') {
        return row.children.filter((c) => !c.trustedOnly || vscode.workspace.isTrusted);
      }
      return [];
    },
  };

  const view = vscode.window.createTreeView('opencsharp.launchpad', { treeDataProvider: provider });

  const newTypeCmd = vscode.commands.registerCommand('opencsharp.newType', async (folderArg?: vscode.Uri | { dir?: string; path?: string }) => {
    const kind = await vscode.window.showQuickPick(
      ['class', 'interface', 'record', 'record struct', 'struct', 'enum', 'xunit test class'],
      { placeHolder: vscode.l10n.t('Select the C# type kind to create') },
    );
    if (!kind) return;
    const name = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Enter the name of the new {0}', kind),
      placeHolder: kind === 'interface' ? 'IMyService' : kind === 'xunit test class' ? 'MyServiceTests' : 'MyType',
      validateInput: (v) => {
        const t = v.trim();
        return /^[A-Za-z_][A-Za-z0-9_]*$/.test(t) && !KEYWORDS.has(t)
          ? undefined
          : vscode.l10n.t('Enter a valid C# identifier');
      },
    });
    if (!name) return;
    let argDir = folderArg && 'fsPath' in folderArg
      ? folderArg.fsPath
      : (folderArg && 'dir' in folderArg && folderArg.dir ? folderArg.dir : (folderArg && 'path' in folderArg ? folderArg.path : undefined));
    if (argDir) {
      try {
        if (statSync(argDir).isFile()) argDir = dirname(argDir);
      } catch { /* ignore */ }
    }
    const folder = argDir ?? (vscode.window.activeTextEditor ? dirname(vscode.window.activeTextEditor.document.uri.fsPath) : activeFolder()?.uri.fsPath);
    if (!folder) return;

    const wsFolder = activeFolder();
    const nearest = workspace.projectFor(vscode.Uri.file(folder));
    const rootNs = nearest?.proj.rootNamespace ?? nearest?.proj.name ?? wsFolder?.name ?? 'App';
    const baseDir = nearest?.dir ?? wsFolder?.uri.fsPath;
    const relDir = baseDir ? relative(baseDir, folder) : '';
    const ns = namespaceForPath(rootNs, relDir);
    const trimmed = name.trim();
    const body = kind === 'record'
      ? `namespace ${ns};\n\npublic sealed record ${trimmed}();\n`
      : kind === 'record struct'
        ? `namespace ${ns};\n\npublic readonly record struct ${trimmed}();\n`
        : kind === 'xunit test class'
          ? `using Xunit;\n\nnamespace ${ns};\n\npublic class ${trimmed}\n{\n    [Fact]\n    public void Works()\n    {\n        \n    }\n}\n`
          : `namespace ${ns};\n\npublic ${kind} ${trimmed}\n{\n    \n}\n`;
    const filePath = join(folder, `${trimmed}.cs`);
    if (existsSync(filePath)) {
      void vscode.window.showWarningMessage(vscode.l10n.t('{0} already exists.', `${trimmed}.cs`));
      return;
    }
    const fileUri = vscode.Uri.file(filePath);
    await vscode.workspace.fs.writeFile(fileUri, Buffer.from(body, 'utf8'));
    const doc = await vscode.workspace.openTextDocument(fileUri);
    const cursorPos = kind === 'record' || kind === 'record struct'
      ? new vscode.Position(2, body.split('\n')[2].indexOf('(') + 1)
      : kind === 'xunit test class'
        ? new vscode.Position(9, 8)
        : new vscode.Position(4, 4);
    await vscode.window.showTextDocument(doc, { selection: new vscode.Range(cursorPos, cursorPos) });
    log.info(`Created ${fileUri.fsPath}`);
  });

  const newProjectCmd = vscode.commands.registerCommand('opencsharp.newProject', async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenCSharp cannot run .NET commands in an untrusted workspace.'));
      return;
    }
    const folder = activeFolder();
    if (!folder) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a folder first to create a .NET project.'));
      return;
    }
    const picked = await vscode.window.showQuickPick(
      [
        { label: 'console', description: 'Console App' },
        { label: 'webapi', description: 'ASP.NET Core Web API' },
        { label: 'classlib', description: 'Class Library' },
        { label: 'xunit', description: 'xUnit Test Project' },
        { label: 'nunit', description: 'NUnit Test Project' },
        { label: 'mstest', description: 'MSTest Test Project' },
        { label: 'blazor', description: 'Blazor Web App' },
        { label: 'worker', description: 'Worker Service' },
      ],
      { placeHolder: vscode.l10n.t('Select a .NET project template') },
    );
    if (!picked) return;
    const projName = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Enter the new project name'),
      placeHolder: 'MyApp',
      validateInput: (v) => (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(v.trim()) ? undefined : vscode.l10n.t('Enter a valid project name')),
    });
    if (!projName) return;
    void runDotnetTask('New .NET Project', ['new', picked.label, '-n', projName.trim()], folder);
  });

  const addPackageCmd = vscode.commands.registerCommand('opencsharp.addPackage', async (arg?: unknown) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenCSharp cannot run .NET commands in an untrusted workspace.'));
      return;
    }
    let targetDir = defaultProjectDir(workspace, arg);
    if (!targetDir && workspace.index.projects.size > 1) {
      const picked = await vscode.window.showQuickPick(
        [...workspace.index.projects.values()].map((p) => ({
          label: p.name,
          description: p.targetFramework ?? '',
          dir: dirname(vscode.Uri.parse(p.uri).fsPath),
        })),
        { placeHolder: vscode.l10n.t('Select the target project') },
      );
      if (!picked) return;
      targetDir = picked.dir;
    }
    const pkgId = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Enter the NuGet package ID (optional @version, e.g. Serilog@4.2.0)'),
      placeHolder: 'Serilog',
      validateInput: (v) => (/^[A-Za-z0-9_.-]+(?:@[A-Za-z0-9_.*+-]+)?$/.test(v.trim()) ? undefined : vscode.l10n.t('Enter a valid NuGet package ID')),
    });
    if (!pkgId) return;
    const [id, ver] = pkgId.trim().split('@');
    const args = ['add', 'package', id, ...(ver ? ['--version', ver] : [])];
    void runDotnetTask('Add NuGet Package', args, undefined, targetDir);
  });

  const removePackageCmd = vscode.commands.registerCommand('opencsharp.removePackage', (arg?: { name?: string; dir?: string }) => {
    if (!arg?.name) return;
    void runDotnetTask('Remove NuGet Package', ['remove', 'package', arg.name], undefined, arg.dir);
  });

  const selectDotnetSdkCmd = vscode.commands.registerCommand('opencsharp.selectDotnetSdk', async () => {
    const folder = activeFolder();
    const sdks = await discoverDotnetSdks(folder?.uri);
    const currentExe = dotnetExecutable(folder?.uri);
    const currentVer = await detectDotnetVersion(currentExe, folder?.uri.fsPath);
    const globalJsonPath = folder ? join(folder.uri.fsPath, 'global.json') : undefined;
    const existingGlobalJson = globalJsonPath
      ? await readFileBounded(globalJsonPath, MAX_GLOBAL_JSON_BYTES).then((b) => b?.toString('utf8')).catch(() => undefined)
      : undefined;
    const pinnedVer = existingGlobalJson ? parseGlobalJson(existingGlobalJson)?.version : undefined;
    const configuredExe = vscode.workspace.getConfiguration('opencsharp', folder?.uri).get<string>('dotnet.executable', '').trim();

    type SdkPick = vscode.QuickPickItem & { action: 'sdk' | 'locate' | 'download' | 'reset'; sdk?: DiscoveredSdk };
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const items: SdkPick[] = sdks.map((s) => {
      const isCurrentExe = norm(s.executable) === norm(currentExe);
      const isActive = isCurrentExe && s.version === currentVer;
      return {
        label: `${isActive ? '$(check) ' : ''}.NET SDK ${s.version}`,
        description: isActive
          ? (pinnedVer === s.version ? vscode.l10n.t('Active (global.json)') : vscode.l10n.t('Active'))
          : (isCurrentExe ? vscode.l10n.t('Pin in global.json') : s.executable),
        detail: s.sdkDir,
        action: 'sdk',
        sdk: s,
      };
    });
    items.push(
      { label: `$(folder-opened) ${vscode.l10n.t('Locate dotnet Executable...')}`, description: vscode.l10n.t('Browse for a custom dotnet binary'), action: 'locate' },
      { label: `$(cloud-download) ${vscode.l10n.t('Download .NET SDK...')}`, description: DOTNET_DOWNLOAD_URL, action: 'download' },
    );
    if (configuredExe || pinnedVer) {
      items.push({
        label: `$(refresh) ${vscode.l10n.t('Reset to Auto-Detect / Latest SDK')}`,
        description: vscode.l10n.t('Clear custom executable and global.json SDK pin'),
        action: 'reset',
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: currentVer
        ? vscode.l10n.t('Select .NET SDK (active: {0})', currentVer)
        : vscode.l10n.t('No .NET SDK detected. Download or locate dotnet.'),
    });
    if (!picked) return;

    if (picked.action === 'download') {
      void vscode.env.openExternal(vscode.Uri.parse(DOTNET_DOWNLOAD_URL));
      return;
    }
    if (picked.action === 'locate') {
      await promptLocateDotnetExecutable();
      await refreshSdk();
      return;
    }
    const tryWriteGlobalJson = async (filePath: string, content: string): Promise<boolean> => {
      try {
        await writeFile(filePath, content, 'utf8');
        return true;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(vscode.l10n.t('Failed to update global.json: {0}', detail));
        return false;
      }
    };

    if (picked.action === 'reset') {
      const cfgTarget = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await vscode.workspace.getConfiguration('opencsharp').update('dotnet.executable', undefined, cfgTarget);
      if (globalJsonPath && existingGlobalJson && pinnedVer) {
        if (!await tryWriteGlobalJson(globalJsonPath, updateGlobalJson(existingGlobalJson, undefined))) return;
      }
      await refreshSdk();
      void vscode.window.setStatusBarMessage(vscode.l10n.t('Reset .NET SDK selection to auto-detect'), 2500);
      return;
    }
    if (picked.action === 'sdk' && picked.sdk) {
      const chosen = picked.sdk;
      const exeDiffers = norm(chosen.executable) !== norm(currentExe);
      if (exeDiffers) {
        const cfgTarget = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        await vscode.workspace.getConfiguration('opencsharp').update('dotnet.executable', chosen.executable, cfgTarget);
      }
      const nextVer = await detectDotnetVersion(chosen.executable, folder?.uri.fsPath);
      if (nextVer !== chosen.version && globalJsonPath) {
        if (!await tryWriteGlobalJson(globalJsonPath, updateGlobalJson(existingGlobalJson, chosen.version))) return;
      }
      await refreshSdk();
      void vscode.window.setStatusBarMessage(vscode.l10n.t('Switched active .NET SDK to {0}', chosen.version), 3000);
    }
  });

  const globalJsonWatcher = vscode.workspace.createFileSystemWatcher('**/global.json');
  let sdkDebounce: ReturnType<typeof setTimeout> | undefined;
  let treeDebounce: ReturnType<typeof setTimeout> | undefined;
  const scheduleRefreshSdk = (): void => {
    if (disposed) return;
    if (sdkDebounce) clearTimeout(sdkDebounce);
    sdkDebounce = setTimeout(() => {
      sdkDebounce = undefined;
      void refreshSdk();
    }, 250);
  };
  const scheduleTreeRefresh = (): void => {
    if (disposed) return;
    if (!sdkProbed && hasCSharpContext()) ensureSdkProbed();
    if (treeDebounce) clearTimeout(treeDebounce);
    treeDebounce = setTimeout(() => {
      treeDebounce = undefined;
      if (!disposed) emitter.fire(undefined);
    }, 150);
  };

  const openNugetOrgCmd = vscode.commands.registerCommand('opencsharp.openNugetOrg', (arg?: { name?: string }) => {
    if (!arg?.name) return;
    void vscode.env.openExternal(vscode.Uri.parse(`https://www.nuget.org/packages/${encodeURIComponent(arg.name)}`));
  });

  const openCsprojCmd = vscode.commands.registerCommand('opencsharp.openCsproj', async (arg?: { proj?: { uri?: string } }) => {
    if (!arg?.proj?.uri) return;
    const td = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.proj.uri));
    await vscode.window.showTextDocument(td);
  });

  return [
    view,
    view.onDidChangeVisibility((e) => {
      if (e.visible) ensureSdkProbed();
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!sdkProbed && !doc.isClosed && doc.languageId === 'csharp' && isRealDocumentUri(doc.uri)) {
        ensureSdkProbed();
      }
    }),
    emitter,
    globalJsonWatcher,
    globalJsonWatcher.onDidChange(scheduleRefreshSdk),
    globalJsonWatcher.onDidCreate(scheduleRefreshSdk),
    globalJsonWatcher.onDidDelete(scheduleRefreshSdk),
    newTypeCmd,
    newProjectCmd,
    addPackageCmd,
    removePackageCmd,
    selectDotnetSdkCmd,
    openNugetOrgCmd,
    openCsprojCmd,
    workspace.onDidChange(scheduleTreeRefresh),
    workspace.onDidChangeDeclarations(scheduleTreeRefresh),
    vscode.commands.registerCommand('opencsharp.runFile', async () => {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(vscode.l10n.t('OpenCSharp cannot run .NET commands in an untrusted workspace.'));
        return;
      }
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.document.languageId !== 'csharp' || !isRealDocumentUri(ed.document.uri)) {
        void vscode.window.showInformationMessage(vscode.l10n.t('Open a C# file to run it.'));
        return;
      }
      const sdk = await ensureDotnetSdk(activeFolder()?.uri);
      if (!sdk) return;
      await saveDirtyCSharpFiles();
      const headerText = ed.document.getText(new vscode.Range(0, 0, Math.min(ed.document.lineCount, 64), 0));
      const hasFileDirectives = /^#:/m.test(headerText);
      const nearest = ed.document.uri.scheme === 'file' ? workspace.projectFor(ed.document.uri) : undefined;
      if (nearest && !hasFileDirectives && isRunnableProject(nearest.proj)) {
        const csprojPath = vscode.Uri.parse(nearest.proj.uri).fsPath;
        await runDotnetTask(`Run ${nearest.proj.name}`, ['run', '--project', csprojPath], undefined, nearest.dir);
        return;
      }
      const prepared = await prepareLooseFileRun(ed.document, sdk.version);
      await runDotnetTask('Run C# File', prepared.args, undefined, prepared.cwd);
    }),
    vscode.commands.registerCommand('opencsharp.setStartupProject', async (arg?: { proj?: CsProjInfo }) => {
      if (arg?.proj?.uri) {
        workspace.setStartupProject(arg.proj.uri);
        void vscode.window.setStatusBarMessage(vscode.l10n.t('Startup project set to {0}', arg.proj.name), 2500);
        return;
      }
      const runnable = workspace.runnableProjects();
      const candidates = runnable.length > 0
        ? runnable
        : [...workspace.index.projects.values()].map((proj) => ({ proj, dir: dirname(vscode.Uri.parse(proj.uri).fsPath) }));
      if (candidates.length === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No .csproj projects found in this workspace.'));
        return;
      }
      const current = workspace.startupProject()?.proj.uri;
      const picked = await vscode.window.showQuickPick(
        candidates.map((c) => ({
          label: `${c.proj.uri === current ? '$(star-full) ' : ''}${c.proj.name}`,
          description: c.proj.targetFramework ?? '',
          detail: vscode.workspace.asRelativePath(vscode.Uri.parse(c.proj.uri)),
          proj: c.proj,
        })),
        { placeHolder: vscode.l10n.t('Select Startup Project') },
      );
      if (picked) {
        workspace.setStartupProject(picked.proj.uri);
        void vscode.window.setStatusBarMessage(vscode.l10n.t('Startup project set to {0}', picked.proj.name), 2500);
      }
    }),
    vscode.commands.registerCommand('opencsharp.selectTargetFramework', async () => {
      const tfms = workspace.availableTfms();
      if (tfms.length === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No TargetFramework found in workspace .csproj files.'));
        return;
      }
      const picked = await vscode.window.showQuickPick(tfms, {
        placeHolder: vscode.l10n.t('Select active TargetFramework (current: {0})', workspace.activeTfm ?? tfms[0]),
      });
      if (picked) {
        workspace.setActiveTfm(picked);
        void vscode.window.setStatusBarMessage(vscode.l10n.t('Switched TargetFramework to {0}', picked), 2500);
      }
    }),
    vscode.commands.registerCommand('opencsharp.runProject', async (arg?: unknown) => {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(vscode.l10n.t('OpenCSharp cannot run .NET commands in an untrusted workspace.'));
        return;
      }
      const sdk = await ensureDotnetSdk(activeFolder()?.uri);
      if (!sdk) return;
      await saveDirtyCSharpFiles();
      const target = await resolveRunnableProject(workspace, arg, true);
      if (target) {
        const csprojPath = vscode.Uri.parse(target.proj.uri).fsPath;
        await runDotnetTask(`Run ${target.proj.name}`, ['run', '--project', csprojPath], undefined, target.dir);
        return;
      }
      // No `.csproj` in workspace: seamlessly run the active C# file instead
      const ed = vscode.window.activeTextEditor;
      if (ed && ed.document.languageId === 'csharp' && isRealDocumentUri(ed.document.uri)) {
        const prepared = await prepareLooseFileRun(ed.document, sdk.version);
        await runDotnetTask('Run C# File', prepared.args, undefined, prepared.cwd);
        return;
      }
      await runDotnetTask('Run Project', ['run'], undefined, projectCwdFromArg(arg));
    }),
    vscode.commands.registerCommand('opencsharp.buildProject', async (arg?: unknown) => {
      await saveDirtyCSharpFiles();
      await runDotnetTask('Build Project', ['build'], undefined, defaultProjectDir(workspace, arg));
    }),
    vscode.commands.registerCommand('opencsharp.restorePackages', (arg?: unknown) => void runDotnetTask('Restore Packages', ['restore'], undefined, defaultProjectDir(workspace, arg))),
    vscode.commands.registerCommand('opencsharp.cleanProject', (arg?: unknown) => void runDotnetTask('Clean Project', ['clean'], undefined, defaultProjectDir(workspace, arg))),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!disposed && e.affectsConfiguration('opencsharp.dotnet.executable')) void refreshSdk();
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === 'file') return;
      const key = doc.uri.toString();
      const dir = looseRunDirs.get(key);
      if (dir) {
        looseRunDirs.delete(key);
        void rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }),
    new vscode.Disposable(() => {
      disposed = true;
      sdkRefreshSeq++;
      if (sdkDebounce) { clearTimeout(sdkDebounce); sdkDebounce = undefined; }
      if (treeDebounce) { clearTimeout(treeDebounce); treeDebounce = undefined; }
      for (const c of activeSdkProbes) killProcessTree(c);
      activeSdkProbes.clear();
      cleanupLooseRunDirs();
    }),
  ];
}

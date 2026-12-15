/**
 * Native Visual Studio 2026-style Solution Explorer view (`opencsharp.solution`).
 * Groups `.csproj` projects under `.slnx` / `.sln` solution root nodes when present,
 * displays Dependencies (NuGet Packages + Project References) and clean source trees
 * with `bin`/`obj` hidden, with all nodes collapsed by default.
 */
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { parseSolution, type CsProjInfo } from './core/csproj';
import { decodeSource, readFileBounded, type Workspace } from './workspace';

const MAX_SLN_BYTES = 2_000_000;
const MAX_DIR_ITEMS = 2000;

const HIDDEN_DIRS = new Set(['bin', 'obj', '.git', '.vs', 'node_modules', 'TestResults']);

type SolNode =
  | { kind: 'solution'; name: string; uri: vscode.Uri; projects: CsProjInfo[] }
  | { kind: 'project'; proj: CsProjInfo; dir: string }
  | { kind: 'deps'; proj: CsProjInfo; dir: string }
  | { kind: 'pkg'; name: string; version?: string; line: number; projUri: string; dir: string }
  | { kind: 'projRef'; include: string; dir: string }
  | { kind: 'folder'; path: string; name: string }
  | { kind: 'file'; path: string; name: string };

export function registerSolutionExplorer(workspace: Workspace): vscode.Disposable[] {
  const emitter = new vscode.EventEmitter<SolNode | undefined>();
  const normPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  let cachedSlns: { name: string; uri: vscode.Uri; refPaths: string[] }[] | undefined;
  let cachedExclude = '';

  const loadSolutions = async (): Promise<readonly { name: string; uri: vscode.Uri; refPaths: string[] }[]> => {
    const exclude = workspace.excludeGlob() || '{**/bin/**,**/obj/**,**/node_modules/**}';
    if (cachedSlns && cachedExclude === exclude) return cachedSlns;
    const slnUris = await vscode.workspace.findFiles('**/*.{slnx,sln}', exclude);
    const list: { name: string; uri: vscode.Uri; refPaths: string[] }[] = [];
    for (const slnUri of slnUris.sort((a, b) => a.fsPath.localeCompare(b.fsPath))) {
      try {
        const buf = await readFileBounded(slnUri.fsPath, MAX_SLN_BYTES);
        if (!buf) continue;
        const text = decodeSource(buf);
        const refs = parseSolution(text, slnUri.fsPath.toLowerCase().endsWith('.slnx'));
        if (refs.length === 0) continue;
        const slnDir = dirname(slnUri.fsPath);
        list.push({
          name: basename(slnUri.fsPath),
          uri: slnUri,
          refPaths: refs.map((r) => normPath(resolve(slnDir, r.path.replace(/\\/g, '/')))),
        });
      } catch {
        // Skip unreadable solution file
      }
    }
    cachedExclude = exclude;
    cachedSlns = list;
    return list;
  };

  const provider: vscode.TreeDataProvider<SolNode> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(node) {
      if (node.kind === 'solution') {
        const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.description = `${node.projects.length} ${node.projects.length === 1 ? 'project' : 'projects'}`;
        item.iconPath = new vscode.ThemeIcon('root-folder');
        item.resourceUri = node.uri;
        return item;
      }
      if (node.kind === 'project') {
        const isStartup = workspace.isStartupProject(node.proj.uri);
        const item = new vscode.TreeItem(node.proj.name, vscode.TreeItemCollapsibleState.Collapsed);
        const tfm = node.proj.targetFramework ?? '';
        item.description = isStartup ? (tfm ? `${tfm} · Startup` : 'Startup') : tfm;
        item.iconPath = new vscode.ThemeIcon(isStartup ? 'star-full' : 'project');
        item.contextValue = 'opencsharp.project';
        item.tooltip = `${node.proj.name} (${tfm || 'C#'})${isStartup ? ' - Startup Project' : ''}`;
        return item;
      }
      if (node.kind === 'deps') {
        const item = new vscode.TreeItem(vscode.l10n.t('Dependencies'), vscode.TreeItemCollapsibleState.Collapsed);
        item.iconPath = new vscode.ThemeIcon('library');
        const count = node.proj.packages.length + node.proj.projectRefs.length;
        item.description = `${count}`;
        return item;
      }
      if (node.kind === 'pkg') {
        const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
        item.description = node.version ?? '';
        item.iconPath = new vscode.ThemeIcon('package');
        item.contextValue = 'opencsharp.pkg';
        item.tooltip = node.version ? `${node.name} (${node.version})` : node.name;
        const pos = new vscode.Position(node.line, 0);
        item.command = {
          command: 'vscode.open',
          title: node.name,
          arguments: [vscode.Uri.parse(node.projUri), { selection: new vscode.Range(pos, pos) }],
        };
        return item;
      }
      if (node.kind === 'projRef') {
        const item = new vscode.TreeItem(basename(node.include.replace(/\\/g, '/'), '.csproj'), vscode.TreeItemCollapsibleState.None);
        item.description = node.include;
        item.iconPath = new vscode.ThemeIcon('references');
        const targetUri = vscode.Uri.file(resolve(node.dir, node.include.replace(/\\/g, '/')));
        item.command = { command: 'vscode.open', title: node.include, arguments: [targetUri] };
        return item;
      }
      if (node.kind === 'folder') {
        const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.iconPath = new vscode.ThemeIcon('folder');
        item.contextValue = 'opencsharp.folder';
        item.resourceUri = vscode.Uri.file(node.path);
        return item;
      }
      const uri = vscode.Uri.file(node.path);
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
      item.resourceUri = uri;
      item.iconPath = node.name.endsWith('.csproj') ? new vscode.ThemeIcon('file-code') : vscode.ThemeIcon.File;
      item.command = { command: 'vscode.open', title: node.name, arguments: [uri] };
      return item;
    },
    async getChildren(node) {
      if (!node) {
        const allProjects = [...workspace.index.projects.values()].sort((a, b) => a.name.localeCompare(b.name));
        const slns = await loadSolutions();
        if (slns.length > 0) {
          const out: SolNode[] = [];
          const claimed = new Set<string>();
          const projByPath = new Map<string, CsProjInfo>();
          for (const p of allProjects) {
            projByPath.set(normPath(vscode.Uri.parse(p.uri).fsPath), p);
          }
          for (const sln of slns) {
            const matched: CsProjInfo[] = [];
            for (const abs of sln.refPaths) {
              const found = projByPath.get(abs);
              if (found) {
                matched.push(found);
                claimed.add(found.uri);
              }
            }
            out.push({ kind: 'solution', name: sln.name, uri: sln.uri, projects: matched });
          }
          for (const proj of allProjects) {
            if (!claimed.has(proj.uri)) {
              out.push({ kind: 'project', proj, dir: dirname(vscode.Uri.parse(proj.uri).fsPath) });
            }
          }
          return out;
        }
        return allProjects.map((proj): SolNode => ({
          kind: 'project',
          proj,
          dir: dirname(vscode.Uri.parse(proj.uri).fsPath),
        }));
      }
      if (node.kind === 'solution') {
        return node.projects.map((proj): SolNode => ({
          kind: 'project',
          proj,
          dir: dirname(vscode.Uri.parse(proj.uri).fsPath),
        }));
      }
      if (node.kind === 'deps') {
        const out: SolNode[] = [];
        for (const p of node.proj.projectRefs) out.push({ kind: 'projRef', include: p.include, dir: node.dir });
        for (const pkg of node.proj.packages) {
          out.push({ kind: 'pkg', name: pkg.name, version: pkg.version, line: pkg.line, projUri: node.proj.uri, dir: node.dir });
        }
        return out;
      }
      const dirPath = node.kind === 'project' ? node.dir : node.kind === 'folder' ? node.path : undefined;
      if (!dirPath) return [];
      const out: SolNode[] = [];
      if (node.kind === 'project' && (node.proj.packages.length > 0 || node.proj.projectRefs.length > 0)) {
        out.push({ kind: 'deps', proj: node.proj, dir: node.dir });
      }
      try {
        const entries = await readdir(dirPath, { withFileTypes: true });
        const dirs = entries.filter((e) => e.isDirectory() && !HIDDEN_DIRS.has(e.name) && !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
        const files = entries.filter((e) => e.isFile() && /\.(?:cs|csproj|props|targets|json|razor|cshtml|xaml|resx|http|xml|config|md)$/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
        for (const d of dirs) {
          if (out.length >= MAX_DIR_ITEMS) break;
          out.push({ kind: 'folder', path: join(dirPath, d.name), name: d.name });
        }
        for (const f of files) {
          if (out.length >= MAX_DIR_ITEMS) break;
          out.push({ kind: 'file', path: join(dirPath, f.name), name: f.name });
        }
      } catch {
        // Ignore unreadable folder
      }
      return out;
    },
  };

  const view = vscode.window.createTreeView('opencsharp.solution', { treeDataProvider: provider, showCollapseAll: true });
  const slnWatcher = vscode.workspace.createFileSystemWatcher('**/*.{sln,slnx}');
  let disposed = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    if (disposed) return;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (!disposed) emitter.fire(undefined);
    }, 150);
  };

  const onSlnChanged = () => {
    cachedSlns = undefined;
    refresh();
  };

  return [
    new vscode.Disposable(() => {
      disposed = true;
      cachedSlns = undefined;
      if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = undefined; }
    }),
    view,
    emitter,
    slnWatcher,
    slnWatcher.onDidChange(onSlnChanged),
    slnWatcher.onDidCreate(onSlnChanged),
    slnWatcher.onDidDelete(onSlnChanged),
    workspace.onDidChange(refresh),
  ];
}

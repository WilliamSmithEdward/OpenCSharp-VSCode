import * as vscode from 'vscode';
import { registerCsProj } from './csproj';
import { registerDebugger } from './debugger';
import { cleanupLooseRunDirs, registerLaunchpad } from './launchpad';
import { registerMove } from './move';
import { registerPaste } from './paste';
import { registerProfiler } from './profiler';
import { registerProviders, registerTodos } from './providers';
import { registerRazor } from './razor';
import { registerSettingsPage } from './settings';
import { registerSolutionExplorer } from './solution';
import { registerTesting } from './testing';
import { registerTools } from './tools';
import { Workspace } from './workspace';

/** Typed API exposed for the VS Code host integration test suite. */
export interface OpenCSharpApi {
  ready(): Promise<void>;
  stats(): { files: number; symbols: number };
  todos(uri: vscode.Uri): vscode.Range[];
  profileCosts(uri: vscode.Uri): string[];
  testCount(): number;
  settingsOpen(): boolean;
}

export function activate(context: vscode.ExtensionContext): OpenCSharpApi {
  const log = vscode.window.createOutputChannel('OpenCSharp', { log: true });
  const workspace = new Workspace(vscode.Uri.joinPath(context.extensionUri, 'stubs'), log, context.workspaceState);
  const tools = registerTools(log, workspace);
  const todos = registerTodos(workspace);
  const profiler = registerProfiler();
  const testing = registerTesting(workspace);
  const paste = registerPaste(workspace);
  const settings = registerSettingsPage();

  context.subscriptions.push(
    log,
    workspace,
    ...registerProviders(workspace, tools),
    ...tools.disposables,
    ...todos.disposables,
    ...registerLaunchpad(workspace, log),
    ...registerSolutionExplorer(workspace),
    ...registerDebugger(workspace),
    ...profiler.disposables,
    ...testing.disposables,
    ...paste.disposables,
    ...settings.disposables,
    ...registerMove(workspace),
    ...registerCsProj(workspace),
    ...registerRazor(),
    vscode.commands.registerCommand('opencsharp.reindex', () => workspace.scan()),
    vscode.commands.registerCommand('opencsharp.showLog', () => log.show()),
  );

  void workspace.scan();

  return {
    ready: () => workspace.ready,
    stats: () => ({ files: workspace.index.files.size, symbols: workspace.index.symbolCount }),
    todos: (uri) => todos.shown.get(uri.toString()) ?? [],
    profileCosts: (uri) => profiler.shown.get(uri.toString()) ?? [],
    testCount: () => testing.testCount(),
    settingsOpen: () => settings.isOpen(),
  };
}

export function deactivate(): void {
  cleanupLooseRunDirs();
}

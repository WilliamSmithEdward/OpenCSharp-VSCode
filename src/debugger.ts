/**
 * Zero-dependency inline VS Code Debug Adapter for .NET / C# (`opencsharp`).
 *
 * If a DAP-compatible .NET debugger binary (`netcoredbg` or configured `opencsharp.debugger.executable`)
 * is available, bridges DAP stdio transparently; otherwise builds and runs the .NET project via
 * `dotnet run` with full Debug Console output and lifecycle events.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import { walk } from './core/ast';
import type { CsProjInfo } from './core/csproj';
import {
  activeFolder, dotnetEnvFor, dotnetExecutable, ensureDotnetSdk, killProcessTree, prepareLooseFileRun, resolveRunnableProject, saveDirtyCSharpFiles,
} from './launchpad';
import { SELECTOR } from './providers';
import { isRealDocumentUri, rangeOf, type Workspace } from './workspace';

interface LaunchConfig {
  request?: 'launch' | 'attach';
  program?: string;
  project?: string;
  file?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stopAtEntry?: boolean;
  justMyCode?: boolean;
  processId?: number;
}

interface DapRequest {
  seq: number;
  command: string;
  arguments?: Record<string, unknown>;
}

class DotnetDebugSession implements vscode.DebugAdapter {
  private readonly emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.emitter.event;
  private seq = 1;
  private child?: ChildProcess;
  private hasBreakpoints = false;
  private disposed = false;
  private readonly outBuf: { stdout: string; stderr: string } = { stdout: '', stderr: '' };
  private stdoutDec = new StringDecoder('utf8');
  private stderrDec = new StringDecoder('utf8');
  private flushTimer?: ReturnType<typeof setTimeout>;

  private sendEvent(event: string, body?: Record<string, unknown>): void {
    if (this.disposed) return;
    this.emitter.fire({ seq: this.seq++, type: 'event', event, body });
  }

  private sendResponse(req: DapRequest, body?: Record<string, unknown>, success = true, message?: string): void {
    if (this.disposed) return;
    this.emitter.fire({
      seq: this.seq++,
      type: 'response',
      request_seq: req.seq,
      command: req.command,
      success,
      message,
      body,
    });
  }

  private flushOutput(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.outBuf.stdout) {
      const text = this.outBuf.stdout;
      this.outBuf.stdout = '';
      this.sendEvent('output', { category: 'stdout', output: text });
    }
    if (this.outBuf.stderr) {
      const text = this.outBuf.stderr;
      this.outBuf.stderr = '';
      this.sendEvent('output', { category: 'stderr', output: text });
    }
  }

  private queueOutput(category: 'stdout' | 'stderr', text: string): void {
    if (this.disposed || !text) return;
    this.outBuf[category] += text;
    if (this.outBuf[category].length >= 32_768) {
      this.flushOutput();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushOutput(), 16);
    }
  }

  private cleanupChild(): void {
    const c = this.child;
    this.child = undefined;
    if (!c) return;
    c.stdout?.removeAllListeners();
    c.stderr?.removeAllListeners();
    c.removeAllListeners();
    // Keep a silent error listener so late async spawn/kill errors never crash the extension host
    c.on('error', () => { /* ignore post-teardown child error */ });
    killProcessTree(c);
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    const req = message as DapRequest;
    switch (req.command) {
      case 'initialize':
        this.sendResponse(req, {
          supportsConfigurationDoneRequest: true,
          supportsConditionalBreakpoints: true,
          supportsHitConditionalBreakpoints: true,
          supportsLogPoints: true,
          supportsTerminateRequest: true,
        });
        this.sendEvent('initialized');
        break;
      case 'setBreakpoints': {
        const rawBps = (req.arguments?.breakpoints as { line: number }[] | undefined) ?? [];
        if (rawBps.length > 0) this.hasBreakpoints = true;
        const bps = rawBps.map((bp) => ({
          verified: false,
          line: bp.line,
          message: 'Install netcoredbg (or set opencsharp.debugger.executable) to pause at breakpoints.',
        }));
        this.sendResponse(req, { breakpoints: bps });
        break;
      }
      case 'setExceptionBreakpoints':
      case 'configurationDone':
        this.sendResponse(req);
        break;
      case 'launch':
        this.startLaunch(req, (req.arguments ?? {}) as LaunchConfig);
        break;
      case 'attach':
        this.sendEvent('output', {
          category: 'stderr',
          output: 'Attach debugging requires netcoredbg (install netcoredbg on PATH or set opencsharp.debugger.executable).\n',
        });
        this.sendResponse(req, undefined, false, 'Attach debugging requires netcoredbg.');
        this.sendEvent('terminated');
        break;
      case 'threads':
        this.sendResponse(req, { threads: [{ id: 1, name: 'Main Thread' }] });
        break;
      case 'stackTrace':
        this.sendResponse(req, { stackFrames: [], totalFrames: 0 });
        break;
      case 'disconnect':
      case 'terminate':
        this.flushOutput();
        this.cleanupChild();
        this.sendResponse(req);
        break;
      default:
        this.sendResponse(req);
        break;
    }
  }

  private startLaunch(req: DapRequest, cfg: LaunchConfig): void {
    this.cleanupChild();
    const folder = activeFolder();
    const cwd = cfg.cwd || folder?.uri.fsPath || process.cwd();
    const dotnet = dotnetExecutable(folder?.uri);
    const args: string[] = cfg.program
      ? [cfg.program, ...(cfg.args ?? [])]
      : ['run', ...(cfg.project ? ['--project', cfg.project] : []), ...(cfg.args?.length ? ['--', ...cfg.args] : [])];

    this.sendEvent('output', { category: 'console', output: `Launching: ${dotnet} ${args.join(' ')}\n` });
    if (this.hasBreakpoints) {
      this.sendEvent('output', {
        category: 'console',
        output: 'Tip: Install netcoredbg on PATH (or set opencsharp.debugger.executable) to pause at breakpoints.\n',
      });
    }
    const extraEnv = dotnetEnvFor(dotnet);
    this.stdoutDec = new StringDecoder('utf8');
    this.stderrDec = new StringDecoder('utf8');
    const child = spawn(dotnet, args, {
      cwd,
      detached: process.platform !== 'win32',
      env: { ...process.env, ...(extraEnv ?? {}), ...(cfg.env ?? {}) },
    });
    this.child = child;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child === child) this.queueOutput('stdout', this.stdoutDec.write(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.child === child) this.queueOutput('stderr', this.stderrDec.write(chunk));
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      const tailOut = this.stdoutDec.end();
      const tailErr = this.stderrDec.end();
      if (tailOut) this.outBuf.stdout += tailOut;
      if (tailErr) this.outBuf.stderr += tailErr;
      this.flushOutput();
      this.child = undefined;
      this.sendEvent('exited', { exitCode: code ?? 0 });
      this.sendEvent('terminated');
    });
    child.on('error', (err) => {
      if (this.child !== child) return;
      this.flushOutput();
      this.child = undefined;
      this.sendEvent('output', { category: 'stderr', output: `Failed to launch: ${err.message}\n` });
      this.sendEvent('terminated');
    });
    this.sendResponse(req);
  }

  dispose(): void {
    this.disposed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.outBuf.stdout = '';
    this.outBuf.stderr = '';
    this.cleanupChild();
    this.emitter.dispose();
  }
}

function findNetCoreDbg(): string | undefined {
  const exe = process.platform === 'win32' ? 'netcoredbg.exe' : 'netcoredbg';
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const candidates = [
    ...pathDirs.map((d) => join(d, exe)),
    join(homedir(), '.netcoredbg', exe),
    join(homedir(), 'netcoredbg', exe),
    ...(process.platform === 'win32' ? [join('C:\\netcoredbg', exe)] : ['/usr/local/bin/netcoredbg', '/usr/bin/netcoredbg']),
  ];
  return candidates.find((p) => existsSync(p));
}

function findExternalDebugger(uri?: vscode.Uri): string | undefined {
  if (!vscode.workspace.isTrusted) return undefined;
  const configured = vscode.workspace.getConfiguration('opencsharp', uri).get<string>('debugger.executable', '').trim();
  return (configured && existsSync(configured)) ? configured : findNetCoreDbg();
}

function buildProjectForDebug(
  dotnet: string,
  projectPath: string,
  cwd: string,
  label: string,
  activeBuilds: Set<ChildProcess>,
): Promise<{ ok: boolean; output: string }> {
  const extraEnv = dotnetEnvFor(dotnet);
  return Promise.resolve(vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Building {0} for debugging...', label), cancellable: true },
    (_progress, token) => new Promise<{ ok: boolean; output: string }>((resolve) => {
      if (token.isCancellationRequested) {
        resolve({ ok: false, output: '' });
        return;
      }
      let cancelSub: vscode.Disposable | undefined;
      const child = execFile(
        dotnet,
        ['build', projectPath, '-c', 'Debug', '--nologo'],
        { cwd, timeout: 120000, maxBuffer: 8 * 1024 * 1024, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
        (err, stdout, stderr) => {
          activeBuilds.delete(child);
          cancelSub?.dispose();
          resolve({ ok: !err && !token.isCancellationRequested, output: `${stdout ?? ''}\n${stderr ?? ''}`.trim() });
        },
      );
      activeBuilds.add(child);
      cancelSub = token.onCancellationRequested(() => killProcessTree(child));
    }),
  ));
}

function locateBuiltDll(projDir: string, asmName: string, tfms: readonly string[] = []): string | undefined {
  const dllName = `${asmName}.dll`;
  for (const tfm of tfms) {
    const direct = join(projDir, 'bin', 'Debug', tfm, dllName);
    if (existsSync(direct)) return direct;
  }
  const debugDir = join(projDir, 'bin', 'Debug');
  if (!existsSync(debugDir)) return undefined;
  try {
    for (const entry of readdirSync(debugDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const lvl1 = join(debugDir, entry.name, dllName);
      if (existsSync(lvl1)) return lvl1;
      for (const sub of readdirSync(join(debugDir, entry.name), { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const lvl2 = join(debugDir, entry.name, sub.name, dllName);
        if (existsSync(lvl2)) return lvl2;
      }
    }
  } catch {
    // Ignore unreadable bin directory
  }
  return undefined;
}

export function registerDebugger(workspace?: Workspace): vscode.Disposable[] {
  const activeBuilds = new Set<ChildProcess>();
  const factory = vscode.debug.registerDebugAdapterDescriptorFactory('opencsharp', {
    createDebugAdapterDescriptor(session) {
      const cfg = session.configuration as LaunchConfig;
      // Built-in `dotnet test` and project-level `dotnet run` (no compiled DLL `program`) use the inline adapter;
      // external DAP binaries (`netcoredbg`) require an explicit compiled `program` path or `attach` request.
      const canUseExternalDap = vscode.workspace.isTrusted
        && cfg.program !== 'test'
        && cfg.program !== 'run'
        && (cfg.request === 'attach' || Boolean(cfg.program));
      if (!canUseExternalDap) {
        return new vscode.DebugAdapterInlineImplementation(new DotnetDebugSession());
      }
      const dbgBin = findExternalDebugger(session.workspaceFolder?.uri);
      if (dbgBin) {
        return new vscode.DebugAdapterExecutable(dbgBin, ['--interpreter=vscode']);
      }
      return new vscode.DebugAdapterInlineImplementation(new DotnetDebugSession());
    },
  });

  const provider = vscode.debug.registerDebugConfigurationProvider('opencsharp', {
    async resolveDebugConfiguration(folder, config) {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Debugging is disabled in untrusted workspaces.'));
        return undefined;
      }
      await saveDirtyCSharpFiles();
      const cfg: vscode.DebugConfiguration & Omit<LaunchConfig, 'request'> = (!config.type && !config.request)
        ? {
          type: 'opencsharp',
          request: 'launch',
          name: 'Debug .NET Project',
          cwd: folder?.uri.fsPath,
        }
        : config;

      if (cfg.request === 'attach' || cfg.program) {
        return cfg;
      }

      const sdk = await ensureDotnetSdk(folder?.uri);
      if (!sdk) return undefined;
      const dbgBin = findExternalDebugger(folder?.uri);
      const dotnet = sdk.executable;

      // Loose C# file launch (from Entry-Point Debug CodeLens or folder with no `.csproj`)
      const targetDoc = cfg.file
        ? vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === cfg.file)
        : (workspace && workspace.index.projects.size === 0
            && vscode.window.activeTextEditor?.document.languageId === 'csharp'
            && isRealDocumentUri(vscode.window.activeTextEditor.document.uri)
          ? vscode.window.activeTextEditor.document
          : undefined);
      if (targetDoc) {
        const prepared = await prepareLooseFileRun(targetDoc, sdk.version, Boolean(dbgBin));
        cfg.cwd = prepared.cwd;
        if (prepared.projectPath) {
          cfg.project = prepared.projectPath;
          if (dbgBin) {
            const built = await buildProjectForDebug(dotnet, prepared.projectPath, prepared.cwd, basename(targetDoc.uri.fsPath || 'Script.cs'), activeBuilds);
            if (!built.ok) {
              void vscode.window.showErrorMessage(vscode.l10n.t('Build failed before debugging. Check the Problems view or terminal output.'));
              return undefined;
            }
            const dll = locateBuiltDll(dirname(prepared.projectPath), 'Run');
            if (dll) cfg.program = dll;
          }
        } else if (prepared.args[0] === 'run' && prepared.args[1]) {
          cfg.program = 'run';
          cfg.args = [prepared.args[1], ...(cfg.args ?? [])];
        }
        return cfg;
      }

      // Resolve runnable project (explicit project/cwd -> active runnable project -> Startup Project -> QuickPick)
      let targetProj: { proj: CsProjInfo; dir: string } | undefined;
      if (workspace) {
        if (cfg.project) {
          const uriStr = vscode.Uri.file(cfg.project).toString();
          const matched = workspace.index.projects.get(uriStr);
          if (matched) targetProj = { proj: matched, dir: dirname(cfg.project) };
        }
        if (!targetProj) {
          const argHint = cfg.cwd && cfg.cwd !== '${workspaceFolder}' ? { dir: cfg.cwd } : undefined;
          targetProj = await resolveRunnableProject(workspace, argHint, true);
        }
      }

      if (targetProj) {
        const csprojPath = vscode.Uri.parse(targetProj.proj.uri).fsPath;
        cfg.cwd = targetProj.dir;
        cfg.project = csprojPath;
        // Zero-config breakpoint debugging: if netcoredbg is installed, build Debug and pass the compiled DLL automatically
        if (dbgBin) {
          const built = await buildProjectForDebug(dotnet, csprojPath, targetProj.dir, targetProj.proj.name, activeBuilds);
          if (!built.ok) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Build failed for {0}. Fix compiler errors and try again.', targetProj.proj.name));
            return undefined;
          }
          const tfms = [
            ...(workspace?.activeTfm && targetProj.proj.targetFrameworks.includes(workspace.activeTfm) ? [workspace.activeTfm] : []),
            ...targetProj.proj.targetFrameworks,
          ];
          const dll = locateBuiltDll(targetProj.dir, targetProj.proj.assemblyName ?? targetProj.proj.name, tfms);
          if (dll) cfg.program = dll;
        }
      } else if (!cfg.cwd) {
        cfg.cwd = folder?.uri.fsPath ?? '${workspaceFolder}';
      }
      return cfg;
    },
  });

  const inlineValues = vscode.languages.registerInlineValuesProvider(SELECTOR, {
    provideInlineValues(document, viewPort) {
      const out: vscode.InlineValue[] = [];
      if (workspace) {
        const doc = workspace.doc(document);
        if (!doc.src) return out;
        const minOff = document.offsetAt(viewPort.start);
        const maxOff = document.offsetAt(viewPort.end);
        const seen = new Set<number>();
        const pushVar = (name: string, span: { start: number; end: number }) => {
          if (out.length >= 200 || !name || name === '_' || span.end < minOff || span.start > maxOff || seen.has(span.start)) return;
          seen.add(span.start);
          out.push(new vscode.InlineValueVariableLookup(rangeOf(doc, span), name, false));
        };
        walk(doc.ast, (node) => {
          if (out.length >= 200 || node.end < minOff || node.start > maxOff) return false;
          if (node.kind === 'LocalVarDecl') pushVar(node.name, node.nameSpan);
          else if (node.kind === 'Param') pushVar(node.name, node.nameSpan);
          else if (node.kind === 'ForEach') pushVar(node.varName, node.varSpan);
          else if ((node.kind === 'Is' || node.kind === 'SwitchArm') && node.varName && node.varSpan) pushVar(node.varName, node.varSpan);
          else if (node.kind === 'Catch' && node.name && node.nameSpan) pushVar(node.name, node.nameSpan);
        });
        return out;
      }
      return out;
    },
  });

  const cmd = vscode.commands.registerCommand('opencsharp.debugProject', async (arg?: unknown) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Debugging is disabled in untrusted workspaces.'));
      return;
    }
    const folder = activeFolder();
    if (arg && typeof arg === 'object' && 'file' in arg && typeof (arg as { file: unknown }).file === 'string') {
      void vscode.debug.startDebugging(folder, {
        type: 'opencsharp',
        request: 'launch',
        name: 'Debug C# File',
        file: (arg as { file: string }).file,
      });
      return;
    }
    const target = workspace ? await resolveRunnableProject(workspace, arg, true) : undefined;
    const csprojPath = target ? vscode.Uri.parse(target.proj.uri).fsPath : undefined;
    void vscode.debug.startDebugging(folder, {
      type: 'opencsharp',
      request: 'launch',
      name: target ? `Debug ${target.proj.name}` : 'Debug .NET Project',
      cwd: target?.dir ?? folder?.uri.fsPath,
      ...(csprojPath ? { project: csprojPath } : {}),
    });
  });

  return [
    factory,
    provider,
    inlineValues,
    cmd,
    new vscode.Disposable(() => {
      for (const c of activeBuilds) killProcessTree(c);
      activeBuilds.clear();
    }),
  ];
}

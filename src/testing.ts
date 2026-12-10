/**
 * VS Code Testing view controller for xUnit, NUnit, and MSTest via `dotnet test`.
 */
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { buildDotnetTestFilter, discoverTests, parseTrx } from './core/testrunner';
import { splitCommandArgs } from './core/tools';
import { activeFolder, dotnetEnvFor, ensureDotnetSdk } from './launchpad';
import { rangeOf, type Workspace } from './workspace';

export interface TestingController {
  disposables: vscode.Disposable[];
  testCount(): number;
}

export function registerTesting(workspace: Workspace): TestingController {
  const ctrl = vscode.tests.createTestController('opencsharp.tests', 'OpenCSharp Tests');
  let count = 0;
  let trxSeq = 0;

  const collectTargets = (request: vscode.TestRunRequest): vscode.TestItem[] => {
    const excluded = new Set(request.exclude ?? []);
    const targets: vscode.TestItem[] = [];
    const visit = (item: vscode.TestItem) => {
      if (excluded.has(item)) return;
      if (item.children.size > 0) item.children.forEach(visit);
      else targets.push(item);
    };
    if (request.include) request.include.forEach(visit);
    else ctrl.items.forEach(visit);
    return targets;
  };

  const refresh = (): void => {
    ctrl.items.replace([]);
    count = 0;
    const byClass = new Map<string, vscode.TestItem>();

    for (const info of workspace.index.files.values()) {
      const tests = discoverTests(info);
      if (tests.length === 0) continue;
      const uri = vscode.Uri.parse(info.uri);
      const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === info.uri);
      const docRef = openDoc ? workspace.doc(openDoc) : undefined;

      for (const t of tests) {
        let clsItem = byClass.get(t.className);
        if (!clsItem) {
          clsItem = ctrl.createTestItem(t.className, t.className.split('.').pop() ?? t.className, uri);
          const classSym = workspace.index.byFqnAll(t.className).find((s) => s.uri === info.uri);
          if (docRef && classSym) clsItem.range = rangeOf(docRef, classSym.nameSpan);
          byClass.set(t.className, clsItem);
          ctrl.items.add(clsItem);
        }
        const item = ctrl.createTestItem(t.id, t.methodName, uri);
        if (docRef) item.range = rangeOf(docRef, t.span);
        clsItem.children.add(item);
        count++;
      }
    }
  };

  const resolveTestCwd = (targets: readonly vscode.TestItem[], folder: vscode.WorkspaceFolder): string => {
    const dirs = new Set<string>();
    for (const t of targets) {
      if (t.uri) {
        const p = workspace.projectFor(t.uri);
        if (p) dirs.add(p.dir);
      }
    }
    return dirs.size === 1 ? [...dirs][0] : folder.uri.fsPath;
  };

  const runHandler = async (request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> => {
    const run = ctrl.createTestRun(request);
    if (!vscode.workspace.isTrusted) {
      run.appendOutput('Running .NET tests is disabled in untrusted workspaces.\r\n');
      run.end();
      return;
    }

    const targets = collectTargets(request);

    for (const t of targets) run.started(t);

    const folder = activeFolder();
    if (!folder) {
      run.end();
      return;
    }

    const trxDir = tmpdir();
    const trxName = `opencsharp-test-${Date.now()}-${++trxSeq}.trx`;
    const trxPath = join(trxDir, trxName);
    const cwd = resolveTestCwd(targets, folder);
    const custom = vscode.workspace.getConfiguration('opencsharp', folder.uri).get<string>('test.command', '').trim();
    let baseArgs: string[];
    if (custom) {
      baseArgs = splitCommandArgs(custom);
    } else {
      const sdk = await ensureDotnetSdk(folder.uri);
      if (!sdk) {
        run.appendOutput('.NET SDK was not found. Install the .NET SDK or configure opencsharp.dotnet.executable.\r\n');
        run.end();
        return;
      }
      baseArgs = [sdk.executable, 'test'];
    }
    if (baseArgs.length === 0) {
      run.end();
      return;
    }
    const args = [...baseArgs.slice(1), '--results-directory', trxDir, '--logger', `trx;LogFileName=${trxName}`];
    if ((request.include || request.exclude?.length) && targets.length > 0) {
      args.push('--filter', buildDotnetTestFilter(targets.map((t) => t.id)));
    }

    const extraEnv = dotnetEnvFor(baseArgs[0]);
    await new Promise<void>((resolve) => {
      let cancelSub: vscode.Disposable | undefined;
      const child = execFile(
        baseArgs[0],
        args,
        { cwd, maxBuffer: 8 * 1024 * 1024, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
        (err, stdout, stderr) => {
          cancelSub?.dispose();
          if (stdout) run.appendOutput(stdout.replace(/\r?\n/g, '\r\n'));
          if (stderr) run.appendOutput(stderr.replace(/\r?\n/g, '\r\n'));
          if (err && !stdout && !stderr) run.appendOutput(`${err.message}\r\n`);
          resolve();
        },
      );
      cancelSub = token.onCancellationRequested(() => child.kill());
    });

    if (token.isCancellationRequested) {
      await rm(trxPath, { force: true }).catch(() => undefined);
      run.end();
      return;
    }

    try {
      const xml = await readFile(trxPath, 'utf8');
      const results = parseTrx(xml);
      for (const t of targets) {
        let matches = results.filter((r) => {
          const norm = r.testName.replace(/\+/g, '.');
          return norm === t.id || norm.startsWith(`${t.id}(`);
        });
        if (matches.length === 0) {
          const tail = t.id.split('.').slice(-2).join('.');
          matches = results.filter((r) => {
            const norm = r.testName.replace(/\+/g, '.');
            return norm.endsWith(`.${tail}`) || norm.includes(`.${tail}(`);
          });
        }
        if (matches.length === 0) {
          run.skipped(t);
        } else {
          const totalMs = matches.reduce((sum, r) => sum + r.durationMs, 0);
          const failed = matches.find((r) => r.outcome === 'Failed');
          if (failed) {
            run.failed(t, new vscode.TestMessage(failed.message ?? 'Test failed'), totalMs);
          } else if (matches.some((r) => r.outcome === 'Passed')) {
            run.passed(t, totalMs);
          } else {
            run.skipped(t);
          }
        }
      }
    } catch {
      for (const t of targets) run.errored(t, new vscode.TestMessage('No TRX test report was produced.'));
    } finally {
      await rm(trxPath, { force: true }).catch(() => undefined);
    }

    run.end();
  };

  const debugHandler = async (request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Debugging is disabled in untrusted workspaces.'));
      return;
    }
    const folder = activeFolder();
    if (!folder) return;
    const targets = collectTargets(request);

    const filterArgs = (request.include || request.exclude?.length) && targets.length > 0
      ? ['--filter', buildDotnetTestFilter(targets.map((t) => t.id))]
      : [];
    const started = await vscode.debug.startDebugging(folder, {
      type: 'opencsharp',
      request: 'launch',
      name: 'Debug .NET Tests',
      program: 'test',
      args: filterArgs,
      cwd: resolveTestCwd(targets, folder),
    });
    if (!started) {
      await runHandler(request, token);
    }
  };

  ctrl.createRunProfile('Run', vscode.TestRunProfileKind.Run, runHandler, true);
  ctrl.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, debugHandler, false);
  refresh();

  return {
    disposables: [
      ctrl,
      workspace.onDidChange(refresh),
      workspace.onDidChangeDeclarations(refresh),
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (doc.languageId === 'csharp') {
          const info = workspace.index.files.get(doc.uri.toString());
          if (info && discoverTests(info).length > 0) refresh();
        }
      }),
    ],
    testCount: () => count,
  };
}

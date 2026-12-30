/**
 * VS Code Testing view controller for xUnit, NUnit, and MSTest via `dotnet test`.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { buildDotnetTestFilter, discoverTests, parseTrx } from './core/testrunner';
import { splitCommandArgs } from './core/tools';
import { activeFolder, dotnetEnvFor, ensureDotnetSdk, killProcessTree } from './launchpad';
import { isRealDocumentUri, rangeOf, readFileBounded, type Workspace } from './workspace';

const MAX_TRX_BYTES = 32 * 1024 * 1024;

export interface TestingController {
  disposables: vscode.Disposable[];
  testCount(): number;
}

export function registerTesting(workspace: Workspace): TestingController {
  const ctrl = vscode.tests.createTestController('opencsharp.tests', 'OpenCSharp Tests');
  const activeChildren = new Set<ChildProcess>();
  let disposed = false;
  let count = 0;
  let trxSeq = 0;
  let lastSnapshot = '';
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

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

  const refresh = (force = false): void => {
    if (disposed) return;
    const discovered: { uriStr: string; tests: ReturnType<typeof discoverTests> }[] = [];
    const fpParts: string[] = [];
    for (const info of workspace.index.files.values()) {
      const tests = discoverTests(info);
      if (tests.length === 0) continue;
      discovered.push({ uriStr: info.uri, tests });
      for (const t of tests) fpParts.push(`${info.uri}|${t.id}|${t.span.start}`);
    }
    const snapshot = fpParts.join('\n');
    if (!force && snapshot === lastSnapshot) return;
    lastSnapshot = snapshot;

    ctrl.items.replace([]);
    count = 0;
    const byClass = new Map<string, vscode.TestItem>();

    const openByUri = new Map<string, vscode.TextDocument>();
    for (const d of vscode.workspace.textDocuments) {
      if (!d.isClosed && isRealDocumentUri(d.uri)) openByUri.set(d.uri.toString(), d);
    }

    for (const { uriStr, tests } of discovered) {
      const uri = vscode.Uri.parse(uriStr);
      const openDoc = openByUri.get(uriStr);
      const docRef = openDoc ? workspace.doc(openDoc) : undefined;
      const hasSrc = Boolean(docRef && docRef.src);

      for (const t of tests) {
        let clsItem = byClass.get(t.className);
        if (!clsItem) {
          clsItem = ctrl.createTestItem(t.className, t.className.split('.').pop() ?? t.className, uri);
          const classSym = workspace.index.byFqnAll(t.className).find((s) => s.uri === uriStr);
          if (hasSrc && classSym) clsItem.range = rangeOf(docRef!, classSym.nameSpan);
          byClass.set(t.className, clsItem);
          ctrl.items.add(clsItem);
        }
        const item = ctrl.createTestItem(t.id, t.methodName, uri);
        if (hasSrc) item.range = rangeOf(docRef!, t.span);
        clsItem.children.add(item);
        count++;
      }
    }
  };

  const scheduleRefresh = (): void => {
    if (disposed) return;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      refresh();
    }, 200);
  };

  const filterArgFor = (request: vscode.TestRunRequest, targets: readonly vscode.TestItem[]): string => {
    if ((!request.include && !request.exclude?.length) || targets.length === 0 || (count > 0 && targets.length === count)) {
      return '';
    }
    const targetIds = new Set(targets.map((t) => t.id));
    const filterIds: string[] = [];
    ctrl.items.forEach((clsItem) => {
      if (clsItem.children.size === 0) {
        if (targetIds.has(clsItem.id)) filterIds.push(clsItem.id);
        return;
      }
      const selected: string[] = [];
      clsItem.children.forEach((child) => {
        if (targetIds.has(child.id)) selected.push(child.id);
      });
      if (selected.length === clsItem.children.size) filterIds.push(clsItem.id);
      else filterIds.push(...selected);
    });
    return buildDotnetTestFilter(filterIds.length > 0 ? filterIds : targets.map((t) => t.id));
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
    let trxDir: string | undefined;
    try {
      if (disposed || !vscode.workspace.isTrusted) {
        run.appendOutput('Running .NET tests is disabled in untrusted workspaces.\r\n');
        return;
      }

      const targets = collectTargets(request);
      for (const t of targets) run.started(t);

      const folder = activeFolder();
      if (!folder || token.isCancellationRequested) return;

      const cwd = resolveTestCwd(targets, folder);
      const custom = vscode.workspace.getConfiguration('opencsharp', folder.uri).get<string>('test.command', '').trim();
      let baseArgs: string[];
      if (custom) {
        baseArgs = splitCommandArgs(custom);
      } else {
        const sdk = await ensureDotnetSdk(folder.uri);
        if (!sdk) {
          run.appendOutput('.NET SDK was not found. Install the .NET SDK or configure opencsharp.dotnet.executable.\r\n');
          return;
        }
        baseArgs = [sdk.executable, 'test'];
      }
      if (baseArgs.length === 0 || disposed || token.isCancellationRequested) return;

      // Dedicated per-run temp directory ensures both the `.trx` file and any companion VSTest attachment folders are cleaned up
      trxDir = await mkdtemp(join(tmpdir(), 'opencsharp-test-'));
      const trxName = `run-${++trxSeq}.trx`;
      const trxPath = join(trxDir, trxName);
      const args = [...baseArgs.slice(1), '--results-directory', trxDir, '--logger', `trx;LogFileName=${trxName}`];
      const filter = filterArgFor(request, targets);
      if (filter) args.push('--filter', filter);

      const extraEnv = dotnetEnvFor(baseArgs[0]);
      await new Promise<void>((resolve) => {
        if (disposed || token.isCancellationRequested) {
          resolve();
          return;
        }
        let cancelSub: vscode.Disposable | undefined;
        const child = execFile(
          baseArgs[0],
          args,
          { cwd, maxBuffer: 8 * 1024 * 1024, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
          (err, stdout, stderr) => {
            activeChildren.delete(child);
            cancelSub?.dispose();
            if (stdout) run.appendOutput(stdout.replace(/\r?\n/g, '\r\n'));
            if (stderr) run.appendOutput(stderr.replace(/\r?\n/g, '\r\n'));
            if (err && !stdout && !stderr) run.appendOutput(`${err.message}\r\n`);
            resolve();
          },
        );
        activeChildren.add(child);
        cancelSub = token.onCancellationRequested(() => killProcessTree(child));
      });

      if (disposed || token.isCancellationRequested) return;

      try {
        const buf = await readFileBounded(trxPath, MAX_TRX_BYTES);
        if (!buf) {
          for (const t of targets) run.errored(t, new vscode.TestMessage('TRX test report exceeded the 32 MB size limit.'));
          return;
        }
        const results = parseTrx(buf.toString('utf8'));
        const byBase = new Map<string, typeof results>();
        const byTail = new Map<string, typeof results>();
        for (const r of results) {
          const norm = r.testName.replace(/\+/g, '.');
          const paren = norm.indexOf('(');
          const base = paren >= 0 ? norm.slice(0, paren) : norm;
          const bList = byBase.get(base);
          if (bList) bList.push(r);
          else byBase.set(base, [r]);
          const dot2 = base.lastIndexOf('.');
          const dot1 = dot2 > 0 ? base.lastIndexOf('.', dot2 - 1) : -1;
          if (dot1 >= 0) {
            const tail = base.slice(dot1 + 1);
            const tList = byTail.get(tail);
            if (tList) tList.push(r);
            else byTail.set(tail, [r]);
          }
        }
        for (const t of targets) {
          let matches = byBase.get(t.id) ?? [];
          if (matches.length === 0) {
            const tail = t.id.split('.').slice(-2).join('.');
            matches = byTail.get(tail) ?? [];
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
      }
    } finally {
      if (trxDir) await rm(trxDir, { recursive: true, force: true }).catch(() => undefined);
      run.end();
    }
  };

  const debugHandler = async (request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Debugging is disabled in untrusted workspaces.'));
      return;
    }
    const folder = activeFolder();
    if (!folder) return;
    const targets = collectTargets(request);

    const filter = filterArgFor(request, targets);
    const filterArgs = filter ? ['--filter', filter] : [];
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

  const runProfile = ctrl.createRunProfile('Run', vscode.TestRunProfileKind.Run, runHandler, true);
  const debugProfile = ctrl.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, debugHandler, false);
  refresh(true);

  return {
    disposables: [
      ctrl,
      runProfile,
      debugProfile,
      new vscode.Disposable(() => {
        disposed = true;
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = undefined;
        }
        for (const c of activeChildren) killProcessTree(c);
        activeChildren.clear();
      }),
      workspace.onDidChange(() => refresh()),
      workspace.onDidChangeDeclarations(scheduleRefresh),
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (!doc.isClosed && doc.languageId === 'csharp' && isRealDocumentUri(doc.uri) && !workspace.isStubUri(doc.uri)) {
          const info = workspace.index.files.get(doc.uri.toString());
          if (info && discoverTests(info).length > 0) refresh(true);
        }
      }),
    ],
    testCount: () => count,
  };
}

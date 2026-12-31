import * as assert from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { OpenCSharpApi } from '../extension';

suite('OpenCSharp VS Code integration', () => {
  let api: OpenCSharpApi;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<OpenCSharpApi>('WilliamSmithE.opencsharp');
    assert.ok(ext, 'OpenCSharp extension should be loaded');
    api = await ext.activate();
    await api.ready();
  });

  test('indexes workspace files, BCL stubs, and discovers tests', () => {
    const stats = api.stats();
    assert.ok(stats.files >= 8, `Expected at least 8 indexed files (stubs + workspace), got ${stats.files}`);
    assert.ok(stats.symbols >= 20, `Expected at least 20 indexed symbols, got ${stats.symbols}`);
    assert.ok(api.testCount() >= 2, `Expected at least 2 discovered xUnit tests, got ${api.testCount()}`);
  });

  test('provides hover, completion, signature help, definition, and inlay hints on GreeterService.cs', async () => {
    const files = await vscode.workspace.findFiles('**/GreeterService.cs');
    assert.strictEqual(files.length, 1);
    const doc = await vscode.workspace.openTextDocument(files[0]);
    await vscode.window.showTextDocument(doc);

    const text = doc.getText();
    const greetIdx = text.indexOf('Greet("Welcome")');
    assert.ok(greetIdx > 0);
    const greetPos = doc.positionAt(greetIdx + 1);

    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, greetPos);
    assert.ok(hovers && hovers.length > 0, 'Hover should return Quick Info for Greet');
    const md = hovers[0].contents.map((c) => (typeof c === 'string' ? c : c.value)).join('\n');
    assert.ok(md.includes('User.Greet'), `Expected User.Greet in hover, got: ${md}`);

    const defs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeDefinitionProvider', doc.uri, greetPos);
    assert.ok(defs && defs.length > 0, 'Definition should navigate to User.cs');
    assert.ok(defs[0].uri.fsPath.endsWith('User.cs'));

    const dotPos = doc.positionAt(text.indexOf('user.Greet') + 'user.'.length);
    const comp = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc.uri, dotPos);
    assert.ok(comp.items.some((i) => i.label === 'Name'), 'Completion should include User.Name');
    assert.ok(comp.items.some((i) => i.label === 'Greet'), 'Completion should include User.Greet');

    const argPos = doc.positionAt(text.indexOf('"Welcome"') + 1);
    const sig = await vscode.commands.executeCommand<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', doc.uri, argPos);
    assert.ok(sig && sig.signatures.length > 0, 'Signature help should resolve Greet parameter');

    const todos = api.todos(doc.uri);
    assert.ok(todos.length >= 1, 'TODO comment should be highlighted');

    const outline = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', doc.uri);
    assert.ok(outline && outline.some((s) => s.name === 'GreeterService'), 'Outline should contain GreeterService');

    const wsSyms = await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', 'GrSe');
    assert.ok(wsSyms && wsSyms.some((s) => s.name === 'GreeterService'), 'Fuzzy workspace symbol search should find GreeterService');

    const folds = await vscode.commands.executeCommand<vscode.FoldingRange[]>('vscode.executeFoldingRangeProvider', doc.uri);
    assert.ok(folds && folds.length > 0, 'Folding ranges should be provided');

    const tokens = await vscode.commands.executeCommand<vscode.SemanticTokens>('vscode.provideDocumentSemanticTokens', doc.uri);
    assert.ok(tokens && tokens.data.length > 0, 'Semantic tokens should be provided');

    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', doc.uri, new vscode.Range(greetPos, greetPos));
    assert.ok(Array.isArray(actions), 'Code action provider should respond');

    const edits = await vscode.commands.executeCommand<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', doc.uri, greetPos, 'SayHello');
    assert.ok(edits && edits.size > 0, 'Rename provider should return workspace edits');

    const refs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', doc.uri, greetPos);
    assert.ok(refs && refs.length >= 2, 'Streamed references should find declaration and call site');

    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', doc.uri, 100);
    assert.ok(Array.isArray(lenses) && lenses.length > 0, 'CodeLens provider should resolve lenses');
  });

  test('opens native-themed OpenCSharp Settings webview', async () => {
    await vscode.commands.executeCommand('opencsharp.openSettings');
    assert.strictEqual(api.settingsOpen(), true);
  });

  test('ignores virtual snapshot schemes and evaluates live edits and rollbacks cleanly', async () => {
    const waitFor = async (check: () => boolean, timeoutMs = 2000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (check()) return true;
        await new Promise((r) => setTimeout(r, 30));
      }
      return check();
    };

    const statsBefore = api.stats();
    const testsBefore = api.testCount();
    const snapshotScheme = 'chat-editing-snapshot-text-model';
    let reg: vscode.Disposable | undefined;
    let activeScheme = snapshotScheme;
    const snapshotSrc = [
      'using Xunit;',
      'namespace Sample;',
      'public class User { public static void Main() { int staleUnused = 1; } }',
      'public class GhostTests { [Fact] public void ShouldNotBeIndexed() { int x = 1; } }',
    ].join('\n');
    const provider: vscode.TextDocumentContentProvider = { provideTextDocumentContent: () => snapshotSrc };
    try {
      reg = vscode.workspace.registerTextDocumentContentProvider(snapshotScheme, provider);
    } catch {
      activeScheme = 'opencsharp-test-snapshot';
      reg = vscode.workspace.registerTextDocumentContentProvider(activeScheme, provider);
    }

    try {
      const snapUri = vscode.Uri.parse(`${activeScheme}:/GhostSnapshot.cs`);
      const snapDoc = await vscode.workspace.openTextDocument(snapUri);
      assert.strictEqual(snapDoc.languageId, 'csharp');
      await new Promise((r) => setTimeout(r, 250));
      assert.deepStrictEqual(
        vscode.languages.getDiagnostics(snapUri),
        [],
        'Virtual pre-edit snapshot documents must not emit duplicate or stale diagnostics',
      );
      const snapLenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', snapUri, 100);
      assert.deepStrictEqual(snapLenses, [], 'Virtual snapshot must not emit Run/Debug or reference CodeLenses');
      const snapActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
        'vscode.executeCodeActionProvider',
        snapUri,
        new vscode.Range(2, 0, 2, 10),
      );
      assert.deepStrictEqual(
        (snapActions ?? []).filter((a) => a.edit !== undefined),
        [],
        'Virtual snapshot must not offer OpenCSharp edit code actions',
      );
      const snapFormat = await vscode.commands.executeCommand<vscode.TextEdit[]>(
        'vscode.executeFormatDocumentProvider',
        snapUri,
        { tabSize: 4, insertSpaces: true },
      );
      assert.deepStrictEqual(snapFormat ?? [], [], 'Virtual snapshot must not return formatting edits');
      assert.strictEqual(api.stats().files, statsBefore.files, 'Virtual snapshot must not be added to workspace index');
      assert.strictEqual(api.testCount(), testsBefore, 'Virtual snapshot must not duplicate Test Explorer entries');

      // Opening an excluded generated file under `obj/` must support read-only symbols without entering the workspace index
      const wsFolder = vscode.workspace.workspaceFolders?.[0];
      assert.ok(wsFolder, 'Integration test workspace folder should be open');
      const objDir = join(wsFolder.uri.fsPath, 'obj');
      const hadObjDir = existsSync(objDir);
      const genDir = join(objDir, 'Debug');
      const genFile = join(genDir, 'OpenCSharpExcludeCheck.g.cs');
      mkdirSync(genDir, { recursive: true });
      writeFileSync(genFile, 'namespace Generated; public class ExcludedGen { public void Ping() { int u = 1; } }\n', 'utf8');
      try {
        const excludedUri = vscode.Uri.file(genFile);
        const excludedDoc = await vscode.workspace.openTextDocument(excludedUri);
        const excludedSyms = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', excludedDoc.uri);
        assert.ok(Array.isArray(excludedSyms) && excludedSyms.length > 0, 'Opened excluded file should still provide document symbols');
        await new Promise((r) => setTimeout(r, 200));
        assert.deepStrictEqual(vscode.languages.getDiagnostics(excludedUri), [], 'Excluded generated file must not emit diagnostics');
        assert.strictEqual(api.stats().files, statsBefore.files, 'Opening an excluded obj/ file must not pollute the workspace index');
      } finally {
        rmSync(hadObjDir ? genFile : objDir, { recursive: true, force: true });
      }

      // Live edit -> fix -> rollback lifecycle on a real editable C# document
      const badCode = 'public class LiveCheck { public void Run() { int unusedVal = 1; } }\n';
      const fixedCode = 'public class LiveCheck { public int Run() { int usedVal = 1; return usedVal; } }\n';
      const doc = await vscode.workspace.openTextDocument({ language: 'csharp', content: badCode });
      await vscode.window.showTextDocument(doc);
      assert.ok(
        await waitFor(() => vscode.languages.getDiagnostics(doc.uri).some((d) => d.code === 'unused-variable')),
        'Initial real document should report unused-variable diagnostic',
      );

      // Apply new edit (Copilot fixes the issue)
      const fixEdit = new vscode.WorkspaceEdit();
      fixEdit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), fixedCode);
      await vscode.workspace.applyEdit(fixEdit);
      assert.ok(
        await waitFor(() => vscode.languages.getDiagnostics(doc.uri).length === 0),
        'Fixed edit must clear stale diagnostic immediately',
      );

      // Roll back the edit (user clicks Undo/Rollback)
      const rollbackEdit = new vscode.WorkspaceEdit();
      rollbackEdit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), badCode);
      await vscode.workspace.applyEdit(rollbackEdit);
      assert.ok(
        await waitFor(() => vscode.languages.getDiagnostics(doc.uri).some((d) => d.code === 'unused-variable')),
        'Rolled-back document must re-evaluate and restore the diagnostic',
      );

      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      assert.ok(
        await waitFor(() => vscode.languages.getDiagnostics(doc.uri).length === 0),
        'Closed untitled document diagnostics must be pruned',
      );
    } finally {
      reg.dispose();
    }
  });

  test('exposes Streamable HTTP MCP server with live C# tools and security guards', async () => {
    assert.strictEqual(api.mcpRegistered(), true, 'McpServerDefinitionProvider should register on VS Code >= 1.101');
    const deadline = Date.now() + 3000;
    while (api.mcpProvideCount() === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(api.mcpProvideCount() >= 1, 'VS Code extension host should invoke provideMcpServerDefinitions');
    const ep = await api.mcpEndpoint();
    assert.ok(ep, 'MCP loopback endpoint should start lazily');
    assert.match(ep.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.strictEqual(ep.token.length, 64);

    // Security guards: 401 without Bearer, 403 with Origin, 405 on GET
    const unauth = await fetch(ep.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.strictEqual(unauth.status, 401);

    const crossOrigin = await fetch(ep.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ep.token}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.strictEqual(crossOrigin.status, 403);

    const getRes = await fetch(ep.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${ep.token}` },
    });
    assert.strictEqual(getRes.status, 405);
    assert.strictEqual(getRes.headers.get('allow'), 'POST');

    const rpc = async (body: Record<string, unknown>) => {
      const res = await fetch(ep.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${ep.token}`,
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...body }),
      });
      return { status: res.status, json: res.status === 200 ? (await res.json() as Record<string, unknown>) : undefined };
    };

    const init = await rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    assert.strictEqual(init.status, 200);
    assert.strictEqual((init.json?.result as { protocolVersion: string }).protocolVersion, '2025-11-25');

    const initialized = await rpc({ method: 'notifications/initialized' });
    assert.strictEqual(initialized.status, 202);

    const toolsList = await rpc({ id: 2, method: 'tools/list' });
    assert.strictEqual((toolsList.json?.result as { tools: unknown[] }).tools.length, 12);

    const overview = await rpc({ id: 3, method: 'tools/call', params: { name: 'csharp_workspace_overview', arguments: {} } });
    const overviewData = (overview.json?.result as { structuredContent: { index: { workspaceFiles: number; workspaceSymbols: number } } }).structuredContent;
    assert.ok(overviewData.index.workspaceFiles >= 2);
    assert.ok(overviewData.index.workspaceSymbols >= 2);

    const inspect = await rpc({ id: 4, method: 'tools/call', params: { name: 'csharp_inspect_symbol', arguments: { symbol: 'GreeterService' } } });
    const inspectData = (inspect.json?.result as { structuredContent: { found: boolean; hover?: string; members: { name: string }[] } }).structuredContent;
    assert.strictEqual(inspectData.found, true);
    assert.ok(inspectData.hover && inspectData.hover.includes('GreeterService'), 'Symbol-name inspection should include synthesized hover');
    assert.ok(inspectData.members.some((m) => m.name === 'FormatGreeting'));

    const refs = await rpc({ id: 5, method: 'tools/call', params: { name: 'csharp_find_references', arguments: { symbol: 'User.Greet' } } });
    const refsData = (refs.json?.result as { structuredContent: { found: boolean; totalReturned: number } }).structuredContent;
    assert.strictEqual(refsData.found, true);
    assert.ok(refsData.totalReturned >= 2);

    const tests = await rpc({ id: 6, method: 'tools/call', params: { name: 'csharp_list_tests', arguments: {} } });
    assert.ok((tests.json?.result as { structuredContent: { totalCount: number } }).structuredContent.totalCount >= 2);

    // Path traversal outside workspace and invalid test filter operators must be rejected
    const escape = await rpc({ id: 7, method: 'tools/call', params: { name: 'csharp_document_outline', arguments: { file: '../../../outside-secret.cs' } } });
    assert.strictEqual((escape.json?.result as { isError?: boolean }).isError, true);

    const badFilter = await rpc({ id: 71, method: 'tools/call', params: { name: 'csharp_run_tests', arguments: { filter: 'Foo|DisplayName~Bar' } } });
    assert.strictEqual((badFilter.json?.result as { isError?: boolean }).isError, true);

    // Dry-run semantic rename preview works cleanly without mutating files
    const greeterFiles = await vscode.workspace.findFiles('**/GreeterService.cs');
    const greeterDoc = await vscode.workspace.openTextDocument(greeterFiles[0]);
    const fmtIdx = greeterDoc.getText().indexOf('FormatGreeting');
    const fmtPos = greeterDoc.positionAt(fmtIdx);
    const renamePreview = await rpc({
      id: 72,
      method: 'tools/call',
      params: {
        name: 'csharp_rename_symbol',
        arguments: {
          file: 'Services/GreeterService.cs',
          line: fmtPos.line + 1,
          column: fmtPos.character + 1,
          newName: 'FormatWelcome',
          dryRun: true,
        },
      },
    });
    const renameData = (renamePreview.json?.result as { structuredContent: { applied: boolean; dryRun: boolean; editCount: number } }).structuredContent;
    assert.strictEqual(renameData.applied, false);
    assert.strictEqual(renameData.dryRun, true);
    assert.ok(renameData.editCount >= 1);

    // Live unsaved editor diagnostics via MCP
    const dirtyDoc = await vscode.workspace.openTextDocument({
      language: 'csharp',
      content: 'public class McpLiveCheck { public void Run() { int mcpUnused = 1; } }\n',
    });
    const liveDiags = await rpc({
      id: 8,
      method: 'tools/call',
      params: { name: 'csharp_get_diagnostics', arguments: { file: dirtyDoc.uri.toString() } },
    });
    const diagList = (liveDiags.json?.result as { structuredContent: { diagnostics: { code: string }[] } }).structuredContent.diagnostics;
    assert.ok(diagList.some((d) => d.code === 'unused-variable'), 'MCP diagnostics should inspect live unsaved editor buffers');

    // Resource read
    const resRead = await rpc({ id: 9, method: 'resources/read', params: { uri: 'opencsharp://workspace/overview' } });
    const resContents = (resRead.json?.result as { contents: { uri: string; text: string }[] }).contents;
    assert.strictEqual(resContents[0].uri, 'opencsharp://workspace/overview');
    assert.ok(JSON.parse(resContents[0].text).index.workspaceFiles >= 2);
  });

  test('has no unresolved %key% placeholders in package.json and activates on startup for MCP discovery', () => {
    const root = join(__dirname, '../..');
    const pkg = readFileSync(join(root, 'package.json'), 'utf8');
    const parsed = JSON.parse(pkg) as {
      activationEvents?: string[];
      capabilities?: { untrustedWorkspaces?: { restrictedConfigurations?: string[] } };
    };
    assert.ok(
      parsed.activationEvents?.includes('onStartupFinished'),
      'package.json must include onStartupFinished so Customizations -> MCP Servers discovers OpenCSharp without requiring a C# workspace first',
    );
    assert.ok(
      parsed.activationEvents?.includes('workspaceContains:**/*.cs'),
      'package.json must include workspaceContains:**/*.cs for loose C# workspaces',
    );
    assert.ok(
      parsed.capabilities?.untrustedWorkspaces?.restrictedConfigurations?.includes('opencsharp.mcp.enable'),
      'opencsharp.mcp.enable must be listed in untrustedWorkspaces.restrictedConfigurations',
    );
    const nls = JSON.parse(readFileSync(join(root, 'package.nls.json'), 'utf8')) as Record<string, string>;
    for (const m of pkg.matchAll(/"%([^%]+)%"/g)) {
      assert.ok(m[1] in nls, `Missing package.nls.json entry for %${m[1]}%`);
    }
  });
});

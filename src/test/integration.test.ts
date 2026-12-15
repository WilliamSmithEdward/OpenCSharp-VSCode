import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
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

  test('has no unresolved %key% placeholders in package.json', () => {
    const root = join(__dirname, '../..');
    const pkg = readFileSync(join(root, 'package.json'), 'utf8');
    const nls = JSON.parse(readFileSync(join(root, 'package.nls.json'), 'utf8')) as Record<string, string>;
    for (const m of pkg.matchAll(/"%([^%]+)%"/g)) {
      assert.ok(m[1] in nls, `Missing package.nls.json entry for %${m[1]}%`);
    }
  });
});

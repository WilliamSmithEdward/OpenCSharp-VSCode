/**
 * `.csproj`, `.sln`, and `.slnx` CodeLens (Build / Run / Test / Restore) and NuGet `<PackageReference>` hovers.
 */
import { basename, dirname } from 'node:path';
import * as vscode from 'vscode';
import { inferCSharpVersion, isTestProject, parseCsProj } from './core/csproj';
import type { Workspace } from './workspace';

export function registerCsProj(workspace?: Workspace): vscode.Disposable[] {
  const csprojSelector: vscode.DocumentSelector = { pattern: '**/*.csproj' };

  const codeLens = vscode.languages.registerCodeLensProvider(csprojSelector, {
    provideCodeLenses(document) {
      if (!vscode.workspace.isTrusted) return [];
      const top = new vscode.Range(0, 0, 0, 0);
      const arg = { dir: dirname(document.uri.fsPath), proj: workspace?.index.projects.get(document.uri.toString()) };
      const info = arg.proj ?? parseCsProj(document.getText(), document.uri.toString(), basename(document.uri.fsPath));
      const lenses = [
        new vscode.CodeLens(top, { title: '$(tools) Build', command: 'opencsharp.buildProject', arguments: [arg] }),
      ];
      if (isTestProject(info)) {
        lenses.push(new vscode.CodeLens(top, { title: '$(beaker) Test', command: 'testing.runAll' }));
      } else {
        lenses.push(new vscode.CodeLens(top, { title: '$(play) Run', command: 'opencsharp.runProject', arguments: [arg] }));
        lenses.push(new vscode.CodeLens(top, { title: '$(debug-alt) Debug', command: 'opencsharp.debugProject', arguments: [arg] }));
      }
      lenses.push(new vscode.CodeLens(top, { title: '$(cloud-download) Restore', command: 'opencsharp.restorePackages', arguments: [arg] }));
      return lenses;
    },
  });

  const hover = vscode.languages.registerHoverProvider(csprojSelector, {
    provideHover(document, position) {
      const indexed = workspace?.index.projects.get(document.uri.toString());
      const info = parseCsProj(document.getText(), document.uri.toString(), basename(document.uri.fsPath));
      const pkg = info.packages.find((p) => p.line === position.line);
      if (pkg) {
        const effectiveVer = pkg.version ?? indexed?.packages.find((p) => p.name.toLowerCase() === pkg.name.toLowerCase())?.version;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**NuGet Package** \`${pkg.name}\``);
        if (effectiveVer) md.appendMarkdown(` (${effectiveVer})`);
        md.appendMarkdown(`\n\n[View on NuGet.org](https://www.nuget.org/packages/${encodeURIComponent(pkg.name)})`);
        return new vscode.Hover(md);
      }
      const lineText = document.lineAt(position.line).text;
      const tfmMatch = /<TargetFrameworks?>([^<]+)<\/TargetFrameworks?>/i.exec(lineText);
      if (tfmMatch) {
        const tfms = tfmMatch[1].split(';').map((s) => s.trim()).filter(Boolean);
        const summary = tfms.map((t) => {
          const ver = inferCSharpVersion(info.langVersion, t);
          return ver ? `\`${t}\` (C# ${ver})` : `\`${t}\``;
        }).join(', ');
        return new vscode.Hover(new vscode.MarkdownString(`**Target Framework**: ${summary}`));
      }
      const langMatch = /<LangVersion>([^<]+)<\/LangVersion>/i.exec(lineText);
      if (langMatch) {
        const ver = inferCSharpVersion(langMatch[1].trim(), info.targetFramework);
        return new vscode.Hover(new vscode.MarkdownString(`**C# Language Version**: \`${langMatch[1].trim()}\`${ver ? ` (C# ${ver})` : ''}`));
      }
      return undefined;
    },
  });

  return [codeLens, hover];
}

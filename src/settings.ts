/**
 * Schema-driven, native-themed OpenCSharp Settings webview page.
 * Protected by a strict nonce CSP and kept in live two-way sync with
 * `vscode.workspace.getConfiguration('opencsharp')`.
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { activeFolder } from './launchpad';

type ControlType = 'boolean' | 'string' | 'number' | 'enum' | 'stringArray' | 'severityMap';

const DIAGNOSTIC_CODES = [
  'unused-using',
  'unused-variable',
  'unreachable',
  'duplicate-case',
  'self-compare',
  'obsolete',
  'unimplemented-interface',
  'async-void',
] as const;

interface SettingItem {
  key: string;
  label: string;
  description: string;
  type: ControlType;
  defaultValue: unknown;
  options?: { value: string; label: string }[];
  placeholder?: string;
  min?: number;
}

interface Section {
  id: string;
  title: string;
  subtitle: string;
  items: SettingItem[];
}

export const SECTIONS: Section[] = [
  {
    id: 'runtime',
    title: 'Runtime & SDK',
    subtitle: '.NET SDK executable, target C# language version, and debugger binary.',
    items: [
      { key: 'dotnet.executable', label: '.NET CLI Executable', description: 'Path to dotnet (leave empty to auto-detect on PATH).', type: 'string', defaultValue: '', placeholder: 'dotnet' },
      { key: 'csharp.langVersion', label: 'C# Language Version', description: 'Target C# version (for example 12, 13, 14, or latest). Empty infers from .csproj.', type: 'string', defaultValue: '', placeholder: 'Auto (.csproj)' },
      { key: 'debugger.executable', label: 'Debugger Binary (Optional)', description: 'Optional path to a DAP debugger binary such as netcoredbg or vsdbg.', type: 'string', defaultValue: '', placeholder: 'Auto-detect' },
    ],
  },
  {
    id: 'index',
    title: 'Indexing',
    subtitle: 'Control workspace scanning and file size limits.',
    items: [
      { key: 'index.maxFileSize', label: 'Max Indexed File Size (bytes)', description: 'Skip C# files larger than this size during indexing.', type: 'number', defaultValue: 1000000, min: 1000 },
      {
        key: 'index.exclude',
        label: 'Excluded Glob Patterns',
        description: 'Directories and files excluded from the workspace symbol index.',
        type: 'stringArray',
        defaultValue: ['**/bin/**', '**/obj/**', '**/.git/**', '**/node_modules/**', '**/.vs/**', '**/TestResults/**'],
        placeholder: '**/generated/**',
      },
    ],
  },
  {
    id: 'problems',
    title: 'Problems & Analyzers',
    subtitle: 'Built-in conservative checks, severity overrides, and dotnet build integration.',
    items: [
      { key: 'diagnostics.enable', label: 'Enable Diagnostics', description: 'Report syntax, compile, and semantic problems.', type: 'boolean', defaultValue: true },
      {
        key: 'diagnostics.scope',
        label: 'Diagnostics Scope',
        description: 'Check open files only, or sweep every workspace file in the background.',
        type: 'enum',
        defaultValue: 'open',
        options: [{ value: 'open', label: 'Open Files' }, { value: 'workspace', label: 'Entire Workspace' }],
      },
      { key: 'diagnostics.problems', label: 'Enable Semantic Checks', description: 'Report unused usings, unreachable code, async void, and missing interface members.', type: 'boolean', defaultValue: true },
      {
        key: 'diagnostics.exclude',
        label: 'Diagnostics Exclude Globs',
        description: 'Files excluded from diagnostics (still indexed for navigation).',
        type: 'stringArray',
        defaultValue: ['**/bin/**', '**/obj/**', '**/*.Designer.cs', '**/*.g.cs', '**/*.g.i.cs'],
        placeholder: '**/*.Generated.cs',
      },
      { key: 'diagnostics.severity', label: 'Per-Rule Severity Overrides', description: 'Override severity per built-in rule code.', type: 'severityMap', defaultValue: {} },
      {
        key: 'build.run',
        label: 'dotnet build Diagnostics',
        description: 'Run dotnet build diagnostics on save or only via Analyse Workspace.',
        type: 'enum',
        defaultValue: 'never',
        options: [{ value: 'never', label: 'Never (Manual Only)' }, { value: 'onSave', label: 'On Save' }],
      },
      { key: 'build.command', label: 'Custom Build Command', description: 'Override the build command used for compiler diagnostics.', type: 'string', defaultValue: '', placeholder: 'dotnet build --no-restore' },
    ],
  },
  {
    id: 'formatting',
    title: 'Formatting & Editing',
    subtitle: 'Built-in token-verified formatter, brace style, paste usings, and namespace sync.',
    items: [
      {
        key: 'format.engine',
        label: 'Formatting Engine',
        description: 'Choose built-in token-verified formatter or dotnet format.',
        type: 'enum',
        defaultValue: 'opencsharp',
        options: [{ value: 'opencsharp', label: 'OpenCSharp (Built-in)' }, { value: 'dotnetFormat', label: 'dotnet format' }],
      },
      {
        key: 'format.braces',
        label: 'Opening Brace Style',
        description: 'Allman (new line, C# convention), K&R (same line), or keep existing.',
        type: 'enum',
        defaultValue: 'allman',
        options: [{ value: 'allman', label: 'Allman (New Line)' }, { value: 'kr', label: 'K&R (Same Line)' }, { value: 'keep', label: 'Keep Existing' }],
      },
      { key: 'format.command', label: 'Custom Format Command', description: 'Custom command for dotnet format (leave empty to auto-detect).', type: 'string', defaultValue: '', placeholder: 'dotnet format' },
      { key: 'paste.addUsings', label: 'Paste with Usings', description: 'Automatically add missing using directives when pasting C# code.', type: 'boolean', defaultValue: true },
      {
        key: 'files.updateNamespaces',
        label: 'Update Namespaces on Move',
        description: 'Update namespace and using directives when moving C# files between folders.',
        type: 'enum',
        defaultValue: 'prompt',
        options: [{ value: 'prompt', label: 'Prompt' }, { value: 'always', label: 'Always' }, { value: 'never', label: 'Never' }],
      },
    ],
  },
  {
    id: 'hints',
    title: 'CodeLens & Inlay Hints',
    subtitle: 'Visual Studio style inline type hints, parameter hints, CodeLens, and TODO markers.',
    items: [
      { key: 'codeLens.references', label: 'References CodeLens', description: 'Show reference counts above types and members.', type: 'boolean', defaultValue: true },
      { key: 'codeLens.implementations', label: 'Implementations CodeLens', description: 'Show implementation counts above interfaces and virtual/abstract members.', type: 'boolean', defaultValue: true },
      { key: 'codeLens.overrides', label: 'Overrides CodeLens', description: 'Show overridden base member links above override members.', type: 'boolean', defaultValue: true },
      {
        key: 'inlayHints.parameterNames',
        label: 'Parameter Name Hints',
        description: 'Show inline parameter names before call arguments.',
        type: 'enum',
        defaultValue: 'literals',
        options: [{ value: 'none', label: 'None' }, { value: 'literals', label: 'Literals Only' }, { value: 'all', label: 'All Arguments' }],
      },
      { key: 'inlayHints.varTypes', label: 'Inferred var Types', description: 'Show inferred types next to var local declarations.', type: 'boolean', defaultValue: false },
      { key: 'inlayHints.returnTypes', label: 'Lambda Return Types', description: 'Show inferred return types on lambda expressions.', type: 'boolean', defaultValue: false },
      {
        key: 'todo.keywords',
        label: 'TODO Keywords',
        description: 'Keywords highlighted in C# comments.',
        type: 'stringArray',
        defaultValue: ['TODO', 'FIXME', 'HACK', 'XXX', 'BUG'],
        placeholder: 'NOTE',
      },
    ],
  },
  {
    id: 'testing',
    title: 'Testing',
    subtitle: 'xUnit, NUnit, and MSTest execution settings.',
    items: [
      { key: 'test.command', label: 'Custom Test Command', description: 'Override the command used by the Test Explorer (empty uses dotnet test).', type: 'string', defaultValue: '', placeholder: 'dotnet test' },
    ],
  },
  {
    id: 'mcp',
    title: 'MCP Server',
    subtitle: 'Zero-dependency loopback Streamable HTTP Model Context Protocol server for AI agents in VS Code.',
    items: [
      { key: 'mcp.enable', label: 'Enable Built-in MCP Server', description: 'Expose live C#/.NET semantic navigation, diagnostics, refactoring, build, and test tools to AI agents via mcpServerDefinitionProviders.', type: 'boolean', defaultValue: true },
    ],
  },
];

const KNOWN_KEYS = new Map<string, SettingItem>(
  SECTIONS.flatMap((s) => s.items.map((i) => [i.key, i] as const)),
);

export interface SettingsController {
  disposables: vscode.Disposable[];
  isOpen(): boolean;
}

export function registerSettingsPage(): SettingsController {
  let panel: vscode.WebviewPanel | undefined;
  let scope: 'user' | 'workspace' = 'user';

  const readState = (): { values: Record<string, unknown>; modified: Record<string, boolean> } => {
    const folder = activeFolder();
    const cfg = vscode.workspace.getConfiguration('opencsharp', scope === 'workspace' ? folder?.uri : undefined);
    const values: Record<string, unknown> = {};
    const modified: Record<string, boolean> = {};
    for (const sec of SECTIONS) {
      for (const item of sec.items) {
        const inspected = cfg.inspect(item.key);
        if (scope === 'workspace') {
          const wsVal = inspected?.workspaceValue ?? inspected?.workspaceFolderValue;
          values[item.key] = wsVal ?? inspected?.globalValue ?? item.defaultValue;
          modified[item.key] = wsVal !== undefined;
        } else {
          values[item.key] = inspected?.globalValue ?? item.defaultValue;
          modified[item.key] = inspected?.globalValue !== undefined
            && JSON.stringify(inspected.globalValue) !== JSON.stringify(item.defaultValue);
        }
      }
    }
    return { values, modified };
  };

  const postState = (): void => {
    if (!panel) return;
    const { values, modified } = readState();
    void panel.webview.postMessage({
      type: 'state',
      scope,
      hasWorkspace: (vscode.workspace.workspaceFolders?.length ?? 0) > 0,
      values,
      modified,
    });
  };

  const open = (): void => {
    if (panel) {
      panel.reveal();
      postState();
      return;
    }
    panel = vscode.window.createWebviewPanel(
      'opencsharp.settings',
      vscode.l10n.t('OpenCSharp Settings'),
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: false },
    );
    const nonce = randomBytes(16).toString('hex');
    panel.webview.html = renderHtml(nonce);

    const msgSub = panel.webview.onDidReceiveMessage(async (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as { type?: unknown; key?: unknown; value?: unknown; scope?: unknown };
      if (typeof msg.type !== 'string') return;
      try {
        if (msg.type === 'ready') {
          postState();
        } else if (msg.type === 'scope' && (msg.scope === 'user' || msg.scope === 'workspace')) {
          scope = msg.scope;
          postState();
        } else if (msg.type === 'set' && typeof msg.key === 'string') {
          const meta = KNOWN_KEYS.get(msg.key);
          if (!meta) return;
          let nextVal = msg.value;
          if (meta.type === 'boolean') {
            if (typeof nextVal !== 'boolean') { postState(); return; }
          } else if (meta.type === 'string') {
            if (typeof nextVal !== 'string') { postState(); return; }
          } else if (meta.type === 'number') {
            const num = Number(nextVal);
            if (!Number.isFinite(num)) { postState(); return; }
            nextVal = meta.min !== undefined ? Math.max(meta.min, num) : num;
          } else if (meta.type === 'enum') {
            if (typeof nextVal !== 'string' || !(meta.options ?? []).some((o) => o.value === nextVal)) { postState(); return; }
          } else if (meta.type === 'stringArray') {
            if (!Array.isArray(nextVal) || !nextVal.every((x) => typeof x === 'string')) { postState(); return; }
          } else if (meta.type === 'severityMap') {
            const allowedLevels = new Set(['error', 'warning', 'information', 'hint', 'off']);
            const allowedCodes = new Set<string>(DIAGNOSTIC_CODES);
            if (!nextVal || typeof nextVal !== 'object' || Array.isArray(nextVal)) { postState(); return; }
            const cleanMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(nextVal as Record<string, unknown>)) {
              if (allowedCodes.has(k) && typeof v === 'string' && allowedLevels.has(v)) {
                cleanMap[k] = v;
              }
            }
            nextVal = cleanMap;
          }
          const target = scope === 'workspace' && vscode.workspace.workspaceFolders?.length
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
          await vscode.workspace.getConfiguration('opencsharp').update(msg.key, nextVal, target);
          postState();
        } else if (msg.type === 'reset' && typeof msg.key === 'string') {
          if (!KNOWN_KEYS.has(msg.key)) return;
          const target = scope === 'workspace' && vscode.workspace.workspaceFolders?.length
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
          await vscode.workspace.getConfiguration('opencsharp').update(msg.key, undefined, target);
          postState();
        } else if (msg.type === 'copy' && typeof msg.key === 'string') {
          if (!KNOWN_KEYS.has(msg.key)) return;
          await vscode.env.clipboard.writeText(`opencsharp.${msg.key}`);
          void vscode.window.setStatusBarMessage(vscode.l10n.t('Copied opencsharp.{0}', msg.key), 2000);
        }
      } catch {
        // Ignore transient configuration update errors if panel closes mid-flight
      }
    });
    panel.onDidDispose(() => {
      msgSub.dispose();
      panel = undefined;
    });
  };

  const cmd = vscode.commands.registerCommand('opencsharp.openSettings', open);
  const onCfg = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('opencsharp')) postState();
  });

  return {
    disposables: [cmd, onCfg, new vscode.Disposable(() => panel?.dispose())],
    isOpen: () => panel !== undefined,
  };
}

function renderHtml(nonce: string): string {
  const sectionsJson = JSON.stringify(SECTIONS).replace(/</g, '\\u003c');
  const codesJson = JSON.stringify(DIAGNOSTIC_CODES);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<title>OpenCSharp Settings</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 0; }
  .top { position: sticky; top: 0; z-index: 10; display: flex; gap: 12px; align-items: center; padding: 14px 20px; background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); }
  .top h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .search { flex: 1; padding: 6px 10px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); border-radius: 4px; }
  .scope button { padding: 5px 10px; background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); cursor: pointer; }
  .scope button.active { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .layout { display: grid; grid-template-columns: 200px 1fr; max-width: 1100px; margin: 0 auto; }
  nav { padding: 16px; border-right: 1px solid var(--vscode-panel-border); }
  nav a { display: block; padding: 6px 8px; color: var(--vscode-foreground); text-decoration: none; border-radius: 4px; margin-bottom: 4px; }
  nav a:hover { background: var(--vscode-list-hoverBackground); }
  main { padding: 20px; }
  section { margin-bottom: 28px; }
  .sub { color: var(--vscode-descriptionForeground); margin: 2px 0 14px; font-size: 12px; }
  .card { padding: 12px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin-bottom: 10px; background: var(--vscode-sideBar-background); }
  .card.modified { border-left: 3px solid var(--vscode-settings-modifiedItemIndicator, #007acc); }
  .dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-settings-modifiedItemIndicator, #007acc); margin-left: 6px; vertical-align: middle; }
  .key-pill { font-family: var(--vscode-editor-font-family); font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border: none; cursor: pointer; margin-left: 6px; opacity: 0.85; }
  .key-pill:hover { opacity: 1; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .desc { color: var(--vscode-descriptionForeground); font-size: 12px; margin: 4px 0 8px; }
  input[type=text], input[type=number], select { padding: 5px 8px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); border-radius: 4px; min-width: 240px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
  .chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 12px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); font-size: 12px; }
  .chip button { border: none; background: transparent; color: inherit; cursor: pointer; }
  .reset { font-size: 11px; background: transparent; color: var(--vscode-textLink-foreground); border: none; cursor: pointer; }
</style>
</head>
<body>
  <div class="top">
    <h1>OpenCSharp Settings</h1>
    <input id="search" class="search" type="text" placeholder="Search settings..." />
    <div class="scope">
      <button id="scopeUser" class="active">User</button>
      <button id="scopeWs">Workspace</button>
    </div>
  </div>
  <div class="layout">
    <nav id="nav"></nav>
    <main id="main"></main>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const SECTIONS = ${sectionsJson};
  const CODES = ${codesJson};
  let state = { scope: 'user', hasWorkspace: false, values: {}, modified: {} };
  let filter = '';

  const nav = document.getElementById('nav');
  const main = document.getElementById('main');
  const search = document.getElementById('search');
  const scopeUser = document.getElementById('scopeUser');
  const scopeWs = document.getElementById('scopeWs');

  search.addEventListener('input', () => { filter = search.value.toLowerCase(); render(); });
  scopeUser.addEventListener('click', () => vscode.postMessage({ type: 'scope', scope: 'user' }));
  scopeWs.addEventListener('click', () => vscode.postMessage({ type: 'scope', scope: 'workspace' }));

  window.addEventListener('message', (e) => {
    if (e.data.type === 'state') {
      state = e.data;
      scopeUser.classList.toggle('active', state.scope === 'user');
      scopeWs.classList.toggle('active', state.scope === 'workspace');
      scopeWs.disabled = !state.hasWorkspace;
      render();
    }
  });

  function isModified(item, val) {
    if (state.modified && typeof state.modified[item.key] === 'boolean') return state.modified[item.key];
    return JSON.stringify(val) !== JSON.stringify(item.defaultValue);
  }

  function render() {
    nav.replaceChildren();
    main.replaceChildren();
    let renderedCount = 0;
    for (const sec of SECTIONS) {
      const items = sec.items.filter(i => !filter || i.label.toLowerCase().includes(filter) || i.key.toLowerCase().includes(filter) || i.description.toLowerCase().includes(filter));
      if (!items.length) continue;
      renderedCount += items.length;
      const secMod = items.some(i => isModified(i, state.values[i.key] ?? i.defaultValue));
      const a = document.createElement('a');
      a.href = '#' + sec.id;
      a.textContent = sec.title;
      if (secMod) {
        const dot = document.createElement('span');
        dot.className = 'dot';
        dot.title = 'Modified';
        a.appendChild(dot);
      }
      nav.appendChild(a);

      const sEl = document.createElement('section');
      sEl.id = sec.id;
      const h2 = document.createElement('h2');
      h2.textContent = sec.title;
      const sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = sec.subtitle;
      sEl.append(h2, sub);
      for (const item of items) {
        const val = state.values[item.key] ?? item.defaultValue;
        const mod = isModified(item, val);
        const card = document.createElement('div');
        card.className = mod ? 'card modified' : 'card';
        const head = document.createElement('div');
        head.className = 'row';
        const left = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = item.label;
        const keyBtn = document.createElement('button');
        keyBtn.className = 'key-pill';
        keyBtn.textContent = 'opencsharp.' + item.key;
        keyBtn.title = 'Click to copy setting key';
        keyBtn.onclick = () => vscode.postMessage({ type: 'copy', key: item.key });
        left.append(title, keyBtn);
        const reset = document.createElement('button');
        reset.className = 'reset';
        reset.textContent = mod ? 'Reset to default' : 'Reset';
        reset.style.visibility = mod ? 'visible' : 'hidden';
        reset.onclick = () => vscode.postMessage({ type: 'reset', key: item.key });
        head.append(left, reset);
        const desc = document.createElement('div');
        desc.className = 'desc';
        desc.textContent = item.description;
        card.append(head, desc);

        if (item.type === 'boolean') {
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(val);
          cb.onchange = () => vscode.postMessage({ type: 'set', key: item.key, value: cb.checked });
          card.appendChild(cb);
        } else if (item.type === 'string' || item.type === 'number') {
          const inp = document.createElement('input');
          inp.type = item.type === 'number' ? 'number' : 'text';
          inp.value = String(val ?? '');
          if (item.min !== undefined) inp.min = String(item.min);
          if (item.placeholder) inp.placeholder = item.placeholder;
          inp.onchange = () => {
            if (item.type === 'number') {
              const n = Number(inp.value);
              if (!Number.isFinite(n)) return;
              vscode.postMessage({ type: 'set', key: item.key, value: item.min !== undefined ? Math.max(item.min, n) : n });
            } else {
              vscode.postMessage({ type: 'set', key: item.key, value: inp.value });
            }
          };
          card.appendChild(inp);
        } else if (item.type === 'enum') {
          const sel = document.createElement('select');
          for (const opt of item.options || []) {
            const o = document.createElement('option');
            o.value = opt.value;
            o.textContent = opt.label;
            o.selected = val === opt.value;
            sel.appendChild(o);
          }
          sel.onchange = () => vscode.postMessage({ type: 'set', key: item.key, value: sel.value });
          card.appendChild(sel);
        } else if (item.type === 'stringArray') {
          const arr = Array.isArray(val) ? [...val] : [];
          const chips = document.createElement('div');
          chips.className = 'chips';
          arr.forEach((entry, idx) => {
            const chip = document.createElement('span');
            chip.className = 'chip';
            chip.textContent = entry;
            const x = document.createElement('button');
            x.textContent = '×';
            x.onclick = () => { arr.splice(idx, 1); vscode.postMessage({ type: 'set', key: item.key, value: arr }); };
            chip.appendChild(x);
            chips.appendChild(chip);
          });
          const add = document.createElement('input');
          add.type = 'text';
          add.placeholder = 'Add ' + (item.placeholder || 'value') + ' and press Enter';
          add.onkeydown = (ev) => {
            const trimmed = add.value.trim();
            if (ev.key === 'Enter' && trimmed) {
              if (!arr.includes(trimmed)) {
                arr.push(trimmed);
                vscode.postMessage({ type: 'set', key: item.key, value: arr });
              }
              add.value = '';
            }
          };
          card.append(chips, add);
        } else if (item.type === 'severityMap') {
          const map = (val && typeof val === 'object') ? { ...val } : {};
          for (const code of CODES) {
            const r = document.createElement('div');
            r.className = 'row';
            r.style.marginBottom = '4px';
            const lbl = document.createElement('span');
            lbl.textContent = code;
            const sel = document.createElement('select');
            for (const lvl of ['', 'error', 'warning', 'information', 'hint', 'off']) {
              const o = document.createElement('option');
              o.value = lvl;
              o.textContent = lvl || 'Default';
              o.selected = (map[code] || '') === lvl;
              sel.appendChild(o);
            }
            sel.onchange = () => {
              if (!sel.value) delete map[code];
              else map[code] = sel.value;
              vscode.postMessage({ type: 'set', key: item.key, value: map });
            };
            r.append(lbl, sel);
            card.appendChild(r);
          }
        }
        sEl.appendChild(card);
      }
      main.appendChild(sEl);
    }
    if (renderedCount === 0) {
      const empty = document.createElement('div');
      empty.className = 'sub';
      empty.textContent = 'No settings match "' + search.value + '".';
      main.appendChild(empty);
    }
  }

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

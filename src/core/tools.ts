/**
 * Parses MSBuild / Roslyn (`dotnet build`) diagnostic lines into structured findings.
 */
export interface ToolDiagnostic {
  file: string;
  line: number; // 0-based
  column: number; // 0-based
  endLine?: number; // 0-based
  endColumn?: number; // 0-based
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  project?: string;
}

const MSBUILD_LOC_RE = /\((\d+)(?:,(\d+)(?:,(\d+),(\d+))?)?\):\s*(error|warning|info|message)\s+([A-Za-z0-9_]+):/i;

/** Splits a user-configured CLI command string respecting single and double quotes. */
export function splitCommandArgs(cmd: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | '' = '';
  let hasToken = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) args.push(cur);
  return args;
}

export function parseMsBuildOutput(output: string): ToolDiagnostic[] {
  const out: ToolDiagnostic[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m = MSBUILD_LOC_RE.exec(trimmed);
    if (!m || m.index === 0) continue;
    const file = trimmed.slice(0, m.index).trim();
    if (!file) continue;
    const line = Math.max(0, Number(m[1]) - 1);
    const column = Math.max(0, Number(m[2] ?? '1') - 1);
    const endLine = m[3] !== undefined ? Math.max(line, Number(m[3]) - 1) : undefined;
    const endColumn = m[4] !== undefined ? Math.max(0, Number(m[4]) - 1) : undefined;
    const rawSev = m[5].toLowerCase();
    const severity: ToolDiagnostic['severity'] = rawSev === 'error' ? 'error' : rawSev === 'warning' ? 'warning' : 'info';
    const code = m[6];
    let rest = trimmed.slice(m.index + m[0].length).trim();
    let project: string | undefined;
    if (rest.endsWith(']')) {
      const open = rest.lastIndexOf(' [');
      if (open > 0 && !rest.slice(open + 2, -1).includes(']')) {
        project = rest.slice(open + 2, -1).trim();
        rest = rest.slice(0, open).trim();
      }
    }
    const message = rest;
    if (!message) continue;
    const key = `${project ?? ''}:${file}:${line}:${column}:${code}:${message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ file, line, column, endLine, endColumn, severity, code, message, project });
    }
  }
  return out;
}

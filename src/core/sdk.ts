/**
 * Zero-dependency .NET SDK discovery helpers: standard installation path probing,
 * `dotnet --list-sdks` parsing, and `global.json` reading/updating.
 */

export interface InstalledSdk {
  version: string;
  major: number;
  sdkDir: string;
}

export interface GlobalJsonInfo {
  version?: string;
  rollForward?: string;
}

/** Parses `dotnet --list-sdks` output into structured SDK entries. */
export function parseDotnetListSdks(output: string): InstalledSdk[] {
  const out: InstalledSdk[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const m = /^\s*(\d+\.\d+\.\d+(?:-[^\s\[]+)?)\s+\[([^\]]+)\]\s*$/.exec(rawLine);
    if (!m) continue;
    const version = m[1];
    const sdkDir = m[2].trim();
    const key = `${version}@${sdkDir.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const major = Number(version.split('.')[0]) || 0;
    out.push({ version, major, sdkDir });
  }
  return out;
}

function stripJsonComments(src: string): string {
  let out = '';
  let inStr = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === '"') {
        inStr = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(src.length, i + 2);
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/** Parses `.NET` `global.json` (tolerating JSONC comments and trailing commas). */
export function parseGlobalJson(src: string): GlobalJsonInfo | undefined {
  try {
    const parsed = JSON.parse(stripJsonComments(src)) as { sdk?: { version?: unknown; rollForward?: unknown } };
    if (!parsed || typeof parsed !== 'object') return undefined;
    const sdk = parsed.sdk;
    if (!sdk || typeof sdk !== 'object') return {};
    return {
      version: typeof sdk.version === 'string' ? sdk.version.trim() : undefined,
      rollForward: typeof sdk.rollForward === 'string' ? sdk.rollForward.trim() : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Creates or updates a `global.json` document to pin `sdkVersion` (or clears the pin when `sdkVersion` is undefined). */
export function updateGlobalJson(existingSrc: string | undefined, sdkVersion: string | undefined): string {
  let obj: Record<string, unknown> = {};
  if (existingSrc) {
    try {
      const parsed = JSON.parse(stripJsonComments(existingSrc));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  }
  const prevSdk = (obj.sdk && typeof obj.sdk === 'object' && !Array.isArray(obj.sdk))
    ? { ...(obj.sdk as Record<string, unknown>) }
    : {};
  if (sdkVersion) {
    prevSdk.version = sdkVersion;
    if (!prevSdk.rollForward) prevSdk.rollForward = 'latestFeature';
    obj.sdk = prevSdk;
  } else {
    delete prevSdk.version;
    if (Object.keys(prevSdk).length === 0) delete obj.sdk;
    else obj.sdk = prevSdk;
  }
  return `${JSON.stringify(obj, null, 2)}\n`;
}

/**
 * Returns deduplicated candidate `dotnet` executable paths from environment variables,
 * `PATH`, and OS-standard installation directories (Windows, macOS, Linux).
 */
export function standardDotnetCandidates(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  const isWin = platform === 'win32';
  const exe = isWin ? 'dotnet.exe' : 'dotnet';
  const sep = isWin ? '\\' : '/';
  const delim = isWin ? ';' : ':';
  const joinPath = (dir: string, leaf: string): string => {
    const trimmed = dir.replace(/[\\/]+$/, '');
    return trimmed ? `${trimmed}${sep}${leaf}` : leaf;
  };

  const raw: string[] = [];
  const pushDir = (dir?: string) => {
    if (dir && dir.trim()) raw.push(joinPath(dir.trim(), exe));
  };

  // Explicit .NET environment roots first
  pushDir(env.DOTNET_ROOT);
  pushDir(env.DOTNET_INSTALL_DIR);
  if (isWin) pushDir(env['DOTNET_ROOT(x86)']);

  // PATH entries
  const pathVal = env.PATH ?? env.Path ?? '';
  for (const dir of pathVal.split(delim)) {
    if (dir.trim()) pushDir(dir);
  }

  // OS-standard installation directories (catches freshly installed SDKs before VS Code restarts)
  if (isWin) {
    pushDir(env.ProgramFiles ? joinPath(env.ProgramFiles, 'dotnet') : 'C:\\Program Files\\dotnet');
    pushDir(env['ProgramFiles(x86)'] ? joinPath(env['ProgramFiles(x86)'], 'dotnet') : 'C:\\Program Files (x86)\\dotnet');
    if (env.LOCALAPPDATA) pushDir(joinPath(joinPath(env.LOCALAPPDATA, 'Microsoft'), 'dotnet'));
    if (home) pushDir(joinPath(home, '.dotnet'));
  } else if (platform === 'darwin') {
    pushDir('/usr/local/share/dotnet');
    pushDir('/usr/local/share/dotnet/x64');
    pushDir('/opt/homebrew/bin');
    pushDir('/usr/local/bin');
    if (home) pushDir(joinPath(home, '.dotnet'));
  } else {
    pushDir('/usr/bin');
    pushDir('/usr/local/bin');
    pushDir('/usr/share/dotnet');
    pushDir('/usr/lib/dotnet');
    pushDir('/snap/dotnet-sdk/current');
    if (home) pushDir(joinPath(home, '.dotnet'));
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of raw) {
    const key = isWin ? p.toLowerCase() : p;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

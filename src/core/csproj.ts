/**
 * Zero-dependency parser for `.csproj`, `.sln`, and `.slnx` project/solution files.
 */
import { detach, detachOpt } from './symbols';

const MAX_PROP_LEN = 4096;
const MAX_TFM_MAJOR = 100;
export interface PackageRef {
  name: string;
  version?: string;
  line: number;
}

export interface ProjectRef {
  include: string;
  line: number;
}

export interface CsProjInfo {
  uri: string;
  name: string;
  sdk?: string;
  targetFramework?: string;
  targetFrameworks: string[];
  langVersion?: string;
  implicitUsings: boolean;
  nullable?: string;
  rootNamespace?: string;
  assemblyName?: string;
  outputType?: string;
  defineConstants?: string[];
  packages: PackageRef[];
  projectRefs: ProjectRef[];
}

export interface SlnProject {
  name: string;
  path: string;
  line: number;
}

export interface BuildProps {
  properties: Record<string, string>;
  packageVersions: Record<string, string>;
  defineConstants: string[];
}

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const FIRST_TAG_RES = {
  TargetFramework: /<TargetFramework(?:\s[^>]*)?>([^<]*)<\/TargetFramework>/i,
  TargetFrameworks: /<TargetFrameworks(?:\s[^>]*)?>([^<]*)<\/TargetFrameworks>/i,
  LangVersion: /<LangVersion(?:\s[^>]*)?>([^<]*)<\/LangVersion>/i,
  ImplicitUsings: /<ImplicitUsings(?:\s[^>]*)?>([^<]*)<\/ImplicitUsings>/i,
  Nullable: /<Nullable(?:\s[^>]*)?>([^<]*)<\/Nullable>/i,
  RootNamespace: /<RootNamespace(?:\s[^>]*)?>([^<]*)<\/RootNamespace>/i,
  AssemblyName: /<AssemblyName(?:\s[^>]*)?>([^<]*)<\/AssemblyName>/i,
  OutputType: /<OutputType(?:\s[^>]*)?>([^<]*)<\/OutputType>/i,
} as const;

function firstTag(src: string, tag: keyof typeof FIRST_TAG_RES): string | undefined {
  const m = FIRST_TAG_RES[tag].exec(src);
  return m ? m[1].trim() : undefined;
}

function stripXmlComments(src: string): string {
  if (!src.includes('<!--')) return src;
  let out = '';
  let i = 0;
  while (i < src.length) {
    const start = src.indexOf('<!--', i);
    if (start < 0) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, start);
    const end = src.indexOf('-->', start + 4);
    if (end < 0) {
      out += src.slice(start);
      break;
    }
    const body = src.slice(start, end + 3);
    out += body.replace(/[^\n]/g, ' ');
    i = end + 3;
  }
  return out;
}

function expandProps(raw: string | undefined, props: Readonly<Record<string, string>>): string | undefined {
  if (!raw || !raw.includes('$(')) return raw;
  let cur = raw.length > MAX_PROP_LEN ? raw.slice(0, MAX_PROP_LEN) : raw;
  for (let pass = 0; pass < 3 && cur.includes('$('); pass++) {
    let added = 0;
    let overflow = false;
    const next = cur.replace(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g, (m, k: string) => {
      if (overflow) return '';
      const val = props[k] ?? props[k.toLowerCase()];
      const rep = val !== undefined ? val : m;
      added += rep.length;
      if (added > MAX_PROP_LEN) {
        overflow = true;
        return '';
      }
      return rep;
    });
    if (overflow || next.length > MAX_PROP_LEN) return raw.slice(0, MAX_PROP_LEN);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** Linear-time scanner for opening `<tag ...>` / `<tag .../>` attribute slices (avoids quadratic `[^>]*` backtracking). */
function findOpenTagAttrs(xml: string, lower: string, tagName: string, limit: number): { attrs: string; index: number }[] {
  const out: { attrs: string; index: number }[] = [];
  const needle = `<${tagName.toLowerCase()}`;
  let pos = 0;
  while (pos < xml.length && out.length < limit) {
    const start = lower.indexOf(needle, pos);
    if (start < 0) break;
    const afterName = start + needle.length;
    if (afterName < xml.length && !/[\s/>]/.test(xml[afterName])) {
      pos = afterName;
      continue;
    }
    const gt = xml.indexOf('>', afterName);
    if (gt < 0) break;
    const end = gt > afterName && xml[gt - 1] === '/' ? gt - 1 : gt;
    out.push({ attrs: xml.slice(afterName, end), index: start });
    pos = gt + 1;
  }
  return out;
}

/** Linear-time scanner for `<tag .../>` or `<tag ...>...</tag>` elements (avoids quadratic regex backtracking on malformed XML). */
function scanXmlElements(xml: string, lower: string, tagName: string): { attrs: string; body: string; index: number }[] {
  const out: { attrs: string; body: string; index: number }[] = [];
  const openNeedle = `<${tagName.toLowerCase()}`;
  const closeNeedle = `</${tagName.toLowerCase()}>`;
  let pos = 0;
  while (pos < xml.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start < 0) break;
    const afterName = start + openNeedle.length;
    if (afterName < xml.length && !/[\s/>]/.test(xml[afterName])) {
      pos = afterName;
      continue;
    }
    const gt = xml.indexOf('>', afterName);
    if (gt < 0) break;
    const selfClosing = gt > afterName && xml[gt - 1] === '/';
    const attrs = xml.slice(afterName, selfClosing ? gt - 1 : gt);
    if (selfClosing) {
      out.push({ attrs, body: '', index: start });
      pos = gt + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeNeedle, gt + 1);
    if (closeIdx < 0) break;
    out.push({ attrs, body: xml.slice(gt + 1, closeIdx), index: start });
    pos = closeIdx + closeNeedle.length;
  }
  return out;
}

function extractDefines(clean: string, lower: string, props: Readonly<Record<string, string>>, base?: readonly string[]): string[] {
  const defineSet = new Set<string>(base ?? []);
  for (const pg of scanXmlElements(clean, lower, 'PropertyGroup')) {
    if (/\bCondition\s*=/i.test(pg.attrs)) continue;
    for (const m of pg.body.matchAll(/<DefineConstants\b([^>]*)>([^<]*)<\/DefineConstants>/gi)) {
      if (/\bCondition\s*=/i.test(m[1])) continue;
      const expanded = expandProps(m[2], props) ?? m[2];
      for (const part of expanded.split(/[;,\s]+/)) {
        const sym = part.trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(sym)) defineSet.add(detach(sym));
      }
    }
  }
  return [...defineSet];
}

/** Parses `Directory.Build.props` and `Directory.Packages.props` for inherited MSBuild properties and Central Package Management versions. */
export function parseBuildProps(src: string): BuildProps {
  const clean = stripXmlComments(src);
  const lower = clean.toLowerCase();
  const properties: Record<string, string> = Object.create(null);
  for (const pg of scanXmlElements(clean, lower, 'PropertyGroup')) {
    if (/\bCondition\s*=/i.test(pg.attrs)) continue;
    for (const m of pg.body.matchAll(/<([A-Za-z_][A-Za-z0-9_]*)\b([^>]*)>([^<]*)<\/\1>/g)) {
      if (/\bCondition\s*=/i.test(m[2])) continue;
      const val = m[3].trim();
      if (val && val.length <= MAX_PROP_LEN) {
        const key = detach(m[1]);
        const safeVal = detach(val);
        properties[key] = safeVal;
        properties[key.toLowerCase()] = safeVal;
      }
    }
  }
  const packageVersions: Record<string, string> = Object.create(null);
  for (const { attrs } of findOpenTagAttrs(clean, lower, 'PackageVersion', 4000)) {
    const inc = /\bInclude\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    const ver = /\bVersion\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (inc && ver) {
      const resolved = expandProps(ver, properties) ?? ver;
      packageVersions[detach(inc.toLowerCase())] = detach(resolved);
    }
  }
  return {
    properties,
    packageVersions,
    defineConstants: extractDefines(clean, lower, properties),
  };
}

/** Merges multiple `BuildProps` from outermost ancestor directory to nearest directory. */
export function mergeBuildProps(layers: readonly BuildProps[]): BuildProps {
  const properties: Record<string, string> = Object.create(null);
  const packageVersions: Record<string, string> = Object.create(null);
  const defineSet = new Set<string>();
  for (const layer of layers) {
    Object.assign(properties, layer.properties);
    Object.assign(packageVersions, layer.packageVersions);
    for (const c of layer.defineConstants) defineSet.add(c);
  }
  return { properties, packageVersions, defineConstants: [...defineSet] };
}

export function parseCsProj(src: string, uri: string, fileName: string, inherited?: BuildProps): CsProjInfo {
  const clean = stripXmlComments(src);
  const lower = clean.toLowerCase();
  const starts = buildLineStarts(clean);
  const localProps = parseBuildProps(clean);
  const props: Record<string, string> = Object.assign(Object.create(null), inherited?.properties, localProps.properties);
  const pkgVersions: Record<string, string> = Object.assign(Object.create(null), inherited?.packageVersions, localProps.packageVersions);

  let sdk: string | undefined;
  for (const { attrs } of findOpenTagAttrs(clean, lower, 'Project', 4)) {
    const m = /\bSdk\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (m) { sdk = detach(m[1]); break; }
  }
  if (!sdk) {
    for (const { attrs } of findOpenTagAttrs(clean, lower, 'Sdk', 8)) {
      const m = /\bName\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (m) { sdk = detach(m[1]); break; }
    }
  }
  const tfmRaw = expandProps(firstTag(clean, 'TargetFramework') ?? inherited?.properties.targetframework, props);
  const tfmsRaw = expandProps(firstTag(clean, 'TargetFrameworks') ?? inherited?.properties.targetframeworks, props);
  const cleanTfm = (s: string | undefined): string | undefined => {
    const t = s?.trim();
    return t && !t.includes('$(') ? detach(t) : undefined;
  };
  const tfm = cleanTfm(tfmRaw);
  const targetFrameworks = tfmsRaw
    ? tfmsRaw.split(';').map((s) => s.trim()).filter((s) => Boolean(s) && !s.includes('$(')).map(detach)
    : tfm ? [tfm] : [];
  const langVersion = cleanTfm(expandProps(firstTag(clean, 'LangVersion') ?? inherited?.properties.langversion, props));
  const implicitRaw = expandProps(firstTag(clean, 'ImplicitUsings') ?? inherited?.properties.implicitusings, props);
  const implicitUsings = implicitRaw ? /^(?:enable|true)$/i.test(implicitRaw) : false;
  const nullable = cleanTfm(expandProps(firstTag(clean, 'Nullable') ?? inherited?.properties.nullable, props));
  const rootNamespace = cleanTfm(expandProps(firstTag(clean, 'RootNamespace') ?? inherited?.properties.rootnamespace, props));
  const assemblyName = cleanTfm(expandProps(firstTag(clean, 'AssemblyName') ?? inherited?.properties.assemblyname, props));
  const outputType = cleanTfm(expandProps(firstTag(clean, 'OutputType') ?? inherited?.properties.outputtype, props));
  const defineConstants = extractDefines(clean, lower, props, inherited?.defineConstants);

  const packages: PackageRef[] = [];
  for (const m of scanXmlElements(clean, lower, 'PackageReference')) {
    const attrs = m.attrs;
    const body = m.body;
    const inc = /\bInclude\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!inc) continue;
    const rawVer = /\bVersionOverride\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
      ?? /\bVersion\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
      ?? /<Version>([^<]+)<\/Version>/i.exec(body)?.[1]?.trim()
      ?? pkgVersions[inc.toLowerCase()];
    const ver = cleanTfm(expandProps(rawVer, props));
    packages.push({ name: detach(inc), version: detachOpt(ver), line: lineAt(starts, m.index) });
  }

  const projectRefs: ProjectRef[] = [];
  for (const { attrs, index } of findOpenTagAttrs(clean, lower, 'ProjectReference', 2000)) {
    const inc = /\bInclude\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (inc) {
      projectRefs.push({ include: detach(inc), line: lineAt(starts, index) });
    }
  }

  return {
    uri: detach(uri),
    name: detach(fileName.replace(/\.csproj$/i, '')),
    sdk,
    targetFramework: tfm ?? targetFrameworks[0],
    targetFrameworks,
    langVersion,
    implicitUsings,
    nullable,
    rootNamespace,
    assemblyName,
    outputType,
    defineConstants,
    packages,
    projectRefs,
  };
}

/** Parses classic `.sln` or modern `.slnx` files into referenced project paths. */
export function parseSolution(src: string, isSlnx = false): SlnProject[] {
  const out: SlnProject[] = [];
  if (isSlnx) {
    const clean = stripXmlComments(src);
    const lower = clean.toLowerCase();
    const starts = buildLineStarts(clean);
    for (const { attrs, index } of findOpenTagAttrs(clean, lower, 'Project', 2000)) {
      const p = /\bPath\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
      if (!p || !p.toLowerCase().endsWith('.csproj')) continue;
      const name = p.split(/[\\/]/).pop()?.replace(/\.csproj$/i, '') ?? p;
      out.push({ name: detach(name), path: detach(p), line: lineAt(starts, index) });
    }
    return out;
  }
  const starts = buildLineStarts(src);
  for (const m of src.matchAll(/^Project\("[^"]+"\)\s*=\s*"([^"]+)"\s*,\s*"([^"]+)"/gm)) {
    if (m[2].toLowerCase().endsWith('.csproj')) {
      out.push({ name: detach(m[1]), path: detach(m[2]), line: lineAt(starts, m.index ?? 0) });
    }
  }
  return out;
}

/** Infers the effective C# major version (8..14) from `LangVersion` or `TargetFramework`. */
export function inferCSharpVersion(langVersion?: string, tfm?: string): number | undefined {
  if (langVersion) {
    const lv = langVersion.trim().toLowerCase();
    if (lv === 'latest' || lv === 'latestmajor' || lv === 'latestminor' || lv === 'preview' || lv === 'default') return 14;
    const num = /^(\d+)(?:\.\d+)?$/.exec(lv);
    if (num) return Number(num[1]);
  }
  if (tfm) {
    const m = /^net(\d+)\.\d+/i.exec(tfm.trim());
    if (m) {
      const major = Number(m[1]);
      // .NET 6 -> C# 10, .NET 7 -> C# 11, .NET 8 -> C# 12, .NET 9 -> C# 13, .NET 10+ -> C# 14
      if (major >= 6) return Math.min(14, major + 4);
      if (major === 5) return 9;
    }
    if (/^netcoreapp3/i.test(tfm)) return 8;
    if (/^netstandard2\.1/i.test(tfm)) return 8;
  }
  return undefined;
}

/** Derives standard .NET preprocessor symbols (e.g. `NET9_0`, `NET8_0_OR_GREATER`, `NET`) for a TFM. */
export function definesForTfm(tfm?: string): Set<string> {
  const defs = new Set<string>(['DEBUG', 'TRACE']);
  if (!tfm) return defs;
  const clean = tfm.trim().toLowerCase();
  const net = /^net(\d+)\.(\d+)/.exec(clean);
  if (net) {
    const major = Number(net[1]);
    const minor = Number(net[2]);
    defs.add('NET');
    defs.add('NETCOREAPP');
    defs.add(`NET${major}_${minor}`);
    const maxVer = Math.min(major, MAX_TFM_MAJOR);
    for (let v = 5; v <= maxVer; v++) {
      defs.add(`NET${v}_0_OR_GREATER`);
    }
    const osMatch = /^net\d+\.\d+-([a-z]+)/.exec(clean);
    if (osMatch) {
      defs.add(osMatch[1].toUpperCase());
    }
    return defs;
  }
  const std = /^netstandard(\d+)\.(\d+)/.exec(clean);
  if (std) {
    defs.add('NETSTANDARD');
    defs.add(`NETSTANDARD${std[1]}_${std[2]}`);
    if (Number(std[1]) >= 2) defs.add('NETSTANDARD2_0_OR_GREATER');
    if (Number(std[1]) >= 2 && Number(std[2]) >= 1) defs.add('NETSTANDARD2_1_OR_GREATER');
    return defs;
  }
  const coreApp = /^netcoreapp(\d+)\.(\d+)/.exec(clean);
  if (coreApp) {
    defs.add('NETCOREAPP');
    defs.add(`NETCOREAPP${coreApp[1]}_${coreApp[2]}`);
    defs.add(`NETCOREAPP${coreApp[1]}_${coreApp[2]}_OR_GREATER`);
    if (Number(coreApp[1]) >= 3) defs.add('NETCOREAPP3_0_OR_GREATER');
    return defs;
  }
  const fx = /^net(\d{2,3})$/.exec(clean);
  if (fx) {
    defs.add('NETFRAMEWORK');
    defs.add(`NET${fx[1]}`);
    const fxOrder = ['45', '451', '452', '46', '461', '462', '47', '471', '472', '48', '481'];
    const idx = fxOrder.indexOf(fx[1]);
    if (idx >= 0) {
      for (let k = 0; k <= idx; k++) defs.add(`NET${fxOrder[k]}_OR_GREATER`);
    }
  }
  return defs;
}

/** Returns the default implicit global usings for a given .NET SDK. */
export function implicitGlobalUsings(sdk?: string): string[] {
  const base = [
    'System',
    'System.Collections.Generic',
    'System.IO',
    'System.Linq',
    'System.Net.Http',
    'System.Threading',
    'System.Threading.Tasks',
  ];
  if (sdk && /^Microsoft\.NET\.Sdk\.Web(?:\/|$)/i.test(sdk.trim())) {
    base.push(
      'Microsoft.AspNetCore.Builder',
      'Microsoft.AspNetCore.Hosting',
      'Microsoft.AspNetCore.Http',
      'Microsoft.AspNetCore.Routing',
      'Microsoft.Extensions.Configuration',
      'Microsoft.Extensions.DependencyInjection',
      'Microsoft.Extensions.Hosting',
      'Microsoft.Extensions.Logging',
    );
  }
  return base;
}

/** Returns true when the project references xUnit, NUnit, MSTest, or the .NET Test SDK. */
export function isTestProject(proj: CsProjInfo): boolean {
  return proj.packages.some((p) => /^(?:Microsoft\.NET\.Test\.Sdk|xunit|NUnit|MSTest\.TestFramework)/i.test(p.name));
}

/** Returns true when a `.csproj` produces an executable app (console, desktop, web, or worker). */
export function isRunnableProject(proj: CsProjInfo): boolean {
  if (isTestProject(proj)) return false;
  if (proj.outputType && /^(?:exe|winexe)$/i.test(proj.outputType)) return true;
  if (proj.sdk && /^Microsoft\.NET\.Sdk\.(?:Web|Worker|BlazorWebAssembly)$/i.test(proj.sdk)) return true;
  return false;
}

/** Parses the major version number from `dotnet --version` output (e.g. `10.0.100-preview.1` -> `10`). */
export function parseDotnetMajorVersion(versionOutput?: string): number | undefined {
  if (!versionOutput) return undefined;
  const m = /^(\d+)\./.exec(versionOutput.trim());
  return m ? Number(m[1]) : undefined;
}

/** Maps a `dotnet --version` string to a default TargetFramework moniker (e.g. `9.0.200` -> `net9.0`). */
export function defaultTfmForSdk(versionOutput?: string): string {
  const major = parseDotnetMajorVersion(versionOutput);
  if (major && major >= 6) return `net${major}.0`;
  return 'net8.0';
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Generates an ephemeral SDK-style `.csproj` to run a standalone `.cs` file on .NET 6/7/8/9
 * (or unsaved scratch buffers), translating `#:package Name@Ver` and `#:sdk ...` directives too.
 */
export function looseFileCsprojXml(filePath: string, tfm: string, sourceText = ''): string {
  let sdk = 'Microsoft.NET.Sdk';
  const packages: { name: string; version?: string }[] = [];
  for (const rawLine of sourceText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('#:')) {
      if (line && !line.startsWith('//')) break;
      continue;
    }
    const sdkMatch = /^#:sdk\s+([A-Za-z0-9_.-]+)$/i.exec(line);
    if (sdkMatch) {
      sdk = sdkMatch[1];
      continue;
    }
    const pkgMatch = /^#:package\s+([A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.*+-]+))?$/i.exec(line);
    if (pkgMatch) {
      packages.push({ name: pkgMatch[1], version: pkgMatch[2] });
    }
  }
  const pkgBlock = packages.length > 0
    ? `\n  <ItemGroup>\n${packages.map((p) => `    <PackageReference Include="${escapeXmlAttr(p.name)}" Version="${escapeXmlAttr(p.version ?? '*')}" />`).join('\n')}\n  </ItemGroup>`
    : '';
  return [
    `<Project Sdk="${escapeXmlAttr(sdk)}">`,
    '  <PropertyGroup>',
    '    <OutputType>Exe</OutputType>',
    `    <TargetFramework>${escapeXmlAttr(tfm)}</TargetFramework>`,
    '    <ImplicitUsings>enable</ImplicitUsings>',
    '    <Nullable>enable</Nullable>',
    '    <LangVersion>latest</LangVersion>',
    '    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>',
    '  </PropertyGroup>',
    '  <ItemGroup>',
    `    <Compile Include="${escapeXmlAttr(filePath)}" />`,
    '  </ItemGroup>' + pkgBlock,
    '</Project>',
    '',
  ].join('\n');
}

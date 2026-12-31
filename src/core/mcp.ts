/**
 * Pure, zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 protocol core,
 * tool/resource schemas, and loopback HTTP security validators.
 *
 * Supports MCP Streamable HTTP (`2025-03-26`, `2025-06-18`, `2025-11-25`, and `2026-07-28`),
 * tool annotations, JSON Schema `inputSchema`/`outputSchema`, `structuredContent`,
 * and live workspace resources.
 */
import { timingSafeEqual } from 'node:crypto';

export const SUPPORTED_MCP_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
] as const;

export const DEFAULT_MCP_VERSION = '2025-11-25';
export const MAX_MCP_BATCH_SIZE = 32;
export const MAX_MCP_BODY_BYTES = 1_048_576;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: readonly string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  items?: Record<string, unknown>;
  properties?: Record<string, unknown>;
}

export interface McpJsonSchema {
  type: 'object';
  properties: Record<string, JsonSchemaProperty | Record<string, unknown>>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface McpToolDefinition {
  name: McpToolName;
  title: string;
  description: string;
  inputSchema: McpJsonSchema;
  outputSchema: McpJsonSchema;
  annotations: McpToolAnnotations;
}

export interface McpResourceDefinition {
  uri: McpResourceUri;
  name: string;
  title: string;
  description: string;
  mimeType: 'application/json';
}

export type McpToolName =
  | 'csharp_workspace_overview'
  | 'csharp_search_symbols'
  | 'csharp_inspect_symbol'
  | 'csharp_find_references'
  | 'csharp_type_hierarchy'
  | 'csharp_document_outline'
  | 'csharp_get_diagnostics'
  | 'csharp_rename_symbol'
  | 'csharp_format_and_organize'
  | 'csharp_list_tests'
  | 'csharp_build_project'
  | 'csharp_run_tests';

export type McpResourceUri =
  | 'opencsharp://workspace/overview'
  | 'opencsharp://workspace/diagnostics'
  | 'opencsharp://workspace/tests';

export interface McpToolCallResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export type McpToolHandler = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>> | Record<string, unknown>;
export type McpToolHandlers = Record<McpToolName, McpToolHandler>;
export type McpResourceHandlers = Record<McpResourceUri, () => Promise<Record<string, unknown>> | Record<string, unknown>>;

export interface McpServerContext {
  version: string;
  tools: McpToolHandlers;
  resources: McpResourceHandlers;
}

const READ_ONLY_LOCAL: Omit<McpToolAnnotations, 'title'> = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SAFE_IDEMPOTENT_ACTION: Omit<McpToolAnnotations, 'title'> = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SAFE_MUTATION: Omit<McpToolAnnotations, 'title'> = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export const MCP_INSTRUCTIONS = [
  'OpenCSharp provides fast, live in-memory C# and .NET compiler-grade intelligence directly from VS Code, including unsaved editor buffers, .csproj graphs, bundled BCL stubs, NuGet XML docs, diagnostics, refactoring, build, and test execution.',
  'Prefer these semantic tools over raw text grep when navigating C# symbols, finding references or implementations, inspecting type hierarchies, checking live diagnostics after edits, refactoring/renaming symbols, or running .NET builds and tests.',
  'All line and column coordinates are 1-based. File paths may be workspace-relative or absolute paths inside an open workspace folder.',
].join(' ');

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'csharp_workspace_overview',
    title: 'Workspace & .NET Solution Overview',
    description: 'Get a complete snapshot of the C#/.NET workspace: folders, indexed workspace and stub counts, detected .NET SDKs, active/available TargetFrameworks, Startup Project, and every .csproj project with TFMs, C# LangVersion, Nullable, ImplicitUsings, DefineConstants, ProjectReferences, and NuGet PackageReferences.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        trusted: { type: 'boolean' },
        folders: { type: 'array' },
        index: { type: 'object' },
        activeTfm: { type: 'string' },
        availableTfms: { type: 'array' },
        startupProject: { type: 'string' },
        sdks: { type: 'array' },
        projects: { type: 'array' },
      },
      required: ['trusted', 'folders', 'index', 'availableTfms', 'sdks', 'projects'],
    },
    annotations: { title: 'Workspace & .NET Solution Overview', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_search_symbols',
    title: 'Search C# Symbols',
    description: 'Search indexed C# types, methods, properties, fields, events, enums, and namespaces by name or FQN substring. Defaults to workspace symbols; set includeStubs=true to search bundled .NET BCL and NuGet XML documentation stubs.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Symbol name or FQN substring to match (empty string lists top symbols).' },
        kind: {
          type: 'string',
          description: 'Optional symbol kind filter.',
          enum: ['namespace', 'class', 'record', 'struct', 'interface', 'enum', 'enumMember', 'delegate', 'constructor', 'method', 'property', 'field', 'const', 'event'],
        },
        includeStubs: { type: 'boolean', description: 'Include bundled .NET BCL and NuGet XML doc stubs (default false).', default: false },
        limit: { type: 'integer', description: 'Maximum results to return (default 50, max 200).', minimum: 1, maximum: 200, default: 50 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        totalReturned: { type: 'integer' },
        truncated: { type: 'boolean' },
        symbols: { type: 'array' },
      },
      required: ['totalReturned', 'truncated', 'symbols'],
    },
    annotations: { title: 'Search C# Symbols', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_inspect_symbol',
    title: 'Inspect C# Symbol & Members',
    description: 'Inspect a C# symbol at a 1-based {file, line, column} position or by {symbol} name/FQN. Returns declaration location, hover signature, XML documentation, base types/interfaces, and for types, all declared and inherited members across partial declarations.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Workspace-relative or absolute path to a .cs file (used with line and column).' },
        line: { type: 'integer', description: '1-based line number inside file.', minimum: 1 },
        column: { type: 'integer', description: '1-based column number inside file.', minimum: 1 },
        symbol: { type: 'string', description: 'Fully-qualified or short C# symbol name (for example "MyApp.OrderService" or "OrderService.CreateAsync").' },
        includeInherited: { type: 'boolean', description: 'Include inherited members when inspecting a type (default true).', default: true },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        found: { type: 'boolean' },
        symbol: { type: 'object' },
        hover: { type: 'string' },
        members: { type: 'array' },
        bases: { type: 'array' },
        overloads: { type: 'array' },
      },
      required: ['found'],
    },
    annotations: { title: 'Inspect C# Symbol & Members', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_find_references',
    title: 'Find Semantic C# References',
    description: 'Semantically find all references across the workspace (overload, override, interface, partial-type, and local-scope aware) for a symbol at 1-based {file, line, column} or by {symbol} name/FQN.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Workspace-relative or absolute path to a .cs file (used with line and column).' },
        line: { type: 'integer', description: '1-based line number inside file.', minimum: 1 },
        column: { type: 'integer', description: '1-based column number inside file.', minimum: 1 },
        symbol: { type: 'string', description: 'Fully-qualified or short C# symbol name when not passing file/line/column.' },
        includeDeclaration: { type: 'boolean', description: 'Include the declaration site in results (default true).', default: true },
        limit: { type: 'integer', description: 'Maximum references to return (default 100, max 500).', minimum: 1, maximum: 500, default: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        found: { type: 'boolean' },
        target: { type: 'string' },
        totalReturned: { type: 'integer' },
        truncated: { type: 'boolean' },
        references: { type: 'array' },
      },
      required: ['found', 'totalReturned', 'truncated', 'references'],
    },
    annotations: { title: 'Find Semantic C# References', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_type_hierarchy',
    title: 'C# Type Hierarchy & Implementations',
    description: 'Resolve direct supertypes (base classes and implemented interfaces across partial declarations) and all workspace subtypes/implementations for a C# type at 1-based {file, line, column} or by {symbol} name/FQN.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Workspace-relative or absolute path to a .cs file (used with line and column).' },
        line: { type: 'integer', description: '1-based line number inside file.', minimum: 1 },
        column: { type: 'integer', description: '1-based column number inside file.', minimum: 1 },
        symbol: { type: 'string', description: 'Fully-qualified or short C# type name.' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        found: { type: 'boolean' },
        type: { type: 'object' },
        supertypes: { type: 'array' },
        subtypes: { type: 'array' },
      },
      required: ['found', 'supertypes', 'subtypes'],
    },
    annotations: { title: 'C# Type Hierarchy & Implementations', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_document_outline',
    title: 'C# File Outline & Imports',
    description: 'Return the structured AST symbol tree (namespaces, types, constructors, methods, properties, fields, events with 1-based line ranges and signatures), using directives, and entry-point info for a .cs file, reading live unsaved editor buffers when open.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Workspace-relative or absolute path to a .cs file.' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        isOpen: { type: 'boolean' },
        isDirty: { type: 'boolean' },
        namespaces: { type: 'array' },
        usings: { type: 'array' },
        hasEntryPoint: { type: 'boolean' },
        symbols: { type: 'array' },
      },
      required: ['file', 'isOpen', 'isDirty', 'namespaces', 'usings', 'hasEntryPoint', 'symbols'],
    },
    annotations: { title: 'C# File Outline & Imports', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_get_diagnostics',
    title: 'Get Live C# Diagnostics',
    description: 'Evaluate live in-memory C# syntax, compile, language-version, and semantic diagnostics (including unsaved editor edits) for a specific .cs file or across open/workspace files, optionally including latest OpenCSharp Build (dotnet build) diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Optional workspace-relative or absolute path to a .cs file. Omit to inspect all open (or workspace-scoped) C# files.' },
        severity: {
          type: 'string',
          description: 'Filter by minimum severity (default "all").',
          enum: ['all', 'error', 'warning'],
          default: 'all',
        },
        includeBuild: { type: 'boolean', description: 'Include latest OpenCSharp Build (dotnet build) diagnostics (default true).', default: true },
        limit: { type: 'integer', description: 'Maximum diagnostics to return (default 100, max 500).', minimum: 1, maximum: 500, default: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        totalReturned: { type: 'integer' },
        truncated: { type: 'boolean' },
        errorCount: { type: 'integer' },
        warningCount: { type: 'integer' },
        diagnostics: { type: 'array' },
      },
      required: ['totalReturned', 'truncated', 'errorCount', 'warningCount', 'diagnostics'],
    },
    annotations: { title: 'Get Live C# Diagnostics', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_rename_symbol',
    title: 'Semantic C# Rename',
    description: 'Semantically rename a local variable, parameter, type, method, property, or field across the workspace from a 1-based {file, line, column} position. Refuses bundled stubs and invalid C# identifiers. Set dryRun=true to preview edits without modifying files.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Workspace-relative or absolute path to a .cs file.' },
        line: { type: 'integer', description: '1-based line number of the symbol.', minimum: 1 },
        column: { type: 'integer', description: '1-based column number of the symbol.', minimum: 1 },
        newName: { type: 'string', description: 'Valid C# identifier for the renamed symbol.' },
        dryRun: { type: 'boolean', description: 'Preview affected files and edits without applying them (default false).', default: false },
      },
      required: ['file', 'line', 'column', 'newName'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        applied: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        oldName: { type: 'string' },
        newName: { type: 'string' },
        fileCount: { type: 'integer' },
        editCount: { type: 'integer' },
        files: { type: 'array' },
      },
      required: ['applied', 'dryRun', 'oldName', 'newName', 'fileCount', 'editCount', 'files'],
    },
    annotations: { title: 'Semantic C# Rename', ...SAFE_MUTATION },
  },
  {
    name: 'csharp_format_and_organize',
    title: 'Format & Organize C# Usings',
    description: 'Organize using directives (System first, removing unused usings) and/or format a .cs file using OpenCSharp\'s deterministic token-verified formatter, honoring workspace brace and indentation settings.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Workspace-relative or absolute path to a .cs file.' },
        organizeUsings: { type: 'boolean', description: 'Sort usings and remove unused usings (default true).', default: true },
        format: { type: 'boolean', description: 'Format C# code according to workspace settings (default true).', default: true },
      },
      required: ['file'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        changed: { type: 'boolean' },
        usingsChanged: { type: 'boolean' },
        formatted: { type: 'boolean' },
      },
      required: ['file', 'changed', 'usingsChanged', 'formatted'],
    },
    annotations: { title: 'Format & Organize C# Usings', ...SAFE_IDEMPOTENT_ACTION },
  },
  {
    name: 'csharp_list_tests',
    title: 'List Discovered .NET Tests',
    description: 'List all discovered xUnit, NUnit, and MSTest tests across the workspace with class name, method name, framework, file, and 1-based line number.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Optional workspace-relative or absolute .cs file path to filter tests.' },
        filter: { type: 'string', description: 'Optional case-insensitive substring filter matched against test FQN/class/method.' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        totalCount: { type: 'integer' },
        tests: { type: 'array' },
      },
      required: ['totalCount', 'tests'],
    },
    annotations: { title: 'List Discovered .NET Tests', ...READ_ONLY_LOCAL },
  },
  {
    name: 'csharp_build_project',
    title: 'Run dotnet build',
    description: 'Save dirty C#/.csproj files and run dotnet build in a trusted workspace, returning structured MSBuild errors and warnings with file, line, column, code, severity, and message.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional workspace-relative or absolute path to a .csproj file or project directory.' },
        restore: { type: 'boolean', description: 'Run NuGet restore during build instead of --no-restore (default false).', default: false },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        succeeded: { type: 'boolean' },
        exitCode: { type: 'integer' },
        cwd: { type: 'string' },
        errorCount: { type: 'integer' },
        warningCount: { type: 'integer' },
        diagnostics: { type: 'array' },
        output: { type: 'string' },
      },
      required: ['succeeded', 'exitCode', 'cwd', 'errorCount', 'warningCount', 'diagnostics'],
    },
    annotations: { title: 'Run dotnet build', ...SAFE_IDEMPOTENT_ACTION },
  },
  {
    name: 'csharp_run_tests',
    title: 'Run dotnet test',
    description: 'Save dirty C#/.csproj files and run dotnet test in a trusted workspace with TRX result parsing, returning structured pass/fail/skip counts and per-test failure details and stack traces.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional workspace-relative or absolute path to a test .csproj file or directory.' },
        filter: { type: 'string', description: 'Optional test name or FQN filter (for example "GreeterTests" or "Namespace.Class.Method").' },
        noBuild: { type: 'boolean', description: 'Skip building before running tests (default false).', default: false },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        succeeded: { type: 'boolean' },
        exitCode: { type: 'integer' },
        cwd: { type: 'string' },
        passed: { type: 'integer' },
        failed: { type: 'integer' },
        skipped: { type: 'integer' },
        total: { type: 'integer' },
        results: { type: 'array' },
        buildDiagnostics: { type: 'array' },
        output: { type: 'string' },
      },
      required: ['succeeded', 'exitCode', 'cwd', 'passed', 'failed', 'skipped', 'total', 'results'],
    },
    annotations: { title: 'Run dotnet test', ...SAFE_IDEMPOTENT_ACTION },
  },
];

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: 'opencsharp://workspace/overview',
    name: 'workspace-overview',
    title: 'OpenCSharp Workspace Overview',
    description: 'Live JSON summary of open workspace folders, .NET SDKs, TargetFrameworks, Startup Project, index counts, and .csproj metadata.',
    mimeType: 'application/json',
  },
  {
    uri: 'opencsharp://workspace/diagnostics',
    name: 'workspace-diagnostics',
    title: 'OpenCSharp Live Diagnostics',
    description: 'Live JSON snapshot of current syntax, compile, language-version, semantic, and build diagnostics.',
    mimeType: 'application/json',
  },
  {
    uri: 'opencsharp://workspace/tests',
    name: 'workspace-tests',
    title: 'OpenCSharp Discovered Tests',
    description: 'Live JSON list of discovered xUnit, NUnit, and MSTest test methods across the workspace.',
    mimeType: 'application/json',
  },
];

const TOOL_BY_NAME = new Map<string, McpToolDefinition>(MCP_TOOLS.map((t) => [t.name, t]));
const RESOURCE_BY_URI = new Map<string, McpResourceDefinition>(MCP_RESOURCES.map((r) => [r.uri, r]));

export function negotiateProtocolVersion(requested?: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_MCP_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return DEFAULT_MCP_VERSION;
}

/** Validates basic JSON Schema argument constraints before invoking a tool handler. */
export function validateToolArguments(
  def: McpToolDefinition,
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
    return { ok: false, error: 'Tool arguments must be a JSON object.' };
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  const props = def.inputSchema.properties;

  if (def.inputSchema.additionalProperties === false) {
    for (const k of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) {
        return { ok: false, error: `Unknown argument '${k}' for tool '${def.name}'.` };
      }
    }
  }
  for (const req of def.inputSchema.required ?? []) {
    if (args[req] === undefined || args[req] === null) {
      return { ok: false, error: `Missing required argument '${req}' for tool '${def.name}'.` };
    }
  }
  const cleanArgs = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
    const schema = props[k] as JsonSchemaProperty | undefined;
    if (!schema) continue;
    if (schema.type === 'string') {
      if (typeof v !== 'string') return { ok: false, error: `Argument '${k}' must be a string.` };
      if (schema.enum && !schema.enum.includes(v)) {
        return { ok: false, error: `Argument '${k}' must be one of: ${schema.enum.join(', ')}.` };
      }
    } else if (schema.type === 'boolean') {
      if (typeof v !== 'boolean') return { ok: false, error: `Argument '${k}' must be a boolean.` };
    } else if (schema.type === 'integer' || schema.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (schema.type === 'integer' && !Number.isInteger(v))) {
        return { ok: false, error: `Argument '${k}' must be a${schema.type === 'integer' ? 'n integer' : ' number'}.` };
      }
      if (schema.minimum !== undefined && v < schema.minimum) {
        return { ok: false, error: `Argument '${k}' must be >= ${schema.minimum}.` };
      }
      if (schema.maximum !== undefined && v > schema.maximum) {
        return { ok: false, error: `Argument '${k}' must be <= ${schema.maximum}.` };
      }
    }
    cleanArgs[k] = v;
  }
  return { ok: true, args: cleanArgs };
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return data !== undefined
    ? { jsonrpc: '2.0', id, error: { code, message, data } }
    : { jsonrpc: '2.0', id, error: { code, message } };
}

function rpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

async function handleSingleMessage(
  raw: unknown,
  ctx: McpServerContext,
  signal?: AbortSignal,
): Promise<JsonRpcResponse | null> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const msg = raw as Record<string, unknown>;
  const hasId = 'id' in msg && msg.id !== undefined;
  const id = hasId && (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null) ? msg.id : null;
  if (msg.jsonrpc !== '2.0') {
    return hasId ? rpcError(id, -32600, 'Invalid Request') : null;
  }
  if (typeof msg.method !== 'string') {
    // Client JSON-RPC responses (`id` + `result` or `error`) are acknowledged with HTTP 202 Accepted
    if (hasId && ('result' in msg || 'error' in msg)) {
      return null;
    }
    return hasId ? rpcError(id, -32600, 'Invalid Request') : null;
  }

  const method = msg.method;
  const params = (typeof msg.params === 'object' && msg.params !== null && !Array.isArray(msg.params))
    ? (msg.params as Record<string, unknown>)
    : {};

  // Notifications carry no `id` and expect no JSON-RPC response (HTTP 202 Accepted)
  if (!hasId) {
    return null;
  }

  switch (method) {
    case 'initialize': {
      const protocolVersion = negotiateProtocolVersion(params.protocolVersion);
      return rpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: {
          name: 'opencsharp',
          title: 'OpenCSharp C# & .NET',
          version: ctx.version,
        },
        instructions: MCP_INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: MCP_TOOLS });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const def = TOOL_BY_NAME.get(name);
      if (!def) {
        return rpcError(id, -32602, `Unknown tool: ${name}`);
      }
      const checked = validateToolArguments(def, params.arguments);
      if (!checked.ok) {
        const errResult: McpToolCallResult = {
          isError: true,
          content: [{ type: 'text', text: checked.error }],
        };
        return rpcResult(id, errResult);
      }
      try {
        const structured = await ctx.tools[def.name](checked.args, signal);
        const text = JSON.stringify(structured, null, 2);
        const callResult: McpToolCallResult = {
          content: [{ type: 'text', text }],
          structuredContent: structured,
        };
        return rpcResult(id, callResult);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errResult: McpToolCallResult = {
          isError: true,
          content: [{ type: 'text', text: message }],
        };
        return rpcResult(id, errResult);
      }
    }
    case 'resources/list':
      return rpcResult(id, { resources: MCP_RESOURCES });
    case 'resources/templates/list':
      return rpcResult(id, { resourceTemplates: [] });
    case 'resources/read': {
      const uri = typeof params.uri === 'string' ? params.uri : '';
      const resDef = RESOURCE_BY_URI.get(uri);
      if (!resDef) {
        return rpcError(id, -32002, `Resource not found: ${uri}`);
      }
      try {
        const payload = await ctx.resources[resDef.uri]();
        return rpcResult(id, {
          contents: [
            {
              uri: resDef.uri,
              mimeType: resDef.mimeType,
              text: JSON.stringify(payload, null, 2),
            },
          ],
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return rpcError(id, -32603, message);
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * Dispatches an incoming MCP JSON-RPC payload (single message or batch).
 * Returns `null` when only notifications were sent (HTTP 202 Accepted).
 */
export async function handleMcpPayload(
  payload: unknown,
  ctx: McpServerContext,
  signal?: AbortSignal,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    if (payload.length === 0 || payload.length > MAX_MCP_BATCH_SIZE) {
      return rpcError(null, -32600, `Invalid batch size (1..${MAX_MCP_BATCH_SIZE} allowed).`);
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      if (signal?.aborted) break;
      const res = await handleSingleMessage(item, ctx, signal);
      if (res !== null) responses.push(res);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleSingleMessage(payload, ctx, signal);
}

/** Constant-time bearer token verification for the loopback MCP HTTP endpoint. */
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const provided = Buffer.from(authHeader.slice(prefix.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

export interface LoopbackValidationResult {
  ok: boolean;
  status: number;
  allow?: string;
  wwwAuthenticate?: string;
  error?: string;
}

/**
 * Enforces strict loopback security on the in-process Streamable HTTP MCP server:
 * Host pinning against DNS rebinding, Origin rejection against CSRF/browser fetches,
 * constant-time Bearer auth, route check (`/mcp`), and stateless Streamable HTTP methods.
 */
export function validateLoopbackHttpRequest(req: {
  method?: string;
  url?: string;
  host?: string;
  origin?: string;
  authorization?: string;
  contentType?: string;
  boundPort: number;
  expectedToken: string;
}): LoopbackValidationResult {
  const expectedHost = `127.0.0.1:${req.boundPort}`;
  if (req.host !== expectedHost) {
    return { ok: false, status: 403, error: 'Forbidden host header.' };
  }
  if (req.origin !== undefined) {
    return { ok: false, status: 403, error: 'Cross-origin browser requests are not allowed.' };
  }
  if (!verifyBearerToken(req.authorization, req.expectedToken)) {
    return { ok: false, status: 401, wwwAuthenticate: 'Bearer', error: 'Unauthorized.' };
  }
  const path = (req.url ?? '').split('?')[0];
  if (path !== '/mcp') {
    return { ok: false, status: 404, error: 'Not Found.' };
  }
  if (req.method !== 'POST') {
    return { ok: false, status: 405, allow: 'POST', error: 'Method Not Allowed. Use POST for stateless Streamable HTTP.' };
  }
  if (!req.contentType || !req.contentType.toLowerCase().includes('application/json')) {
    return { ok: false, status: 415, error: 'Content-Type must be application/json.' };
  }
  return { ok: true, status: 200 };
}

/**
 * Validates a `dotnet test` test-name filter string, blocking filter-expression
 * operators (`|`, `&`, `~`, `=`, `!`, parentheses), leading flags (`-`), quotes,
 * control characters, and oversized strings.
 */
export function sanitizeDotnetTestFilter(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith('-')) return undefined;
  if (!/^[A-Za-z0-9_.\-+<>` ]+$/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Verifies that a resolved filesystem path falls strictly inside one of the workspace roots.
 * Prevents path traversal (`..`) and sibling-prefix bypass (`/repo2` matching `/repo`).
 */
export function isPathInsideRoots(
  candidatePath: string,
  rootPaths: readonly string[],
  caseInsensitive = process.platform === 'win32',
): boolean {
  const norm = (p: string): string => {
    const unified = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return caseInsensitive ? unified.toLowerCase() : unified;
  };
  const target = norm(candidatePath);
  if (!target) return false;
  for (const root of rootPaths) {
    const base = norm(root);
    if (!base) continue;
    if (target === base || target.startsWith(`${base}/`)) return true;
  }
  return false;
}

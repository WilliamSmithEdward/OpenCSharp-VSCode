import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MCP_VERSION,
  handleMcpPayload,
  isPathInsideRoots,
  MAX_MCP_BATCH_SIZE,
  MCP_RESOURCES,
  MCP_TOOLS,
  negotiateProtocolVersion,
  sanitizeDotnetTestFilter,
  SUPPORTED_MCP_VERSIONS,
  validateLoopbackHttpRequest,
  validateToolArguments,
  verifyBearerToken,
  type JsonRpcResponse,
  type McpResourceHandlers,
  type McpServerContext,
  type McpToolCallResult,
  type McpToolHandlers,
} from './mcp';

function makeTestContext(): McpServerContext {
  const noopTool = () => ({ ok: true });
  const tools: McpToolHandlers = {
    csharp_workspace_overview: () => ({ trusted: true, folders: [], index: {}, availableTfms: [], sdks: [], projects: [] }),
    csharp_search_symbols: (args) => ({ totalReturned: 1, truncated: false, symbols: [{ name: args.query }] }),
    csharp_inspect_symbol: () => ({ found: true }),
    csharp_find_references: () => ({ found: true, totalReturned: 0, truncated: false, references: [] }),
    csharp_type_hierarchy: () => ({ found: true, supertypes: [], subtypes: [] }),
    csharp_document_outline: (args) => ({ file: args.file, isOpen: false, isDirty: false, namespaces: [], usings: [], hasEntryPoint: false, symbols: [] }),
    csharp_get_diagnostics: () => ({ totalReturned: 0, truncated: false, errorCount: 0, warningCount: 0, diagnostics: [] }),
    csharp_rename_symbol: () => { throw new Error('Simulated rename rejection'); },
    csharp_format_and_organize: noopTool,
    csharp_list_tests: () => ({ totalCount: 0, tests: [] }),
    csharp_build_project: noopTool,
    csharp_run_tests: noopTool,
  };
  const resources: McpResourceHandlers = {
    'opencsharp://workspace/overview': () => ({ trusted: true }),
    'opencsharp://workspace/diagnostics': () => ({ errorCount: 0 }),
    'opencsharp://workspace/tests': () => ({ totalCount: 0 }),
  };
  return { version: '1.0.4', tools, resources };
}

describe('MCP protocol core and security validators', () => {
  it('negotiates supported protocol versions and falls back safely', () => {
    for (const v of SUPPORTED_MCP_VERSIONS) {
      expect(negotiateProtocolVersion(v)).toBe(v);
    }
    expect(negotiateProtocolVersion('2020-01-01')).toBe(DEFAULT_MCP_VERSION);
    expect(negotiateProtocolVersion(undefined)).toBe(DEFAULT_MCP_VERSION);
  });

  it('handles initialize, notifications, ping, tools/list, tools/call, and resources', async () => {
    const ctx = makeTestContext();

    const init = await handleMcpPayload({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    }, ctx) as JsonRpcResponse;
    expect(init.id).toBe(1);
    expect((init.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('opencsharp');

    // Notifications produce null so the HTTP server responds 202 Accepted
    const notif = await handleMcpPayload({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx);
    expect(notif).toBeNull();

    const ping = await handleMcpPayload({ jsonrpc: '2.0', id: 'p1', method: 'ping' }, ctx) as JsonRpcResponse;
    expect(ping.result).toEqual({});

    const list = await handleMcpPayload({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx) as JsonRpcResponse;
    const listedTools = (list.result as { tools: typeof MCP_TOOLS }).tools;
    expect(listedTools.length).toBe(12);
    for (const t of listedTools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.outputSchema.type).toBe('object');
      expect(typeof t.annotations.readOnlyHint).toBe('boolean');
    }

    const callOk = await handleMcpPayload({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'csharp_search_symbols', arguments: { query: 'Greeter', limit: 10 } },
    }, ctx) as JsonRpcResponse;
    const res = callOk.result as McpToolCallResult;
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ totalReturned: 1, truncated: false, symbols: [{ name: 'Greeter' }] });
    expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);

    // Handler errors surface as MCP tool errors (`isError: true`), not uncaught exceptions
    const callErr = await handleMcpPayload({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'csharp_rename_symbol', arguments: { file: 'A.cs', line: 1, column: 1, newName: 'Foo' } },
    }, ctx) as JsonRpcResponse;
    expect((callErr.result as McpToolCallResult).isError).toBe(true);
    expect((callErr.result as McpToolCallResult).content[0].text).toContain('Simulated rename rejection');

    // Unknown tool and unknown method return proper JSON-RPC errors
    const unknownTool = await handleMcpPayload({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    }, ctx) as JsonRpcResponse;
    expect(unknownTool.error?.code).toBe(-32602);

    const unknownMethod = await handleMcpPayload({ jsonrpc: '2.0', id: 6, method: 'bogus/method' }, ctx) as JsonRpcResponse;
    expect(unknownMethod.error?.code).toBe(-32601);

    // Resources list and read
    const resList = await handleMcpPayload({ jsonrpc: '2.0', id: 7, method: 'resources/list' }, ctx) as JsonRpcResponse;
    expect((resList.result as { resources: typeof MCP_RESOURCES }).resources.length).toBe(3);

    const resRead = await handleMcpPayload({
      jsonrpc: '2.0',
      id: 8,
      method: 'resources/read',
      params: { uri: 'opencsharp://workspace/overview' },
    }, ctx) as JsonRpcResponse;
    const contents = (resRead.result as { contents: { uri: string; text: string }[] }).contents;
    expect(contents[0].uri).toBe('opencsharp://workspace/overview');
    expect(JSON.parse(contents[0].text)).toEqual({ trusted: true });

    const resMissing = await handleMcpPayload({
      jsonrpc: '2.0',
      id: 9,
      method: 'resources/read',
      params: { uri: 'opencsharp://workspace/nope' },
    }, ctx) as JsonRpcResponse;
    expect(resMissing.error?.code).toBe(-32002);
  });

  it('validates tool arguments and caps JSON-RPC batch sizes', async () => {
    const searchDef = MCP_TOOLS.find((t) => t.name === 'csharp_search_symbols')!;
    expect(validateToolArguments(searchDef, {}).ok).toBe(false);
    expect(validateToolArguments(searchDef, { query: 'Foo', extra: 1 }).ok).toBe(false);
    expect(validateToolArguments(searchDef, { query: 'Foo', toString: 'x' }).ok).toBe(false);
    expect(validateToolArguments(searchDef, { query: 'Foo', constructor: 'x' }).ok).toBe(false);
    expect(validateToolArguments(searchDef, { query: 'Foo', kind: 'bogus' }).ok).toBe(false);
    expect(validateToolArguments(searchDef, { query: 'Foo', limit: 9999 }).ok).toBe(false);
    expect(validateToolArguments(searchDef, { query: 'Foo', limit: 1.5 }).ok).toBe(false);
    expect(validateToolArguments(searchDef, { query: 'Foo', kind: 'class', limit: 25 }).ok).toBe(true);

    const ctx = makeTestContext();
    const batch = await handleMcpPayload([
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 10, method: 'ping' },
    ], ctx) as JsonRpcResponse[];
    expect(batch).toEqual([{ jsonrpc: '2.0', id: 10, result: {} }]);

    const clientResultResp = await handleMcpPayload({ jsonrpc: '2.0', id: 99, result: {} }, ctx);
    expect(clientResultResp).toBeNull();
    const clientErrorResp = await handleMcpPayload({ jsonrpc: '2.0', id: 100, error: { code: -32000, message: 'err' } }, ctx);
    expect(clientErrorResp).toBeNull();

    const tooBig = await handleMcpPayload(
      Array.from({ length: MAX_MCP_BATCH_SIZE + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })),
      ctx,
    ) as JsonRpcResponse;
    expect(tooBig.error?.code).toBe(-32600);
  });

  it('enforces loopback Host pinning, Origin rejection, Bearer auth, and path confinement', () => {
    const token = 'a'.repeat(64);
    expect(verifyBearerToken(`Bearer ${token}`, token)).toBe(true);
    expect(verifyBearerToken(`Bearer ${'b'.repeat(64)}`, token)).toBe(false);
    expect(verifyBearerToken(`Basic ${token}`, token)).toBe(false);
    expect(verifyBearerToken(undefined, token)).toBe(false);

    const base = {
      method: 'POST',
      url: '/mcp',
      host: '127.0.0.1:43210',
      authorization: `Bearer ${token}`,
      contentType: 'application/json',
      boundPort: 43210,
      expectedToken: token,
    };
    expect(validateLoopbackHttpRequest(base)).toEqual({ ok: true, status: 200 });
    expect(validateLoopbackHttpRequest({ ...base, host: 'evil.example:43210' }).status).toBe(403);
    expect(validateLoopbackHttpRequest({ ...base, origin: 'https://evil.example' }).status).toBe(403);
    expect(validateLoopbackHttpRequest({ ...base, authorization: undefined }).status).toBe(401);
    expect(validateLoopbackHttpRequest({ ...base, url: '/other' }).status).toBe(404);
    expect(validateLoopbackHttpRequest({ ...base, method: 'GET' })).toMatchObject({ ok: false, status: 405, allow: 'POST' });
    expect(validateLoopbackHttpRequest({ ...base, method: 'DELETE' })).toMatchObject({ ok: false, status: 405, allow: 'POST' });
    expect(validateLoopbackHttpRequest({ ...base, contentType: 'text/plain' }).status).toBe(415);
    expect(validateLoopbackHttpRequest({ ...base, contentType: undefined }).status).toBe(415);

    expect(isPathInsideRoots('/work/app/Program.cs', ['/work/app'], false)).toBe(true);
    expect(isPathInsideRoots('/work/app', ['/work/app'], false)).toBe(true);
    expect(isPathInsideRoots('/work/app2/Program.cs', ['/work/app'], false)).toBe(false);
    expect(isPathInsideRoots('/etc/passwd', ['/work/app'], false)).toBe(false);
    expect(isPathInsideRoots('F:\\Repo\\Src\\Foo.cs', ['f:/repo'], true)).toBe(true);
    expect(isPathInsideRoots('F:\\Repo2\\Foo.cs', ['f:/repo'], true)).toBe(false);

    // Test filter sanitizer blocks operators, flags, quotes, newlines, and huge inputs
    expect(sanitizeDotnetTestFilter('SampleApp.Tests.GreeterTests.FormatGreeting_Works')).toBe('SampleApp.Tests.GreeterTests.FormatGreeting_Works');
    expect(sanitizeDotnetTestFilter('  GreeterTests  ')).toBe('GreeterTests');
    expect(sanitizeDotnetTestFilter('')).toBeUndefined();
    expect(sanitizeDotnetTestFilter('--blame')).toBeUndefined();
    expect(sanitizeDotnetTestFilter('Foo|DisplayName~Bar')).toBeUndefined();
    expect(sanitizeDotnetTestFilter('Foo&Bar')).toBeUndefined();
    expect(sanitizeDotnetTestFilter('Foo~Bar')).toBeUndefined();
    expect(sanitizeDotnetTestFilter('Foo\nBar')).toBeUndefined();
    expect(sanitizeDotnetTestFilter('A'.repeat(300))).toBeUndefined();
  });
});

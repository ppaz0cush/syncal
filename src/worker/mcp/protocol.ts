/**
 * The Model Context Protocol over HTTP, without sessions: every request is answered with one JSON document. Apps speak
 * either the "modern" protocol, which describes itself in every request, or a "legacy" one, which starts with
 * `initialize`. Both only offer tools here.
 */
import { version as appVersion } from '../../../package.json';
import type { McpCall, McpServerDefinition, McpTool, McpToolResult } from '../platform/definitions';
import { AppError, logUnexpected } from '../platform/errors';
import { BodyTooLarge, readBody } from './http';
import { validate } from './validate';

const MODERN_VERSIONS = ['2026-07-28'];
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
const FIRST_MODERN = '2026-07-28';

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
const META_CLIENT_CAPS = 'io.modelcontextprotocol/clientCapabilities';

/** One app at one server. */
export interface McpConnection {
  server: McpServerDefinition;
  /** The user allowed the app to change things. */
  mayWrite: boolean;
  call: McpCall;
}

const serverInfo = ({ server }: McpConnection) => ({
  name: `syncal-${server.id}`,
  title: server.name,
  version: appVersion,
});

const describeTool = ({ name, title, description, inputSchema, annotations }: McpTool<never>) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: { title, ...annotations },
});

const toolLists = new WeakMap<McpServerDefinition, { read: object[]; all: object[] }>();

function listTools({ server, mayWrite }: McpConnection): object[] {
  let lists = toolLists.get(server);
  if (!lists) {
    lists = {
      read: server.tools.filter(({ write }) => !write).map(describeTool),
      all: server.tools.map(describeTool),
    };
    toolLists.set(server, lists);
  }
  return mayWrite ? lists.all : lists.read;
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: any;
  result?: unknown;
  error?: unknown;
}

type Era = 'modern' | 'legacy';

interface Outcome {
  status: number;
  body?: unknown;
}

const isId = (id: unknown): id is string | number =>
  typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: '2.0',
    id: isId(id) ? id : null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function jsonResponse(status: number, body: unknown, era?: Era, version?: string): Response {
  const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  if (era === 'modern' && version) h.set('MCP-Protocol-Version', version);
  return new Response(JSON.stringify(body), { status, headers: h });
}

/** Decodes an `Mcp-Name` / `Mcp-Param-*` header value (plain or `=?base64?…?=`). */
function decodeHeaderValue(v: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!m) return v;
  try {
    const bin = atob(m[1]!);
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Answers a POST of an app whose token was checked. */
export async function handleMessage(request: Request, connection: McpConnection): Promise<Response> {
  let raw: string;
  try {
    raw = await readBody(request, 1_048_576);
  } catch (error) {
    if (!(error instanceof BodyTooLarge)) throw error;
    return jsonResponse(413, rpcError(null, -32600, error.message));
  }
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return jsonResponse(400, rpcError(null, -32700, 'Parse error'));
  }

  if (Array.isArray(msg)) {
    // JSON-RPC batches exist only in protocol 2025-03-26.
    if (msg.length === 0) return jsonResponse(400, rpcError(null, -32600, 'Empty batch'));
    if (msg.some((m) => m && typeof m === 'object' && (m as JsonRpcMessage).params?._meta?.[META_VERSION])) {
      return jsonResponse(400, rpcError(null, -32600, 'Batching is not supported by this protocol version'));
    }
    const responses: unknown[] = [];
    for (const m of msg.slice(0, 20)) {
      const out = await handleLegacy(m as JsonRpcMessage, connection);
      if (out.body !== undefined) responses.push(out.body);
    }
    return responses.length ? jsonResponse(200, responses) : new Response(null, { status: 202 });
  }
  if (!msg || typeof msg !== 'object') return jsonResponse(400, rpcError(null, -32600, 'Invalid Request'));
  const m = msg as JsonRpcMessage;

  const metaVersion = m.params?._meta?.[META_VERSION];
  const headerVersion = request.headers.get('MCP-Protocol-Version');
  // Modern (2026-07-28+) requests carry per-request _meta and/or a modern MCP-Protocol-Version header;
  // legacy clients open with `initialize` and send neither.
  const modern = typeof metaVersion === 'string' || (headerVersion !== null && headerVersion >= FIRST_MODERN);

  if (modern) {
    const out = await handleModern(m, request, connection);
    return out.body === undefined
      ? new Response(null, { status: out.status })
      : jsonResponse(out.status, out.body, 'modern', String(metaVersion ?? ''));
  }
  if (headerVersion !== null && m.method !== 'initialize' && !LEGACY_VERSIONS.includes(headerVersion)) {
    return jsonResponse(
      400,
      rpcError(m.id, -32600, `Unsupported MCP-Protocol-Version: ${headerVersion}`, {
        supported: SUPPORTED_VERSIONS,
        requested: headerVersion,
      }),
    );
  }
  const out = await handleLegacy(m, connection);
  return out.body === undefined ? new Response(null, { status: out.status }) : jsonResponse(out.status, out.body);
}

function shapeError(m: JsonRpcMessage): Outcome | null {
  if (m.jsonrpc !== '2.0')
    return { status: 400, body: rpcError(m.id, -32600, 'Invalid Request: jsonrpc must be "2.0"') };
  if (m.method === undefined) {
    // A JSON-RPC response from the client; this server never sends requests, so just accept it.
    if ('result' in m || 'error' in m) return { status: 202 };
    return { status: 400, body: rpcError(m.id, -32600, 'Invalid Request') };
  }
  if (typeof m.method !== 'string')
    return { status: 400, body: rpcError(m.id, -32600, 'Invalid Request: method must be a string') };
  if (m.params !== undefined && (typeof m.params !== 'object' || m.params === null)) {
    return { status: 400, body: rpcError(m.id, -32602, 'Invalid params') };
  }
  if (m.id !== undefined && !isId(m.id))
    return { status: 400, body: rpcError(null, -32600, 'Invalid Request: bad id') };
  return null;
}

async function handleLegacy(m: JsonRpcMessage, connection: McpConnection): Promise<Outcome> {
  if (!m || typeof m !== 'object') return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
  const bad = shapeError(m);
  if (bad) return bad;
  if (m.id === undefined) return { status: 202 }; // notification (e.g. notifications/initialized)
  switch (m.method) {
    case 'initialize': {
      const requested = m.params?.protocolVersion;
      const version =
        typeof requested === 'string' && LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
      return {
        status: 200,
        body: rpcResult(m.id, {
          protocolVersion: version,
          capabilities: {
            tools: { listChanged: false },
            prompts: { listChanged: false },
            resources: { listChanged: false, subscribe: false },
          },
          serverInfo: serverInfo(connection),
          instructions: connection.server.instructions,
        }),
      };
    }
    case 'ping':
      return { status: 200, body: rpcResult(m.id, {}) };
    case 'tools/list':
      return { status: 200, body: rpcResult(m.id, { tools: listTools(connection) }) };
    case 'tools/call': {
      const out = await callTool(m.params, connection);
      return {
        status: 200,
        body: 'error' in out ? rpcError(m.id, out.error.code, out.error.message) : rpcResult(m.id, out.result),
      };
    }
    case 'prompts/list':
    case 'resources/list':
    case 'resources/templates/list':
      return { status: 200, body: rpcResult(m.id, EMPTY_LISTS[m.method]) };
    case 'prompts/get':
      return { status: 200, body: rpcError(m.id, -32602, `Unknown prompt: ${String(m.params?.name ?? '')}`) };
    case 'resources/read':
      return { status: 200, body: rpcError(m.id, -32002, 'Resource not found', { uri: m.params?.uri }) };
    default:
      return { status: 200, body: rpcError(m.id, -32601, `Method not found: ${m.method}`) };
  }
}

async function handleModern(m: JsonRpcMessage, req: Request, connection: McpConnection): Promise<Outcome> {
  const bad = shapeError(m);
  if (bad) return bad;
  // 2026-07-28 defines no client notifications over HTTP; accept and ignore any.
  if (m.id === undefined) return { status: 202 };
  const reqMeta = m.params?._meta;
  if (!reqMeta || typeof reqMeta !== 'object' || Array.isArray(reqMeta)) {
    return {
      status: 400,
      body: rpcError(
        m.id,
        -32602,
        'Invalid params: _meta with io.modelcontextprotocol/protocolVersion and clientCapabilities is required',
      ),
    };
  }
  const metaVersion = reqMeta[META_VERSION];
  if (typeof metaVersion !== 'string' || !metaVersion) {
    return { status: 400, body: rpcError(m.id, -32602, `Invalid params: _meta.${META_VERSION} is required`) };
  }
  const caps = reqMeta[META_CLIENT_CAPS];
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    return { status: 400, body: rpcError(m.id, -32602, `Invalid params: _meta.${META_CLIENT_CAPS} is required`) };
  }
  const headerVersion = req.headers.get('MCP-Protocol-Version');
  if (!headerVersion)
    return { status: 400, body: rpcError(m.id, -32020, 'Header mismatch: MCP-Protocol-Version header is required') };
  if (headerVersion !== metaVersion) {
    return {
      status: 400,
      body: rpcError(
        m.id,
        -32020,
        `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match _meta protocolVersion '${String(metaVersion ?? '')}'`,
      ),
    };
  }
  {
    const methodHeader = req.headers.get('Mcp-Method');
    if (methodHeader === null)
      return { status: 400, body: rpcError(m.id, -32020, 'Header mismatch: Mcp-Method header is required') };
    if (methodHeader !== m.method)
      return {
        status: 400,
        body: rpcError(
          m.id,
          -32020,
          `Header mismatch: Mcp-Method '${methodHeader}' does not match '${String(m.method)}'`,
        ),
      };
    if (m.method === 'tools/call' || m.method === 'resources/read' || m.method === 'prompts/get') {
      const nameHeader = req.headers.get('Mcp-Name');
      const bodyName = m.method === 'resources/read' ? m.params?.uri : m.params?.name;
      if (nameHeader === null)
        return { status: 400, body: rpcError(m.id, -32020, 'Header mismatch: Mcp-Name header is required') };
      const decoded = decodeHeaderValue(nameHeader);
      if (decoded === null || decoded !== bodyName) {
        return {
          status: 400,
          body: rpcError(m.id, -32020, `Header mismatch: Mcp-Name does not match the request body`),
        };
      }
    }
  }
  if (!MODERN_VERSIONS.includes(String(metaVersion))) {
    return {
      status: 400,
      body: rpcError(m.id, -32022, 'Unsupported protocol version', {
        supported: SUPPORTED_VERSIONS,
        requested: metaVersion,
      }),
    };
  }
  const meta = { [META_SERVER_INFO]: serverInfo(connection) };
  switch (m.method) {
    case 'server/discover':
      return {
        status: 200,
        body: rpcResult(m.id, {
          resultType: 'complete',
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: {}, prompts: {}, resources: {} },
          instructions: connection.server.instructions,
          ttlMs: 3_600_000,
          cacheScope: 'private',
          _meta: meta,
        }),
      };
    case 'tools/list':
      return {
        status: 200,
        body: rpcResult(m.id, {
          resultType: 'complete',
          tools: listTools(connection),
          ttlMs: 3_600_000,
          cacheScope: 'private',
          _meta: meta,
        }),
      };
    case 'tools/call': {
      const out = await callTool(m.params, connection);
      if ('error' in out) return { status: 200, body: rpcError(m.id, out.error.code, out.error.message) };
      return { status: 200, body: rpcResult(m.id, { resultType: 'complete', ...out.result, _meta: meta }) };
    }
    case 'prompts/list':
    case 'resources/list':
    case 'resources/templates/list':
      return {
        status: 200,
        body: rpcResult(m.id, {
          resultType: 'complete',
          ...EMPTY_LISTS[m.method],
          ttlMs: 3_600_000,
          cacheScope: 'private',
          _meta: meta,
        }),
      };
    case 'prompts/get':
      return { status: 200, body: rpcError(m.id, -32602, `Unknown prompt: ${String(m.params?.name ?? '')}`) };
    case 'resources/read':
      return { status: 200, body: rpcError(m.id, -32602, 'Resource not found', { uri: m.params?.uri }) };
    default:
      return { status: 404, body: rpcError(m.id, -32601, `Method not found: ${String(m.method)}`) };
  }
}

// Everything is offered as tools. Some apps ask for the rest anyway.
const EMPTY_LISTS: Record<string, Record<string, unknown[]>> = {
  'prompts/list': { prompts: [] },
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
};

type CallOutcome = { result: McpToolResult } | { error: { code: number; message: string } };

const invalidParams = (message: string): CallOutcome => ({ error: { code: -32602, message } });
const toolError = (text: string): CallOutcome => ({ result: { content: [{ type: 'text', text }], isError: true } });

async function callTool(params: any, { server, mayWrite, call }: McpConnection): Promise<CallOutcome> {
  const name = params?.name;
  if (typeof name !== 'string') return invalidParams('Invalid params: name is required');
  const tool = server.tools.find((one) => one.name === name);
  if (!tool) return invalidParams(`Unknown tool: ${name}`);
  if (tool.write && !mayWrite) {
    return invalidParams(
      `The user allowed this app only to read, but ${name} changes data. Connect it again to change that.`,
    );
  }
  const args = params.arguments ?? {};
  if (typeof args !== 'object' || Array.isArray(args))
    return invalidParams('Invalid params: arguments must be an object');
  const problems = validate(tool.inputSchema, args);
  if (problems.length > 0) return toolError(`Invalid arguments for ${name}:\n- ${problems.join('\n- ')}`);
  try {
    return { result: await tool.handler(args, await server.createContext(call)) };
  } catch (error) {
    const known = server.describeError?.(error) ?? (error instanceof AppError ? error.message : null);
    if (known !== null) return toolError(known);
    logUnexpected(`mcp.${server.id}.${name}`, error);
    const caution = tool.write ? ' It is not known whether something was changed, so check before you try again.' : '';
    return toolError(`Unexpected internal error.${caution}`);
  }
}

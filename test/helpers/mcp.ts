import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import worker from '../../src/worker/index';
import type { McpServerDefinition, McpTool } from '../../src/worker/platform/definitions';
import { pkceChallenge } from '../../src/worker/platform/oauth/secrets';
import { registerMcpServer } from '../../src/worker/platform/registry';
import { ORIGIN, type ApiResponse, type signedIn } from './app';

type Session = Awaited<ReturnType<typeof signedIn>>;

export const REDIRECT = 'http://127.0.0.1/callback';
export const VERIFIER = 'v'.repeat(64);

const tool = (overrides: Partial<McpTool<object>> & { name: string }): McpTool<object> => ({
  title: overrides.name,
  description: 'A fake tool.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
  annotations: {},
  write: false,
  handler: async ({ text = '' }) => ({ content: [{ type: 'text', text: `${overrides.name}: ${text}` }] }),
  ...overrides,
});

/** Registers a server with one tool that reads and one that writes. */
export function fakeServer(id: string, overrides: Partial<McpServerDefinition<object>> = {}): void {
  registerMcpServer<object>({
    id,
    name: `Server ${id}`,
    description: 'A fake server.',
    instructions: `How to use ${id}.`,
    tools: [tool({ name: `${id}_look` }), tool({ name: `${id}_change`, write: true })],
    createContext: async () => ({}),
    actions: {},
    ...overrides,
  });
}

export const fakeTool = tool;

/** One request of an app, which has neither a cookie nor an origin. Waits for what goes on in the background. */
export async function appRequest(path: string, init: RequestInit = {}, ip = '192.0.2.1'): Promise<ApiResponse> {
  const headers = new Headers(init.headers);
  headers.set('CF-Connecting-IP', ip);
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(ORIGIN + path, { ...init, headers }) as never, env, ctx);
  await waitOnExecutionContext(ctx);
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text), headers: response.headers };
}

export const postJson = (path: string, body: unknown, ip?: string) =>
  appRequest(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, ip);

export const postForm = (path: string, form: Record<string, string>, headers: HeadersInit = {}) =>
  appRequest(path, { method: 'POST', headers, body: new URLSearchParams(form) });

export async function register(metadata: object = {}): Promise<Record<string, string>> {
  const response = await postJson('/oauth/register', {
    client_name: 'Test app',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none',
    ...metadata,
  });
  if (response.status !== 201) throw new Error(JSON.stringify(response.body));
  return response.body;
}

/** What an app puts into the address of the approval page. */
export const authorizationOf = (clientId: string, overrides: Record<string, string | undefined> = {}) => ({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  code_challenge: pkceChallenge(VERIFIER),
  code_challenge_method: 'S256',
  state: 'state-1',
  ...overrides,
});

/** The user allows the app. Returns the address that the browser opens next. */
export async function approve(
  user: Session,
  request: Record<string, string | undefined>,
  decision: { allow?: boolean; allowWrite?: boolean } = {},
): Promise<URL> {
  const { status, body } = await user('POST', '/mcp/authorize/decide', {
    request,
    allow: true,
    allowWrite: true,
    ...decision,
  });
  if (status !== 200) throw new Error(JSON.stringify(body));
  return new URL(body.redirectTo);
}

export const exchange = (clientId: string, code: string, overrides: Record<string, string> = {}) =>
  postForm('/oauth/token', {
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
    ...overrides,
  });

export const refresh = (clientId: string, token: string, overrides: Record<string, string> = {}) =>
  postForm('/oauth/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: token, ...overrides });

/** The whole way from registration to tokens. */
export async function connectApp(
  user: Session,
  serverId: string,
  { write = true, clientId }: { write?: boolean; clientId?: string } = {},
): Promise<{ clientId: string; access: string; refresh: string; scope: string }> {
  const id = clientId ?? (await register()).client_id!;
  const answer = await approve(user, authorizationOf(id, { resource: `${ORIGIN}/mcp/${serverId}` }), {
    allowWrite: write,
  });
  const { body } = await exchange(id, answer.searchParams.get('code')!);
  return { clientId: id, access: body.access_token, refresh: body.refresh_token, scope: body.scope };
}

/** A message of the legacy protocol, unless `headers` say otherwise. */
export const message = (serverId: string, token: string, method: string, params?: object, headers: object = {}) =>
  appRequest(`/mcp/${serverId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });

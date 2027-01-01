/**
 * The addresses for AI apps. They follow the rules of MCP and OAuth, not those of the API of the web app. Wrangler sends
 * these paths to the Worker, see `run_worker_first` in wrangler.jsonc.
 */
import type { Env } from '../env';
import { logUnexpected } from '../platform/errors';
import { mayWrite } from '../platform/oauth/resources';
import { verifyAccessToken } from '../platform/oauth/tokens';
import { clientKey } from '../platform/rate-limit';
import { mcpServerRegistry } from '../platform/registry';
import { allowOtherOrigins, json } from './http';
import { askForToken, describeAuthorizationServer, describeResource, oauthEndpoints, toOAuthResponse } from './oauth';
import { handleMessage } from './protocol';

const AUTHORIZATION_SERVER = '/.well-known/oauth-authorization-server';
const PROTECTED_RESOURCE = '/.well-known/oauth-protected-resource';

const notFound = () => json({ error: 'not_found' }, 404);
const onlyMethod = (method: string) => json({ error: 'method_not_allowed' }, 405, { Allow: `${method}, OPTIONS` });
const tooMany = () =>
  json({ error: 'temporarily_unavailable', error_description: 'Too many requests' }, 429, { 'Retry-After': '60' });

const networkOf = (request: Request) => clientKey(request.headers.get('CF-Connecting-IP') ?? undefined);

/** MCP asks for this check. Access depends only on the token, so it refuses what no real app sends. */
function isPlausibleOrigin(origin: string | null): boolean {
  if (origin === null) return true;
  if (!URL.canParse(origin)) return false;
  const { protocol, hostname } = new URL(origin);
  return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
}

/** Returns null when the path belongs to the web app. */
export async function handleApps(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const mine = Object.hasOwn(oauthEndpoints, pathname) || /^\/(mcp|\.well-known)(\/|$)/.test(pathname);
  if (!mine) return null;
  if (request.method === 'OPTIONS') return allowOtherOrigins(request, new Response(null, { status: 204 }));
  let response: Response;
  try {
    response = await route(request, pathname, env, ctx);
  } catch (error) {
    logUnexpected('apps', error);
    response = json({ error: 'server_error' }, 500);
  }
  return allowOtherOrigins(request, response);
}

async function route(request: Request, path: string, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { origin } = new URL(request.url);

  if (path.startsWith('/.well-known/')) {
    const serverId = path.startsWith(`${PROTECTED_RESOURCE}/mcp/`)
      ? path.slice(`${PROTECTED_RESOURCE}/mcp/`.length)
      : '';
    const known = path === AUTHORIZATION_SERVER || mcpServerRegistry.has(serverId);
    if (!known) return notFound();
    if (request.method !== 'GET' && request.method !== 'HEAD') return onlyMethod('GET');
    return serverId ? describeResource(origin, serverId) : describeAuthorizationServer(origin);
  }

  if (Object.hasOwn(oauthEndpoints, path)) {
    if (request.method !== 'POST') return onlyMethod('POST');
    const limit = path === '/oauth/register' ? env.REGISTRATION_LIMIT : env.APP_LIMIT;
    if (!(await limit.limit({ key: `oauth:${networkOf(request)}` })).success) return tooMany();
    try {
      return await oauthEndpoints[path]!(request, env, origin);
    } catch (error) {
      const response = toOAuthResponse(error);
      if (response) return response;
      throw error;
    }
  }

  const server = mcpServerRegistry.get(path.slice('/mcp/'.length));
  if (!server) return notFound();
  if (!isPlausibleOrigin(request.headers.get('Origin'))) return json({ error: 'forbidden_origin' }, 403);
  if (request.method !== 'POST') return onlyMethod('POST');
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  const access = token ? await verifyAccessToken(env, ctx, token, server.id) : null;
  const key = access ? `grant:${access.grantId}` : `anonymous:${networkOf(request)}`;
  if (!(await env.APP_LIMIT.limit({ key })).success) return tooMany();
  if (!access) return askForToken(origin, server.id, token !== undefined);
  return handleMessage(request, {
    server,
    mayWrite: mayWrite(server.id, access.scope),
    call: { env, background: ctx, origin },
  });
}

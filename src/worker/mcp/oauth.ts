/**
 * What apps need to find out how to sign in, and to get tokens. The user answers them in the web app, at
 * /oauth/authorize, which is not handled by the Worker.
 */
import type { Env } from '../env';
import { authenticateClient, registerClient } from '../platform/oauth/clients';
import { OAuthError } from '../platform/oauth/errors';
import { OFFLINE_SCOPE, resourceOf, scopesOf } from '../platform/oauth/resources';
import { exchangeCode, refreshTokens, revokeToken } from '../platform/oauth/tokens';
import { clientKey } from '../platform/rate-limit';
import { mcpServerRegistry } from '../platform/registry';
import { parseJson } from '../platform/validation';
import { BodyTooLarge, json, readBody } from './http';

const MAX_BYTES = 16_384;
const CACHED = { 'Cache-Control': 'public, max-age=3600' };

/** RFC 9728. */
export const describeResource = (origin: string, serverId: string): Response =>
  json(
    {
      resource: resourceOf(origin, serverId),
      resource_name: mcpServerRegistry.get(serverId)!.name,
      authorization_servers: [origin],
      scopes_supported: scopesOf(serverId),
      bearer_methods_supported: ['header'],
    },
    200,
    CACHED,
  );

/** RFC 8414. One for all servers. */
export const describeAuthorizationServer = (origin: string): Response =>
  json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [...[...mcpServerRegistry.keys()].flatMap(scopesOf), OFFLINE_SCOPE],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    },
    200,
    CACHED,
  );

/** Tells an app without a valid token where to get one. */
export function askForToken(origin: string, serverId: string, rejected: boolean): Response {
  const params = [
    `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/${serverId}"`,
    `scope="${scopesOf(serverId).join(' ')}"`,
    ...(rejected ? ['error="invalid_token"', 'error_description="The access token is not valid any more"'] : []),
  ];
  const error = { code: -32001, message: 'Sign in with OAuth first' };
  return json({ jsonrpc: '2.0', id: null, error }, 401, { 'WWW-Authenticate': `Bearer ${params.join(', ')}` });
}

/** The specification asks for a form. Some apps send JSON. */
async function readForm(request: Request): Promise<URLSearchParams> {
  const text = await readBody(request, MAX_BYTES);
  if (!/^application\/json\b/i.test(request.headers.get('Content-Type') ?? '')) return new URLSearchParams(text);
  const body = parseJson(text);
  const entries = Object.entries(typeof body === 'object' && body !== null ? body : {});
  return new URLSearchParams(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

async function token(request: Request, env: Env, origin: string): Promise<Response> {
  const form = await readForm(request);
  const client = await authenticateClient(env, request, form);
  switch (form.get('grant_type')) {
    case 'authorization_code':
      return json(await exchangeCode(env, client, origin, form));
    case 'refresh_token':
      return json(await refreshTokens(env, client, origin, form));
    default:
      throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  }
}

async function register(request: Request, env: Env): Promise<Response> {
  const metadata = parseJson(await readBody(request, MAX_BYTES));
  const network = clientKey(request.headers.get('CF-Connecting-IP') ?? undefined);
  return json(await registerClient(env, metadata, network), 201);
}

async function revoke(request: Request, env: Env): Promise<Response> {
  const form = await readForm(request);
  await revokeToken(env, await authenticateClient(env, request, form), form.get('token'));
  return json({});
}

export const oauthEndpoints: Record<string, (request: Request, env: Env, origin: string) => Promise<Response>> = {
  '/oauth/token': token,
  '/oauth/register': register,
  '/oauth/revoke': revoke,
};

export function toOAuthResponse(error: unknown): Response | null {
  if (error instanceof BodyTooLarge) return json({ error: 'invalid_request', error_description: error.message }, 413);
  if (!(error instanceof OAuthError)) return null;
  return json(
    { error: error.error, error_description: error.description },
    error.status,
    error.status === 401 ? { 'WWW-Authenticate': 'Basic realm="syncal"' } : {},
  );
}

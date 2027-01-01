/** Asks the signed-in user whether an app may use an MCP server. The page for it is src/web/apps/authorize-page.tsx. */
import type { AuthorizationAnswer, AuthorizationPreview, AuthorizationRequest } from '../../../shared/api';
import type { Env } from '../../env';
import type { McpServerDefinition } from '../definitions';
import { AppError } from '../errors';
import { getClient, hostOf, redirectUriMatches, redirectUriProblem, type OAuthClient } from './clients';
import { OAuthError } from './errors';
import { findServer, grantedScope, requestedAccess } from './resources';
import { issueCode } from './tokens';

interface Target {
  client: OAuthClient;
  redirectUri: string;
}

/** Nothing may be sent to an address before this has confirmed that it belongs to the app. */
async function findTarget(env: Env, request: AuthorizationRequest, refresh: boolean): Promise<Target> {
  let client: OAuthClient;
  try {
    client = await getClient(env, request.client_id ?? null, { refresh });
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    const hint = 'Remove the server in the app and add it again.';
    throw new AppError('unknown_app', `${error.description}. ${hint}`, 400);
  }
  const [only, ...others] = client.redirectUris;
  const redirectUri = request.redirect_uri ?? (others.length === 0 ? only : undefined);
  if (!redirectUri || redirectUriProblem(redirectUri) || !redirectUriMatches(client.redirectUris, redirectUri)) {
    const message = 'The app wants the answer at an address that it has not registered. Nothing was allowed.';
    throw new AppError('invalid_redirect', message, 400);
  }
  return { client, redirectUri };
}

interface Checked {
  server: McpServerDefinition;
  write: boolean;
  offline: boolean;
  codeChallenge: string;
}

function check(origin: string, request: AuthorizationRequest): Checked {
  if (request.response_type !== 'code') {
    throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported');
  }
  const codeChallenge = request.code_challenge ?? '';
  if (request.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(codeChallenge)) {
    throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
  }
  const scope = request.scope ?? null;
  const server = findServer(origin, request.resource ?? null, scope);
  return { server, ...requestedAccess(server.id, scope), codeChallenge };
}

/** The address of the app with the answer. `iss` tells an app with several servers who answers (RFC 9207). */
function answer(
  origin: string,
  { redirectUri }: Target,
  { state }: AuthorizationRequest,
  params: Record<string, string>,
): AuthorizationAnswer {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  if (state !== undefined) url.searchParams.set('state', state);
  url.searchParams.set('iss', origin);
  return { redirectTo: url.href };
}

const refusal = (origin: string, target: Target, request: AuthorizationRequest, error: OAuthError) =>
  answer(origin, target, request, { error: error.error, error_description: error.description });

export async function previewAuthorization(
  env: Env,
  origin: string,
  request: AuthorizationRequest,
): Promise<AuthorizationPreview> {
  const target = await findTarget(env, request, true);
  const { client, redirectUri } = target;
  const app = {
    name: client.name,
    // Only the address of its description proves who an app is. A registered app can claim anything.
    verifiedHost: client.kind === 'document' ? hostOf(client.id) : null,
    redirectHost: hostOf(redirectUri),
  };
  try {
    const { server, write } = check(origin, request);
    return {
      kind: 'question',
      app,
      server: { id: server.id, name: server.name, description: server.description },
      write,
    };
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    // Anyone can register an app, so the browser goes to its address only when the user wants to.
    return { kind: 'refused', app, message: error.description, ...refusal(origin, target, request, error) };
  }
}

export async function decideAuthorization(
  env: Env,
  origin: string,
  sessionId: string,
  request: AuthorizationRequest,
  decision: { allow: boolean; allowWrite: boolean },
): Promise<AuthorizationAnswer> {
  const target = await findTarget(env, request, false);
  try {
    const { server, write, offline, codeChallenge } = check(origin, request);
    if (!decision.allow) throw new OAuthError('access_denied', 'The user did not allow the access');
    const code = await issueCode(env, sessionId, {
      clientId: target.client.id,
      serverId: server.id,
      scope: grantedScope(server.id, { write: write && decision.allowWrite, offline }),
      redirectUri: target.redirectUri,
      codeChallenge,
    });
    if (!code) throw new AppError('unauthenticated', 'Sign in to continue.', 401);
    return answer(origin, target, request, { code });
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    return refusal(origin, target, request, error);
  }
}

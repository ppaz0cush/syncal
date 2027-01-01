/** Codes, approvals and tokens of the apps. Only hashes are stored. */
import type { Env } from '../../env';
import type { McpCall } from '../definitions';
import { hostOf, type OAuthClient } from './clients';
import { OAuthError } from './errors';
import { findServer } from './resources';
import { pkceChallenge, randomSecret, sameText, sha256 } from './secrets';

const SECOND = 1000;
const DAY = 86_400 * SECOND;

const CODE_LIFETIME = 600 * SECOND;
const ACCESS_LIFETIME = 3600 * SECOND;
const REFRESH_LIFETIME = 90 * DAY;
/** However often an app renews its access, the user has to approve it again after this time. */
const GRANT_LIFETIME = 365 * DAY;
/** An app can lose the answer to a renewal. Using the old token later than this means that somebody copied it. */
const REUSE_GRACE = 30 * SECOND;
const TOUCH_EVERY = 600 * SECOND;

const ACCESS_PREFIX = 'syncal_at_';

const invalidGrant = (description: string) => new OAuthError('invalid_grant', description);

export interface CodeRequest {
  clientId: string;
  serverId: string;
  scope: string;
  redirectUri: string;
  codeChallenge: string;
}

/** Returns null when the session has ended in the meantime, so an approval cannot outlive a password change. */
export async function issueCode(env: Env, sessionId: string, request: CodeRequest): Promise<string | null> {
  const code = randomSecret('syncal_ac_');
  const { meta } = await env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, server_id, scope, redirect_uri, code_challenge, expires_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 FROM sessions WHERE id = ?8`,
  )
    .bind(
      sha256(code),
      request.clientId,
      request.serverId,
      request.scope,
      request.redirectUri,
      request.codeChallenge,
      Date.now() + CODE_LIFETIME,
      sessionId,
    )
    .run();
  return meta.changes > 0 ? code : null;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function issueTokens(
  env: Env,
  grant: { id: string; scope: string; createdAt: number },
  first: D1PreparedStatement[] = [],
): Promise<TokenResponse> {
  const now = Date.now();
  const access = randomSecret(ACCESS_PREFIX);
  const refresh = randomSecret('syncal_rt_');
  // Only for an approval that still exists: the user can withdraw it at any moment.
  const insert = (token: string, kind: string, expiresAt: number) =>
    env.DB.prepare(
      `INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at, created_at)
       SELECT ?1, id, ?3, ?4, ?5 FROM oauth_grants WHERE id = ?2`,
    ).bind(sha256(token), grant.id, kind, expiresAt, now);
  const results = await env.DB.batch([
    ...first,
    insert(access, 'access', now + ACCESS_LIFETIME),
    insert(refresh, 'refresh', Math.min(now + REFRESH_LIFETIME, grant.createdAt + GRANT_LIFETIME)),
  ]);
  if (results.at(-1)!.meta.changes === 0) throw invalidGrant('The user has withdrawn the access');
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_LIFETIME / SECOND,
    refresh_token: refresh,
    scope: grant.scope,
  };
}

interface CodeRow {
  client_id: string;
  server_id: string;
  scope: string;
  redirect_uri: string;
  code_challenge: string;
  expires_at: number;
}

export async function exchangeCode(
  env: Env,
  client: OAuthClient,
  origin: string,
  form: URLSearchParams,
): Promise<TokenResponse> {
  const code = form.get('code');
  const verifier = form.get('code_verifier');
  if (!code || !verifier) throw new OAuthError('invalid_request', 'code and code_verifier are required');
  if (!/^[\w.~-]{43,128}$/.test(verifier)) throw invalidGrant('code_verifier is not valid');
  const hash = sha256(code);
  const row = await env.DB.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?1').bind(hash).first<CodeRow>();
  const now = Date.now();
  if (!row || row.expires_at <= now) throw invalidGrant('The code is not valid any more');
  try {
    checkCode(row, client, origin, form);
  } catch (error) {
    await env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ?1').bind(hash).run();
    throw error;
  }

  // One transaction, so a code works once, and not at all when the user has withdrawn the approval in the meantime.
  const grant = { id: crypto.randomUUID(), scope: row.scope, createdAt: now };
  return issueTokens(env, grant, [
    env.DB.prepare(
      `INSERT INTO oauth_grants (id, client_id, server_id, scope, redirect_host, created_at)
       SELECT ?1, client_id, server_id, scope, ?2, ?3 FROM oauth_codes WHERE code_hash = ?4`,
    ).bind(grant.id, hostOf(row.redirect_uri), now, hash),
    env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ?1').bind(hash),
    env.DB.prepare('UPDATE oauth_clients SET authorized_at = ?2 WHERE id = ?1').bind(client.id, now),
  ]);
}

function checkCode(row: CodeRow, client: OAuthClient, origin: string, form: URLSearchParams): void {
  if (row.client_id !== client.id) throw invalidGrant('The code belongs to another app');
  const redirectUri = form.get('redirect_uri');
  if (redirectUri !== null && redirectUri !== row.redirect_uri) throw invalidGrant('redirect_uri has changed');
  if (!sameText(pkceChallenge(form.get('code_verifier')!), row.code_challenge)) {
    throw invalidGrant('code_verifier does not match');
  }
  requireSameServer(origin, form.get('resource'), row.server_id);
}

/** The origin alone could mean any server, so it does not contradict the one that was approved. */
function requireSameServer(origin: string, resource: string | null, serverId: string): void {
  if (!resource || resource.replace(/\/+$/, '') === origin) return;
  if (findServer(origin, resource, null).id !== serverId) {
    throw new OAuthError('invalid_target', 'The access was approved for another MCP server');
  }
}

interface RefreshRow {
  grant_id: string;
  expires_at: number;
  rotated_at: number | null;
  client_id: string;
  server_id: string;
  scope: string;
  created_at: number;
}

export async function refreshTokens(
  env: Env,
  client: OAuthClient,
  origin: string,
  form: URLSearchParams,
): Promise<TokenResponse> {
  const token = form.get('refresh_token');
  if (!token) throw new OAuthError('invalid_request', 'refresh_token is required');
  const hash = sha256(token);
  const row = await env.DB.prepare(
    `SELECT t.grant_id, t.expires_at, t.rotated_at, g.client_id, g.server_id, g.scope, g.created_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ?1 AND t.kind = 'refresh'`,
  )
    .bind(hash)
    .first<RefreshRow>();
  const now = Date.now();
  if (!row) throw invalidGrant('The access has ended');
  if (row.client_id !== client.id) throw invalidGrant('The token belongs to another app');
  // Before the expiry: also a copy of an old token means that the access is not safe any more.
  if (row.rotated_at !== null) await refuseReuse(env, row.grant_id, now - row.rotated_at);
  if (row.expires_at <= now) throw invalidGrant('The access has ended');
  requireSameServer(origin, form.get('resource'), row.server_id);

  const used = await env.DB.prepare(
    'UPDATE oauth_tokens SET rotated_at = COALESCE(rotated_at, ?2) WHERE token_hash = ?1 RETURNING rotated_at',
  )
    .bind(hash, now)
    .first<{ rotated_at: number }>();
  if (!used) throw invalidGrant('The access has ended');
  await refuseReuse(env, row.grant_id, now - used.rotated_at);
  return issueTokens(env, { id: row.grant_id, scope: row.scope, createdAt: row.created_at });
}

async function refuseReuse(env: Env, grantId: string, age: number): Promise<void> {
  if (age <= REUSE_GRACE) return;
  await deleteGrants(env, 'id = ?1', grantId);
  throw invalidGrant('The token was used before, so the access has been ended');
}

export interface AppAccess {
  grantId: string;
  scope: string;
}

/** Checks the token of a request to one server. A token for another server is as good as none. */
export async function verifyAccessToken(
  env: Env,
  background: McpCall['background'],
  token: string,
  serverId: string,
): Promise<AppAccess | null> {
  if (!token.startsWith(ACCESS_PREFIX) || token.length > 200) return null;
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT g.id, g.scope, g.last_used_at FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
     WHERE t.token_hash = ?1 AND t.kind = 'access' AND t.expires_at > ?2 AND g.server_id = ?3`,
  )
    .bind(sha256(token), now, serverId)
    .first<{ id: string; scope: string; last_used_at: number | null }>();
  if (!row) return null;
  if (now - (row.last_used_at ?? 0) > TOUCH_EVERY) {
    const touch = env.DB.prepare('UPDATE oauth_grants SET last_used_at = ?2 WHERE id = ?1').bind(row.id, now).run();
    background.waitUntil(touch.catch(() => undefined));
  }
  return { grantId: row.id, scope: row.scope };
}

// --- Ending access ----------------------------------------------------------------------------------

/** `condition` is SQL about oauth_grants without user input. */
const deletionOf = (env: Env, condition: string, value: string): D1PreparedStatement[] => [
  env.DB.prepare(`DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE ${condition})`).bind(
    value,
  ),
  env.DB.prepare(`DELETE FROM oauth_grants WHERE ${condition}`).bind(value),
];

async function deleteGrants(env: Env, condition: string, value: string): Promise<void> {
  await env.DB.batch(deletionOf(env, condition, value));
}

/** For an app that signs itself out (RFC 7009). Says nothing about tokens that it does not own. */
export async function revokeToken(env: Env, client: OAuthClient, token: string | null): Promise<void> {
  if (!token) return;
  const row = await env.DB.prepare(
    'SELECT g.id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ?1 AND g.client_id = ?2',
  )
    .bind(sha256(token), client.id)
    .first<{ id: string }>();
  if (row) await deleteGrants(env, 'id = ?1', row.id);
}

/** The app stays known, because many apps remember their id and could not connect again without it. */
export async function disconnectApp(env: Env, clientId: string): Promise<boolean> {
  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_codes WHERE client_id = ?1').bind(clientId),
    ...deletionOf(env, 'client_id = ?1', clientId),
  ]);
  return results.at(-1)!.meta.changes > 0;
}

/** Ends the access of every app. `condition` is SQL without user input. */
export const disconnectAllApps = (db: D1Database, condition = '1', ...values: string[]): D1PreparedStatement[] =>
  ['oauth_codes', 'oauth_tokens', 'oauth_grants'].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE ${condition}`).bind(...values),
  );

/** An approval is over when none of its tokens is valid. A new one gets a moment to receive its tokens. */
const OVER = `created_at < ?1 - 60000
  AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id AND t.expires_at > ?1)`;

/** Hourly. An app that was allowed once is kept for more than the lifetime of an approval. */
export async function deleteExpiredAccess(db: D1Database): Promise<void> {
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?1').bind(now),
    db.prepare(`DELETE FROM oauth_tokens WHERE kind = 'access' AND expires_at <= ?1`).bind(now),
    // Refresh tokens stay until the approval is over, also used and expired ones. See refuseReuse().
    db.prepare(`DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE ${OVER})`).bind(now),
    db.prepare(`DELETE FROM oauth_grants WHERE ${OVER}`).bind(now),
    db
      .prepare(
        `DELETE FROM oauth_clients WHERE COALESCE(authorized_at + ?2, created_at) < ?1
         AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE client_id = oauth_clients.id)`,
      )
      .bind(now - DAY, 400 * DAY),
  ]);
}

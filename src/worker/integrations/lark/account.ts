/** The only Lark account: its stored credentials, and access tokens that are always valid. */
import type { LarkAccount, LarkAccountStatus } from '../../../shared/mcp/lark';
import type { Env } from '../../env';
import type { McpCall } from '../../platform/definitions';
import { AppError, logUnexpected } from '../../platform/errors';
import { currentPrefix, decryptCredentials, encryptCredentials } from '../../platform/vault';
import { fetchTenantToken, refreshUserToken, revokeUserToken } from './auth';
import { OPT_IN_SCOPES } from './scopes';
import { type Brand, LarkNotConnectedError } from './types';

const SECOND = 1000;
const DAY = 86_400 * SECOND;

export interface AccountRow {
  generation: number;
  status: LarkAccountStatus;
  brand: Brand;
  app_id: string | null;
  app_secret_enc: string | null;
  tokens_enc: string | null;
  access_expires_at: number | null;
  refresh_expires_at: number | null;
  bot_token_enc: string | null;
  bot_token_expires_at: number | null;
  open_id: string | null;
  user_name: string | null;
  email: string | null;
  avatar_url: string | null;
  tenant_key: string | null;
  scope: string | null;
  authorized_at: number | null;
  last_refresh_at: number | null;
  last_error: string | null;
  lease_id: string | null;
  lease_until: number | null;
}

interface Tokens {
  access: string;
  /** Empty when Lark did not give one. */
  refresh: string;
}

/** Binds every envelope to its purpose. Stored data depends on these names. */
const VAULT_IDS = { appSecret: 'lark:app', tokens: 'lark:tokens', botToken: 'lark:bot' } as const;

export const sealAppSecret = (env: Env, secret: string) => encryptCredentials(env, VAULT_IDS.appSecret, { secret });
export const openAppSecret = async (env: Env, envelope: string): Promise<string> =>
  (await decryptCredentials(env, VAULT_IDS.appSecret, envelope)).secret!;
export const sealTokens = (env: Env, tokens: Tokens) => encryptCredentials(env, VAULT_IDS.tokens, { ...tokens });
const openTokens = async (env: Env, envelope: string): Promise<Tokens> =>
  (await decryptCredentials(env, VAULT_IDS.tokens, envelope)) as unknown as Tokens;

/** Lark requires the user to confirm again 365 days after the authorization. */
const CONSENT_LIFETIME = 365 * DAY;
/** When Lark does not say how long the refresh token is valid. */
export const DEFAULT_REFRESH_LIFETIME = 7 * DAY;
const RENEW_BEFORE = 300 * SECOND;
const LEASE = 30 * SECOND;
const KEEP_ALIVE_BEFORE = 3 * DAY;

export const loadAccount = (env: Env): Promise<AccountRow | null> =>
  env.DB.prepare('SELECT * FROM lark_account WHERE id = 1').first<AccountRow>();

export function describeAccount(row: AccountRow | null): LarkAccount {
  const connected = row !== null && row.status !== 'disconnected';
  return {
    status: row?.status ?? 'disconnected',
    brand: row?.brand ?? 'lark',
    userName: row?.user_name ?? null,
    email: row?.email ?? null,
    canSendAsUser: connected && (row.scope ?? '').split(/\s+/).includes(OPT_IN_SCOPES[0]),
    consentExpiresAt: connected && row.authorized_at ? row.authorized_at + CONSENT_LIFETIME : null,
    lastError: row?.last_error ?? null,
  };
}

function notConnected(row: AccountRow | null): LarkNotConnectedError {
  return row?.status === 'connected' || row?.status === 'reauth_required'
    ? new LarkNotConnectedError(
        'The access to Lark has to be confirmed again. Ask the owner to reauthorize Lark in syncal.',
      )
    : new LarkNotConnectedError('Lark is not connected. Ask the owner to connect it in syncal.');
}

// --- Access token of the user ----------------------------------------------------------------------

export interface AccessToken {
  token: string;
  row: AccountRow;
}

interface TokenOptions {
  /** Renew even if the token looks valid. */
  force?: boolean;
  /** The token that Lark has just refused. Another request may have replaced it already. */
  rejected?: string;
}

/**
 * A valid access token, renewed when it expires within five minutes. Lark accepts a refresh token only once, so renewals
 * take turns with a lease in D1, and finish in the background when the caller disconnects.
 */
export async function getUserAccessToken(
  env: Env,
  background: McpCall['background'],
  { force = false, rejected }: TokenOptions = {},
): Promise<AccessToken> {
  let row = await loadAccount(env);
  if (row?.status !== 'connected' || !row.tokens_enc) throw notConnected(row);
  if (!force && isFresh(row, RENEW_BEFORE)) return { token: (await openTokens(env, row.tokens_enc)).access, row };

  const deadline = Date.now() + 20 * SECOND;
  for (;;) {
    const leaseId = crypto.randomUUID();
    if (await takeLease(env, row, leaseId)) {
      const current = await loadAccount(env);
      if (current?.status !== 'connected' || !current.tokens_enc) throw notConnected(current);
      const tokens = await openTokens(env, current.tokens_enc);
      const replaced = rejected !== undefined && tokens.access !== rejected;
      if (isFresh(current, RENEW_BEFORE) && (!force || replaced)) {
        await releaseLease(env, leaseId);
        return { token: tokens.access, row: current };
      }
      const renewal = renew(env, current, tokens, leaseId);
      background.waitUntil(renewal.catch(() => undefined));
      return renewal;
    }
    if (Date.now() > deadline)
      throw new AppError('lark_busy', 'Renewing the access to Lark takes too long. Try again.', 503);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const latest = await loadAccount(env);
    if (latest?.status !== 'connected' || !latest.tokens_enc) throw notConnected(latest);
    if (latest.last_refresh_at !== row.last_refresh_at && isFresh(latest, 60 * SECOND)) {
      const { access } = await openTokens(env, latest.tokens_enc);
      if (access !== rejected) return { token: access, row: latest };
    }
    row = latest;
  }
}

const isFresh = (row: AccountRow, margin: number) => (row.access_expires_at ?? 0) - Date.now() > margin;

async function takeLease(env: Env, { generation }: AccountRow, leaseId: string): Promise<boolean> {
  const now = Date.now();
  const { meta } = await env.DB.prepare(
    `UPDATE lark_account SET lease_id = ?1, lease_until = ?2
     WHERE id = 1 AND generation = ?3 AND status = 'connected' AND (lease_until IS NULL OR lease_until < ?4)`,
  )
    .bind(leaseId, now + LEASE, generation, now)
    .run();
  return meta.changes === 1;
}

async function releaseLease(env: Env, leaseId: string): Promise<void> {
  await env.DB.prepare('UPDATE lark_account SET lease_id = NULL, lease_until = NULL WHERE id = 1 AND lease_id = ?1')
    .bind(leaseId)
    .run();
}

async function renew(env: Env, row: AccountRow, tokens: Tokens, leaseId: string): Promise<AccessToken> {
  if (!tokens.refresh || (row.refresh_expires_at ?? 0) <= Date.now()) {
    throw await requireConfirmation(env, row, 'The access expired because it was not used for too long.');
  }
  const appSecret = await openAppSecret(env, row.app_secret_enc!);
  const result = await refreshUserToken(env, row.brand, row.app_id!, appSecret, tokens.refresh);
  if (!result.ok) {
    if (result.permanent) {
      const ended = result.code === 20037;
      const reason = ended
        ? 'Lark ends every access after 365 days.'
        : `Lark refused to renew the access (${result.message}).`;
      throw await requireConfirmation(env, row, reason);
    }
    const message = `Lark could not renew the access (${result.message}). Try again in a moment.`;
    await env.DB.prepare(
      `UPDATE lark_account SET last_error = ?1, lease_id = NULL, lease_until = NULL, updated_at = ?2
       WHERE id = 1 AND lease_id = ?3`,
    )
      .bind(message, Date.now(), leaseId)
      .run();
    throw new AppError('lark_unavailable', message, 502);
  }

  const now = Date.now();
  const { accessToken, refreshToken, expiresIn, refreshExpiresIn, scope } = result.tokens;
  const refreshExpiresAt = refreshToken
    ? now + (refreshExpiresIn ? refreshExpiresIn * SECOND : DEFAULT_REFRESH_LIFETIME)
    : row.refresh_expires_at;
  // Does not depend on the lease: this is the only refresh token that Lark still accepts.
  await env.DB.prepare(
    `UPDATE lark_account SET tokens_enc = ?1, access_expires_at = ?2, refresh_expires_at = ?3, scope = COALESCE(?4, scope),
       last_refresh_at = ?5, last_error = NULL, status = 'connected', lease_id = NULL, lease_until = NULL, updated_at = ?5
     WHERE id = 1 AND generation = ?6`,
  )
    .bind(
      await sealTokens(env, { access: accessToken, refresh: refreshToken ?? tokens.refresh }),
      now + expiresIn * SECOND,
      refreshExpiresAt,
      scope ?? null,
      now,
      row.generation,
    )
    .run();
  return { token: accessToken, row: (await loadAccount(env)) ?? row };
}

async function requireConfirmation(
  env: Env,
  { generation }: AccountRow,
  reason: string,
): Promise<LarkNotConnectedError> {
  await env.DB.prepare(
    `UPDATE lark_account SET status = 'reauth_required', last_error = ?1, lease_id = NULL, lease_until = NULL,
       updated_at = ?2
     WHERE id = 1 AND generation = ?3`,
  )
    .bind(reason, Date.now(), generation)
    .run();
  return new LarkNotConnectedError(`${reason} Ask the owner to reauthorize Lark in syncal.`);
}

// --- Access token of the bot -----------------------------------------------------------------------

export async function getBotAccessToken(env: Env, { force = false } = {}): Promise<AccessToken> {
  const row = await loadAccount(env);
  if (!row?.app_id || !row.app_secret_enc || row.status === 'disconnected') throw notConnected(row);
  if (!force && row.bot_token_enc && (row.bot_token_expires_at ?? 0) - Date.now() > RENEW_BEFORE) {
    return { token: (await decryptCredentials(env, VAULT_IDS.botToken, row.bot_token_enc)).token!, row };
  }
  const appSecret = await openAppSecret(env, row.app_secret_enc);
  const { token, expiresIn } = await fetchTenantToken(env, row.brand, row.app_id, appSecret);
  await env.DB.prepare(
    'UPDATE lark_account SET bot_token_enc = ?1, bot_token_expires_at = ?2 WHERE id = 1 AND generation = ?3',
  )
    .bind(await encryptCredentials(env, VAULT_IDS.botToken, { token }), Date.now() + expiresIn * SECOND, row.generation)
    .run();
  return { token, row };
}

// --- Maintenance and disconnecting -----------------------------------------------------------------

/** Lark forgets an access that is not renewed for about seven days. */
export async function keepAlive(env: Env, background: McpCall['background']): Promise<void> {
  const row = await loadAccount(env);
  if (row?.status !== 'connected') return;
  if ((row.refresh_expires_at ?? 0) - Date.now() > KEEP_ALIVE_BEFORE) return;
  await getUserAccessToken(env, background, { force: true });
}

/**
 * After a change of ENCRYPTION_KEY. An envelope is replaced only if it is still the one that was read: a renewal at the
 * same time stores a new refresh token, and the old one would be worthless.
 */
export async function reencryptAccount(env: Env): Promise<void> {
  const row = await loadAccount(env);
  if (!row) return;
  const prefix = await currentPrefix(env);
  // Asked for again when it is needed.
  await env.DB.prepare(
    'UPDATE lark_account SET bot_token_enc = NULL WHERE id = 1 AND substr(bot_token_enc, 1, length(?1)) <> ?1',
  )
    .bind(prefix)
    .run();
  const columns = [
    ['app_secret_enc', VAULT_IDS.appSecret],
    ['tokens_enc', VAULT_IDS.tokens],
  ] as const;
  for (const [column, vaultId] of columns) {
    const envelope = row[column];
    if (!envelope || envelope.startsWith(prefix)) continue;
    const secrets = await decryptCredentials(env, vaultId, envelope);
    await env.DB.prepare(`UPDATE lark_account SET ${column} = ?2 WHERE id = 1 AND ${column} = ?1`)
      .bind(envelope, await encryptCredentials(env, vaultId, secrets))
      .run();
  }
}

/** Deletes the credentials, after asking Lark to end the access. */
export async function disconnect(env: Env): Promise<void> {
  const row = await loadAccount(env);
  if (row?.app_id && row.app_secret_enc && row.tokens_enc) {
    try {
      const [appSecret, tokens] = await Promise.all([
        openAppSecret(env, row.app_secret_enc),
        openTokens(env, row.tokens_enc),
      ]);
      if (tokens.refresh) await revokeUserToken(env, row.brand, row.app_id, appSecret, tokens.refresh, 'refresh_token');
    } catch (error) {
      logUnexpected('lark.revoke', error);
    }
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM lark_flow'),
    env.DB.prepare(
      `UPDATE lark_account SET generation = generation + 1, status = 'disconnected', app_id = NULL, app_secret_enc = NULL,
         tokens_enc = NULL, access_expires_at = NULL, refresh_expires_at = NULL, bot_token_enc = NULL,
         bot_token_expires_at = NULL, open_id = NULL, user_name = NULL, email = NULL, avatar_url = NULL,
         tenant_key = NULL, scope = NULL, authorized_at = NULL, last_refresh_at = NULL, last_error = NULL,
         lease_id = NULL, lease_until = NULL, updated_at = ?1
       WHERE id = 1`,
    ).bind(Date.now()),
  ]);
}

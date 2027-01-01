/**
 * Connects the Lark account without any redirect address: the user confirms twice in Lark, first a new personal Lark app
 * and then its permissions, while the web page asks here whether that has happened.
 */
import { z } from 'zod';
import type { ConnectLarkInput, LarkConfirmation } from '../../../shared/mcp/lark';
import type { Env } from '../../env';
import { AppError, logUnexpected } from '../../platform/errors';
import { parseJson } from '../../platform/validation';
import { decryptCredentials, encryptCredentials } from '../../platform/vault';
import {
  DEFAULT_REFRESH_LIFETIME,
  loadAccount,
  openAppSecret,
  sealAppSecret,
  sealTokens,
  type AccountRow,
} from './account';
import {
  beginAppRegistration,
  beginUserAuthorization,
  fetchUserInfo,
  pollAppRegistration,
  pollUserAuthorization,
  type DeviceStart,
} from './auth';
import { buildScopeRequest, recommendedUserScopes } from './scopes';
import type { Brand } from './types';

const SECOND = 1000;
const DEVICE_CODE = 'lark:device';

interface FlowRow {
  flow_id: string;
  kind: 'register' | 'authorize';
  generation: number;
  brand: Brand;
  poll_brand: Brand;
  switched: number;
  device_code_enc: string;
  user_code: string | null;
  verification_url: string;
  interval_ms: number;
  next_poll_at: number;
  expires_at: number;
  /** JSON: what to ask for once the Lark app exists, or the scopes that were asked for. */
  request: string;
}

const permissionsSchema = z.object({ sendAsUser: z.boolean(), extraScopes: z.array(z.string()) });
type Permissions = z.infer<typeof permissionsSchema>;

export const loadFlow = (env: Env): Promise<FlowRow | null> =>
  env.DB.prepare('SELECT * FROM lark_flow WHERE id = 1').first<FlowRow>();

export function describeFlow(flow: FlowRow | null): LarkConfirmation | null {
  if (!flow || flow.expires_at <= Date.now()) return null;
  return { step: flow.kind, url: flow.verification_url, userCode: flow.user_code, expiresAt: flow.expires_at };
}

export async function startConnect(env: Env, input: ConnectLarkInput): Promise<void> {
  const permissions = { sendAsUser: input.sendAsUser ?? false, extraScopes: input.extraScopes ?? [] };
  const row = await loadAccount(env);
  if (input.reauthorize && row?.app_id && row.app_secret_enc) return startAuthorization(env, row, permissions);
  const brand = input.brand ?? 'lark';
  await saveFlow(env, {
    kind: 'register',
    generation: row?.generation ?? 0,
    brand,
    // Registrations always start at Feishu, which then names the right service.
    pollBrand: 'feishu',
    start: await beginAppRegistration(env, brand),
    request: JSON.stringify(permissions),
  });
}

async function startAuthorization(env: Env, row: AccountRow, permissions: Permissions): Promise<void> {
  const scope = buildScopeRequest(await recommendedUserScopes(env, row.brand), {
    includeOptIn: permissions.sendAsUser,
    previous: row.scope,
    extra: permissions.extraScopes,
  });
  const appSecret = await openAppSecret(env, row.app_secret_enc!);
  await saveFlow(env, {
    kind: 'authorize',
    generation: row.generation,
    brand: row.brand,
    pollBrand: row.brand,
    start: await beginUserAuthorization(env, row.brand, row.app_id!, appSecret, scope),
    request: scope,
  });
}

async function saveFlow(
  env: Env,
  flow: {
    kind: FlowRow['kind'];
    generation: number;
    brand: Brand;
    pollBrand: Brand;
    start: DeviceStart;
    request: string;
  },
): Promise<void> {
  const { start } = flow;
  if (!start.verificationUrl.startsWith('https://') && !env.LARK_API_BASE) {
    throw new AppError('lark_failed', 'Lark returned an address that cannot be opened.', 502);
  }
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO lark_flow (id, flow_id, kind, generation, brand, poll_brand, device_code_enc, user_code,
       verification_url, interval_ms, next_poll_at, expires_at, request, created_at)
     VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
  )
    .bind(
      crypto.randomUUID(),
      flow.kind,
      flow.generation,
      flow.brand,
      flow.pollBrand,
      await encryptCredentials(env, DEVICE_CODE, { code: start.deviceCode }),
      start.userCode || null,
      start.verificationUrl,
      start.intervalSec * SECOND,
      now + start.intervalSec * SECOND,
      now + start.expiresInSec * SECOND,
      flow.request,
      now,
    )
    .run();
}

const deleteFlow = (env: Env, { flow_id: id }: FlowRow) =>
  env.DB.prepare('DELETE FROM lark_flow WHERE flow_id = ?1').bind(id).run();

export async function cancelConnect(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM lark_flow').run();
}

/**
 * Asks Lark at most once whether the user has confirmed, and never more often than Lark allows, even with several open
 * pages. Returns why the connection failed, or null.
 */
export async function pollConnect(env: Env): Promise<string | null> {
  const flow = await loadFlow(env);
  if (!flow) return null;
  const now = Date.now();
  if (flow.expires_at <= now) return fail(env, flow, 'The confirmation in Lark took too long. Start again.');
  if (flow.next_poll_at > now) return null;
  const claim = await env.DB.prepare('UPDATE lark_flow SET next_poll_at = ?1 WHERE flow_id = ?2 AND next_poll_at = ?3')
    .bind(now + flow.interval_ms, flow.flow_id, flow.next_poll_at)
    .run();
  if (claim.meta.changes !== 1) return null;

  try {
    const { code = '' } = await decryptCredentials(env, DEVICE_CODE, flow.device_code_enc);
    return await (flow.kind === 'register' ? advanceRegistration : advanceAuthorization)(env, flow, code);
  } catch (error) {
    // A network problem, for example. The next poll tries again until the confirmation expires.
    logUnexpected('lark.poll', error);
    return null;
  }
}

async function fail(env: Env, flow: FlowRow, message: string): Promise<string> {
  await deleteFlow(env, flow);
  return message;
}

/** Handles every answer that is not a success. */
async function wait(env: Env, flow: FlowRow, poll: { status: string; message?: string }): Promise<string | null> {
  const what = flow.kind === 'register' ? 'The new Lark app' : 'The access to Lark';
  switch (poll.status) {
    case 'denied':
      return fail(env, flow, `${what} was declined in Lark.`);
    case 'expired':
      return fail(env, flow, 'The confirmation in Lark took too long. Start again.');
    case 'error':
      return fail(env, flow, `${what} was refused by Lark (${poll.message ?? 'unknown reason'}).`);
    case 'slow_down': {
      const interval = Math.min(flow.interval_ms + 5 * SECOND, 60 * SECOND);
      await env.DB.prepare('UPDATE lark_flow SET interval_ms = ?1, next_poll_at = ?2 WHERE flow_id = ?3')
        .bind(interval, Date.now() + interval, flow.flow_id)
        .run();
      return null;
    }
    default:
      return null;
  }
}

const CHANGED = 'The Lark connection was changed in the meantime. Start again.';

async function advanceRegistration(env: Env, flow: FlowRow, deviceCode: string): Promise<string | null> {
  let poll = await pollAppRegistration(env, flow.poll_brand, deviceCode, !flow.switched);
  if (poll.status === 'switch_brand') {
    await env.DB.prepare('UPDATE lark_flow SET poll_brand = ?1, switched = 1 WHERE flow_id = ?2')
      .bind(poll.brand, flow.flow_id)
      .run();
    poll = await pollAppRegistration(env, poll.brand, deviceCode, false);
  }
  if (poll.status !== 'ok') return wait(env, flow, poll);

  const now = Date.now();
  const saved = await env.DB.prepare(
    `INSERT INTO lark_account (id, generation, status, brand, app_id, app_secret_enc, created_at, updated_at)
     VALUES (1, ?1 + 1, 'app_only', ?2, ?3, ?4, ?5, ?5)
     ON CONFLICT (id) DO UPDATE SET generation = ?1 + 1, status = 'app_only', brand = ?2, app_id = ?3, app_secret_enc = ?4,
       tokens_enc = NULL, access_expires_at = NULL, refresh_expires_at = NULL, bot_token_enc = NULL,
       bot_token_expires_at = NULL, open_id = NULL, user_name = NULL, email = NULL, avatar_url = NULL, tenant_key = NULL,
       scope = NULL, authorized_at = NULL, last_refresh_at = NULL, last_error = NULL, lease_id = NULL, lease_until = NULL,
       updated_at = ?5
     WHERE generation = ?1`,
  )
    .bind(flow.generation, poll.brand, poll.appId, await sealAppSecret(env, poll.appSecret), now)
    .run();
  if (saved.meta.changes !== 1) return fail(env, flow, CHANGED);
  const permissions = permissionsSchema.safeParse(parseJson(flow.request));
  // Lark has handed out the app and will not do so again. If the next request fails, the page offers to reauthorize.
  await deleteFlow(env, flow);
  try {
    const row = await loadAccount(env);
    await startAuthorization(env, row!, permissions.data ?? { sendAsUser: false, extraScopes: [] });
    return null;
  } catch (error) {
    logUnexpected('lark.authorize', error);
    return 'The Lark app was created, but Lark did not ask for its permissions. Reauthorize to continue.';
  }
}

async function advanceAuthorization(env: Env, flow: FlowRow, deviceCode: string): Promise<string | null> {
  const row = await loadAccount(env);
  if (row?.generation !== flow.generation || !row.app_id || !row.app_secret_enc) return fail(env, flow, CHANGED);
  const appSecret = await openAppSecret(env, row.app_secret_enc);
  const poll = await pollUserAuthorization(env, row.brand, row.app_id, appSecret, deviceCode);
  if (poll.status !== 'ok') return wait(env, flow, poll);

  // Lark has handed out the tokens and will not do so again, so a failure from here on ends this confirmation.
  await deleteFlow(env, flow);
  const user = await fetchUserInfo(env, row.brand, poll.accessToken).catch((error) => {
    logUnexpected('lark.profile', error);
    return null;
  });
  if (!user) return 'Lark gave access, but the profile could not be read. Reauthorize to try again.';
  const now = Date.now();
  const refreshLifetime = poll.refreshExpiresIn ? poll.refreshExpiresIn * SECOND : DEFAULT_REFRESH_LIFETIME;
  const accessExpiresAt = now + poll.expiresIn * SECOND;
  const saved = await env.DB.prepare(
    `UPDATE lark_account SET status = 'connected', generation = generation + 1, open_id = ?1, user_name = ?2, email = ?3,
       avatar_url = ?4, tenant_key = ?5, tokens_enc = ?6, access_expires_at = ?7, refresh_expires_at = ?8, scope = ?9,
       authorized_at = ?10, last_refresh_at = ?10, last_error = NULL, lease_id = NULL, lease_until = NULL,
       bot_token_enc = NULL, bot_token_expires_at = NULL, updated_at = ?10
     WHERE id = 1 AND generation = ?11`,
  )
    .bind(
      user.open_id,
      user.name ?? user.en_name ?? null,
      user.email ?? user.enterprise_email ?? null,
      user.avatar_thumb ?? user.avatar_url ?? null,
      user.tenant_key ?? null,
      await sealTokens(env, { access: poll.accessToken, refresh: poll.refreshToken ?? '' }),
      accessExpiresAt,
      poll.refreshToken ? now + refreshLifetime : accessExpiresAt,
      poll.scope ?? flow.request,
      now,
      flow.generation,
    )
    .run();
  return saved.meta.changes === 1 ? null : CHANGED;
}

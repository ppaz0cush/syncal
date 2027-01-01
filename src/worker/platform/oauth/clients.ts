/** The apps that ask for access. They introduce themselves, so nothing about them is trustworthy but their addresses. */
import { z } from 'zod';
import type { Env } from '../../env';
import { parseJson } from '../validation';
import { OAuthError } from './errors';
import { randomSecret, sameText, sha256 } from './secrets';

const SECOND = 1000;
const DAY = 86_400 * SECOND;

const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;

export interface OAuthClient {
  id: string;
  kind: 'registered' | 'document';
  secretHash: string | null;
  authMethod: (typeof AUTH_METHODS)[number];
  name: string | null;
  uri: string | null;
  redirectUris: string[];
}

interface ClientRow {
  id: string;
  kind: OAuthClient['kind'];
  secret_hash: string | null;
  auth_method: OAuthClient['authMethod'];
  name: string | null;
  uri: string | null;
  redirect_uris: string;
  metadata_expires_at: number | null;
}

const COLUMNS = 'id, kind, secret_hash, auth_method, name, uri, redirect_uris, metadata_expires_at';

const toClient = (row: ClientRow): OAuthClient => ({
  id: row.id,
  kind: row.kind,
  secretHash: row.secret_hash,
  authMethod: row.auth_method,
  name: row.name,
  uri: row.uri,
  redirectUris: z.array(z.string()).catch([]).parse(parseJson(row.redirect_uris)),
});

// --- Addresses --------------------------------------------------------------------------------------

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/**
 * Everything that a browser handles itself, passes on to another browser, or lets a website handle. What is left are the
 * schemes of desktop apps, such as "cursor".
 */
const REFUSED_SCHEMES =
  /^(about|blob|chrome|data|file|filesystem|ftps?|javascript|vbscript|view-source|wss?|.+-extension|web\+.*|ext\+.*|bitcoin|geo|im|ircs?|ircs6|magnet|mailto|matrix|mms|news|nntp|openpgp4fpr|sftp|sip|sms|smsto|ssh|tel|urn|webcal|wtai|xmpp|microsoft-edge.*|googlechromes?|firefox.*|brave|opera.*|x-safari-.*|intent|android-app|ms-.*|search-ms|shell)$/;

/** Returns what is wrong with an address that an app wants the answer to be sent to, or null. */
export function redirectUriProblem(uri: string): string | null {
  if (uri.length > 2000) return 'A redirect URI is too long';
  if (!URL.canParse(uri)) return 'A redirect URI is not valid';
  const url = new URL(uri);
  const scheme = url.protocol.slice(0, -1);
  if (uri.includes('#')) return 'A redirect URI must not contain a fragment';
  if (url.username || url.password) return 'A redirect URI must not contain credentials';
  if (scheme === 'https') return null;
  if (scheme === 'http') {
    return LOOPBACK.has(url.hostname) ? null : 'A redirect URI with http is only allowed for the own computer';
  }
  return REFUSED_SCHEMES.test(scheme) ? 'The scheme of a redirect URI is not allowed' : null;
}

/** Apps on the user's computer listen on a different port every time (RFC 8252). Everything else has to be equal. */
export function redirectUriMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  if (!URL.canParse(requested)) return false;
  const url = new URL(requested);
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname) || redirectUriProblem(requested)) return false;
  return registered.some((candidate) => {
    if (!URL.canParse(candidate)) return false;
    const known = new URL(candidate);
    return (
      known.protocol === 'http:' &&
      known.hostname === url.hostname &&
      known.pathname === url.pathname &&
      known.search === url.search
    );
  });
}

const redirectUris = (max: number) =>
  z
    .array(
      z.string().superRefine((uri, ctx) => {
        const problem = redirectUriProblem(uri);
        if (problem) ctx.addIssue({ code: 'custom', message: problem });
      }),
    )
    .min(1)
    .max(max);

/** Shown to the user, so without control characters and not long enough to push the facts away. */
const displayName = z
  .string()
  .transform(
    (name) =>
      name
        .replace(/[\p{Cc}\p{Cf}]/gu, '')
        .trim()
        .slice(0, 100) || null,
  )
  .nullable()
  .catch(null);
const httpsUrl = z
  .string()
  .max(500)
  .refine((url) => URL.canParse(url) && new URL(url).protocol === 'https:')
  .nullable()
  .catch(null);

// --- Registration by the app itself (RFC 7591) ------------------------------------------------------

const MAX_PER_NETWORK_AND_DAY = 20;
/** Registrations write to the database without a sign-in. This keeps them far below what the free plan allows. */
const MAX_PER_DAY = 500;

const registrationSchema = z.object({
  redirect_uris: redirectUris(10),
  token_endpoint_auth_method: z.enum(AUTH_METHODS).default('client_secret_basic'),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
  response_types: z.array(z.literal('code')).optional(),
  client_name: displayName.default(null),
  client_uri: httpsUrl.default(null),
});

/** `network` identifies where the request comes from, see clientKey(). */
export async function registerClient(env: Env, metadata: unknown, network: string): Promise<Record<string, unknown>> {
  const parsed = registrationSchema.safeParse(metadata);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const aboutUri = issue?.path[0] === 'redirect_uris';
    const description =
      issue?.code === 'custom' ? issue.message : `Not supported: ${issue?.path.join('.') || 'metadata'}`;
    throw new OAuthError(aboutUri ? 'invalid_redirect_uri' : 'invalid_client_metadata', description);
  }
  const now = Date.now();
  const source = sha256(network);
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(source_hash = ?1), 0) AS own FROM oauth_clients
     WHERE created_at > ?2 AND kind = 'registered'`,
  )
    .bind(source, now - DAY)
    .first<{ total: number; own: number }>();
  if ((recent?.own ?? 0) >= MAX_PER_NETWORK_AND_DAY || (recent?.total ?? 0) >= MAX_PER_DAY) {
    throw new OAuthError('temporarily_unavailable', 'Too many registrations. Try again tomorrow', 429);
  }

  const { token_endpoint_auth_method: method, redirect_uris: uris, client_name: name, client_uri: uri } = parsed.data;
  const id = `syncal_app_${crypto.randomUUID()}`;
  const secret = method === 'none' ? null : randomSecret('syncal_cs_');
  await env.DB.prepare(
    `INSERT INTO oauth_clients (id, kind, secret_hash, auth_method, name, uri, redirect_uris, source_hash, created_at)
     VALUES (?1, 'registered', ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  )
    .bind(id, secret && sha256(secret), method, name, uri, JSON.stringify(uris), source, now)
    .run();
  return {
    client_id: id,
    client_id_issued_at: Math.floor(now / SECOND),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    ...(name ? { client_name: name } : {}),
    ...(uri ? { client_uri: uri } : {}),
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: method,
  };
}

// --- Apps whose id is the address of their metadata -------------------------------------------------

const MAX_DOCUMENT_BYTES = 16_384;

const documentSchema = z.object({
  client_id: z.string(),
  redirect_uris: redirectUris(20),
  client_name: displayName.default(null),
  client_uri: httpsUrl.default(null),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});

/** Only public names with https, so that nobody can point this app at something internal. */
function isDocumentAddress(id: string): boolean {
  if (!URL.canParse(id)) return false;
  const url = new URL(id);
  return (
    url.href === id &&
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.port &&
    url.pathname !== '/' &&
    url.hostname.includes('.') &&
    !/^[\d.]+$/.test(url.hostname)
  );
}

const unreadable = (problem: string) => new OAuthError('invalid_client', `The description of the app ${problem}`);

async function fetchDocument(id: string): Promise<{ client: z.infer<typeof documentSchema>; lifetime: number }> {
  let text = '';
  let response: Response;
  try {
    response = await fetch(id, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw unreadable(`could not be read (HTTP ${response.status})`);
    }
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      if (text.length > MAX_DOCUMENT_BYTES) throw unreadable('is too long');
    }
  } catch (error) {
    throw error instanceof OAuthError ? error : unreadable('could not be read');
  }
  const parsed = documentSchema.safeParse(parseJson(text));
  if (!parsed.success) throw unreadable('is not valid');
  const {
    client_id: named,
    token_endpoint_auth_method: method,
    token_endpoint_auth_methods_supported: methods,
  } = parsed.data;
  if (named !== id) throw unreadable('belongs to another app');
  if (!(methods ?? [method ?? 'none']).includes('none')) throw unreadable('asks for a sign-in that is not supported');
  const maxAge = Number(/max-age=(\d+)/i.exec(response.headers.get('Cache-Control') ?? '')?.[1] ?? 3600);
  return { client: parsed.data, lifetime: Math.min(Math.max(maxAge, 300), 86_400) * SECOND };
}

async function readDocument(env: Env, id: string, cached: ClientRow | null): Promise<OAuthClient> {
  const now = Date.now();
  const expiresAt = cached?.metadata_expires_at ?? 0;
  if (cached && expiresAt > now) return toClient(cached);
  let document: Awaited<ReturnType<typeof fetchDocument>>;
  try {
    document = await fetchDocument(id);
  } catch (error) {
    if (cached && now - expiresAt < 7 * DAY) return toClient(cached);
    throw error;
  }
  const { client, lifetime } = document;
  const row = await env.DB.prepare(
    `INSERT INTO oauth_clients (id, kind, auth_method, name, uri, redirect_uris, metadata_expires_at, created_at)
     VALUES (?1, 'document', 'none', ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (id) DO UPDATE SET name = ?2, uri = ?3, redirect_uris = ?4, metadata_expires_at = ?5
     RETURNING ${COLUMNS}`,
  )
    .bind(id, client.client_name, client.client_uri, JSON.stringify(client.redirect_uris), now + lifetime, now)
    .first<ClientRow>();
  return toClient(row!);
}

// --- Looking up -------------------------------------------------------------------------------------

/** `refresh` reads the description of an app again when it is outdated. Only the signed-in user can cause that. */
export async function getClient(env: Env, id: string | null, { refresh = false } = {}): Promise<OAuthClient> {
  if (!id || id.length > 500) throw new OAuthError('invalid_client', 'The app did not say who it is', 401);
  const row = await env.DB.prepare(`SELECT ${COLUMNS} FROM oauth_clients WHERE id = ?1`).bind(id).first<ClientRow>();
  if (refresh && isDocumentAddress(id)) return readDocument(env, id, row);
  if (!row) throw new OAuthError('invalid_client', 'This app is not registered', 401);
  return toClient(row);
}

function readBasicAuth(header: string): { id: string; secret: string } {
  try {
    const decoded = atob(header.slice('Basic '.length).trim());
    const colon = decoded.indexOf(':');
    if (colon > 0) {
      const [id, secret] = [decoded.slice(0, colon), decoded.slice(colon + 1)].map(decodeURIComponent);
      return { id: id!, secret: secret! };
    }
  } catch {
    // Reported below.
  }
  throw new OAuthError('invalid_client', 'The Authorization header is not valid', 401);
}

/** For the endpoints that an app calls itself. */
export async function authenticateClient(env: Env, request: Request, form: URLSearchParams): Promise<OAuthClient> {
  const header = request.headers.get('Authorization');
  const basic = header && /^Basic /i.test(header) ? readBasicAuth(header) : null;
  const named = form.get('client_id');
  if (basic && named && basic.id !== named) throw new OAuthError('invalid_client', 'Two different apps are named', 401);
  const client = await getClient(env, basic?.id ?? named);
  if (client.authMethod === 'none') return client;
  const secret = basic?.secret ?? form.get('client_secret');
  if (!secret || !client.secretHash || !sameText(sha256(secret), client.secretHash)) {
    throw new OAuthError('invalid_client', 'The app could not prove who it is', 401);
  }
  return client;
}

/**
 * The part of an address that an app cannot invent: the host of a website, or else the scheme, which decides which program
 * gets the answer. After a scheme like "cursor:", the host is just text.
 */
export function hostOf(address: string): string {
  const url = new URL(address);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : url.protocol;
}

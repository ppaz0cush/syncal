import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClient } from '../../src/worker/platform/oauth/clients';
import { deleteExpiredAccess, disconnectAllApps, exchangeCode } from '../../src/worker/platform/oauth/tokens';
import { advance, DAY, HOUR, MINUTE, ORIGIN, request, resetApp, signedIn } from '../helpers/app';
import {
  appRequest,
  approve,
  authorizationOf,
  connectApp,
  exchange,
  fakeServer,
  message,
  postForm,
  postJson,
  REDIRECT,
  refresh,
  register,
  VERIFIER,
} from '../helpers/mcp';

let user: Awaited<ReturnType<typeof signedIn>>;

beforeEach(async () => {
  await resetApp();
  fakeServer('notes');
  fakeServer('mail');
  user = await signedIn();
});
afterEach(() => vi.unstubAllGlobals());

const preview = (body: object) => user('POST', '/mcp/authorize/preview', body);
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n'))!;
const ping = async (serverId: string, token: string) => (await message(serverId, token, 'ping')).status;

describe('discovery', () => {
  it('leads an app from the address of a server to the sign-in', async () => {
    const refused = await postJson('/mcp/notes', {});
    expect(refused.status).toBe(401);
    const address = /resource_metadata="([^"]+)"/.exec(refused.headers.get('WWW-Authenticate')!)![1]!;
    expect(address).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp/notes`);

    const resource = await appRequest(new URL(address).pathname);
    expect(resource.body).toMatchObject({
      resource: `${ORIGIN}/mcp/notes`,
      authorization_servers: [ORIGIN],
      scopes_supported: ['notes.read', 'notes.write'],
    });

    const { body } = await appRequest('/.well-known/oauth-authorization-server');
    expect(body).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
    expect(body.scopes_supported).toEqual(['notes.read', 'notes.write', 'mail.read', 'mail.write', 'offline_access']);
  });

  it('answers unknown addresses with JSON instead of the web app', async () => {
    for (const path of ['/mcp', '/mcp/', '/mcp/unknown', '/.well-known/openid-configuration']) {
      const { status, body } = await appRequest(path);
      expect([path, status, body.error]).toEqual([path, 404, 'not_found']);
    }
  });

  it('lets apps in a browser on other origins in, but without cookies', async () => {
    const { status, headers } = await appRequest('/mcp/notes', {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example', 'Access-Control-Request-Headers': 'authorization, mcp-method' },
    });
    expect(status).toBe(204);
    expect(headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(headers.get('Access-Control-Allow-Headers')).toBe('authorization, mcp-method');
    expect(headers.get('Access-Control-Allow-Credentials')).toBeNull();
    expect((await appRequest('/mcp/notes', { method: 'POST', headers: { Cookie: user.cookie } })).status).toBe(401);
  });
});

describe('registration', () => {
  it.each([
    'http://example.com/callback',
    'javascript:alert(1)',
    'data:text/html,x',
    'https://example.com/callback#part',
    'https://user:secret@example.com/callback',
    // A website can become the handler of these, or they open another browser.
    'web+claude://localhost:8080/callback',
    'matrix:callback',
    'microsoft-edge:https://evil.example/callback',
  ])('refuses the address %s', async (uri) => {
    const { status, body } = await postJson('/oauth/register', { redirect_uris: [uri] });
    expect([status, body.error]).toEqual([400, 'invalid_redirect_uri']);
  });

  it('accepts the scheme of a desktop app and gives a secret to an app that can keep one', async () => {
    const app = await register({
      redirect_uris: ['cursor://anysphere.cursor/callback'],
      token_endpoint_auth_method: 'client_secret_post',
    });
    expect(app.client_secret).toMatch(/^syncal_cs_/);
    const row = await env.DB.prepare('SELECT * FROM oauth_clients').first();
    expect(JSON.stringify(row)).not.toContain(app.client_secret);
  });

  it('is limited per network and day', async () => {
    const attempt = (ip: string) => postJson('/oauth/register', { redirect_uris: [REDIRECT] }, ip);
    for (let i = 1; i <= 20; i++) {
      // The binding allows ten per minute, which the fixed clock of the test does not pass.
      await env.DB.prepare(
        `INSERT INTO oauth_clients (id, kind, auth_method, redirect_uris, source_hash, created_at)
         SELECT ?1, 'registered', 'none', '[]', source_hash, ?2 FROM oauth_clients LIMIT 1`,
      )
        .bind(`copy-${i}`, Date.now())
        .run();
      if (i === 1) expect((await attempt('2001:db8:1:2::1')).status).toBe(201);
    }
    expect((await attempt('2001:db8:1:2:ffff::9')).status).toBe(429);
    expect((await attempt('198.51.100.7')).status).toBe(201);
    advance(DAY + MINUTE);
    expect((await attempt('2001:db8:1:2::1')).status).toBe(201);
  });
});

describe('the approval page', () => {
  it('shows who asks for what', async () => {
    const { client_id: id } = await register();
    const { body } = await preview(
      authorizationOf(id!, { resource: `${ORIGIN}/mcp/mail`, scope: 'mail.read notes.write' }),
    );
    expect(body).toEqual({
      kind: 'question',
      app: { name: 'Test app', verifiedHost: null, redirectHost: '127.0.0.1' },
      server: { id: 'mail', name: 'Server mail', description: 'A fake server.' },
      write: false,
    });
  });

  it('shows the scheme of a desktop app, not the host that it can invent', async () => {
    const uri = 'claude://localhost:8080/callback';
    const { client_id: id } = await register({ redirect_uris: [uri] });
    const { body } = await preview(authorizationOf(id!, { redirect_uri: uri, scope: 'notes.read' }));
    expect(body.app.redirectHost).toBe('claude:');
  });

  it('needs a session and a request of the web app itself', async () => {
    const body = authorizationOf((await register()).client_id!);
    for (const path of ['/mcp/authorize/preview', '/mcp/authorize/decide']) {
      expect((await request('POST', path, { body })).status).toBe(401);
      const headers = { Origin: 'https://evil.example' };
      expect((await request('POST', path, { body, cookie: user.cookie, headers })).status).toBe(403);
    }
    expect(await count('oauth_codes')).toBe(0);
  });

  it('never names an address that the app did not register', async () => {
    const { client_id: id } = await register();
    const bad = await preview(authorizationOf(id!, { redirect_uri: 'https://evil.example/callback' }));
    expect([bad.status, bad.body.error.code]).toEqual([400, 'invalid_redirect']);
    expect(JSON.stringify(bad.body)).not.toContain('evil.example');
    const unknown = await preview(authorizationOf('nobody'));
    expect([unknown.status, unknown.body.error.code]).toEqual([400, 'unknown_app']);
  });

  it('accepts another port on the own computer, but not another path', async () => {
    const { client_id: id } = await register();
    const ask = async (uri: string) =>
      (await preview(authorizationOf(id!, { redirect_uri: uri, scope: 'notes.read' }))).status;
    expect(await ask('http://127.0.0.1:51234/callback')).toBe(200);
    expect(await ask('http://127.0.0.1:51234/other')).toBe(400);
  });

  it('explains a request that it cannot fulfil, and lets the user decide whether to go back', async () => {
    const { client_id: id } = await register();
    const { body } = await preview(authorizationOf(id!, { code_challenge_method: 'plain', scope: 'notes.read' }));
    expect(body.kind).toBe('refused');
    const url = new URL(body.redirectTo);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      error: 'invalid_request',
      state: 'state-1',
      iss: ORIGIN,
    });
  });

  it('sends a refusal with the state and the issuer', async () => {
    const { client_id: id } = await register();
    const url = await approve(user, authorizationOf(id!, { scope: 'notes.read' }), { allow: false });
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      error: 'access_denied',
      state: 'state-1',
      iss: ORIGIN,
    });
    expect(url.searchParams.has('code')).toBe(false);
  });
});

describe('which server is meant', () => {
  const serverOf = async (overrides: Record<string, string>) => {
    const { client_id: id } = await register();
    const { body } = await preview(authorizationOf(id!, overrides));
    return body.kind === 'question' ? body.server.id : body.message;
  };

  it('is said by the resource, or else by the permissions', async () => {
    expect(await serverOf({ resource: `${ORIGIN}/mcp/mail` })).toBe('mail');
    expect(await serverOf({ resource: `${ORIGIN}/mcp/mail/` })).toBe('mail');
    // Some apps ask for every permission that they find.
    expect(await serverOf({ resource: `${ORIGIN}/mcp/mail`, scope: 'notes.read notes.write mail.read' })).toBe('mail');
    expect(await serverOf({ scope: 'notes.read' })).toBe('notes');
    expect(await serverOf({ resource: ORIGIN, scope: 'notes.read offline_access' })).toBe('notes');
  });

  it('is never guessed', async () => {
    expect(await serverOf({})).toContain('resource');
    expect(await serverOf({ scope: 'notes.read mail.read' })).toContain('resource');
    expect(await serverOf({ resource: 'https://other.example/mcp/mail' })).toContain('not an MCP server');
  });
});

describe('tokens', () => {
  it('work for the approved server only', async () => {
    const { access, scope } = await connectApp(user, 'notes');
    expect(scope).toBe('notes.read notes.write');
    expect(await ping('notes', access)).toBe(200);
    expect(await ping('mail', access)).toBe(401);
    const stored = JSON.stringify((await env.DB.prepare('SELECT * FROM oauth_tokens').all()).results);
    expect(stored).not.toContain(access);
  });

  it('end after an hour, and can be renewed', async () => {
    const app = await connectApp(user, 'notes');
    advance(HOUR + 1);
    expect(await ping('notes', app.access)).toBe(401);
    const { body } = await refresh(app.clientId, app.refresh);
    expect(await ping('notes', body.access_token)).toBe(200);
    expect(body.scope).toBe(app.scope);
  });

  it('need the code, the verifier, the address and the app of the approval', async () => {
    const { client_id: id } = await register();
    const { client_id: other } = await register();
    const attempt = async (overrides: Record<string, string>) => {
      const url = await approve(user, authorizationOf(id!, { scope: 'notes.read' }));
      const { body } = await exchange(id!, url.searchParams.get('code')!, overrides);
      return body.error ?? 'ok';
    };
    expect(await attempt({})).toBe('ok');
    expect(await attempt({ code_verifier: 'x'.repeat(64) })).toBe('invalid_grant');
    expect(await attempt({ redirect_uri: 'http://127.0.0.1/other' })).toBe('invalid_grant');
    expect(await attempt({ client_id: other! })).toBe('invalid_grant');
    expect(await attempt({ resource: `${ORIGIN}/mcp/mail` })).toBe('invalid_target');
  });

  it('are given once per code, and not after ten minutes', async () => {
    const { client_id: id } = await register();
    const codeOf = async () =>
      (await approve(user, authorizationOf(id!, { scope: 'notes.read' }))).searchParams.get('code')!;
    const code = await codeOf();
    const answers = await Promise.all([exchange(id!, code), exchange(id!, code)]);
    expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 400]);
    const late = await codeOf();
    advance(10 * MINUTE + 1);
    expect((await exchange(id!, late)).status).toBe(400);
  });

  it('of an app with a secret need the secret', async () => {
    const app = await register({ token_endpoint_auth_method: 'client_secret_basic' });
    const code = (await approve(user, authorizationOf(app.client_id!, { scope: 'notes.read' }))).searchParams.get(
      'code',
    )!;
    const ask = (secret: string) =>
      postForm(
        '/oauth/token',
        { grant_type: 'authorization_code', code, code_verifier: 'v'.repeat(64) },
        { Authorization: `Basic ${btoa(`${app.client_id}:${secret}`)}` },
      );
    expect((await ask('wrong')).status).toBe(401);
    expect((await ask(app.client_secret!)).status).toBe(200);
  });

  it('end for everybody when a used refresh token comes back later', async () => {
    const app = await connectApp(user, 'notes');
    const renewed = (await refresh(app.clientId, app.refresh)).body;
    // The answer got lost, and the app asks again at once.
    expect((await refresh(app.clientId, app.refresh)).status).toBe(200);
    advance(31_000);
    expect((await refresh(app.clientId, app.refresh)).body.error).toBe('invalid_grant');
    expect(await ping('notes', renewed.access_token)).toBe(401);
    expect((await refresh(app.clientId, renewed.refresh_token)).status).toBe(400);
  });

  it('end for everybody also when the copy is noticed weeks later', async () => {
    const second = await connectApp(user, 'notes');
    let copy = (await refresh(second.clientId, second.refresh)).body;
    for (let week = 0; week < 14; week++) {
      advance(7 * DAY);
      copy = (await refresh(second.clientId, copy.refresh_token)).body;
      await deleteExpiredAccess(env.DB);
    }
    expect(await ping('notes', copy.access_token)).toBe(200);
    expect((await refresh(second.clientId, second.refresh)).body.error).toBe('invalid_grant');
    expect(await ping('notes', copy.access_token)).toBe(401);
  });

  it('can be renewed for a year, then the user has to approve again', async () => {
    const app = await connectApp(user, 'notes');
    let token = app.refresh;
    for (let day = 0; day < 360; day += 80) {
      advance(80 * DAY);
      const { body } = await refresh(app.clientId, token);
      if (day < 320) token = body.refresh_token;
      else expect(body.error).toBe('invalid_grant');
    }
  });
});

describe('ending access', () => {
  it('works for one app, which can connect again with the same id', async () => {
    const first = await connectApp(user, 'notes');
    const second = await connectApp(user, 'mail', { write: false });
    const { body } = await user('GET', '/mcp/apps');
    expect(body.apps.map(({ access }: { access: unknown }) => access)).toEqual(
      expect.arrayContaining([
        [{ serverId: 'notes', name: 'Server notes', write: true }],
        [{ serverId: 'mail', name: 'Server mail', write: false }],
      ]),
    );

    expect((await user('DELETE', `/mcp/apps/${first.clientId}`)).status).toBe(200);
    expect(await ping('notes', first.access)).toBe(401);
    expect((await refresh(first.clientId, first.refresh)).status).toBe(400);
    expect(await ping('mail', second.access)).toBe(200);
    const again = await connectApp(user, 'notes', { clientId: first.clientId });
    expect(await ping('notes', again.access)).toBe(200);
  });

  it('works for an app that is known by its address', async () => {
    const id = 'https://app.example/oauth/client.json';
    vi.stubGlobal('fetch', async () =>
      Response.json({ client_id: id, client_name: 'Known app', redirect_uris: [REDIRECT] }),
    );
    await preview(authorizationOf(id, { scope: 'notes.read' }));
    const { access } = await connectApp(user, 'notes', { clientId: id });
    expect((await user('GET', '/mcp/apps')).body.apps[0]).toMatchObject({ id, host: 'app.example' });
    expect((await user('DELETE', `/mcp/apps/${encodeURIComponent(id)}`)).status).toBe(200);
    expect(await ping('notes', access)).toBe(401);
  });

  it('works for all apps at once', async () => {
    const apps = [await connectApp(user, 'notes'), await connectApp(user, 'mail')];
    await user('POST', '/mcp/apps/disconnect', {});
    for (const { clientId, refresh: token } of apps) expect((await refresh(clientId, token)).status).toBe(400);
    expect((await user('GET', '/mcp/apps')).body.apps).toEqual([]);
  });

  it('happens with a new password, also for an approval that is not finished', async () => {
    await env.DB.prepare('DELETE FROM auth_credential').run();
    const { headers } = await request('POST', '/auth/setup', {
      body: { setupToken: env.SETUP_TOKEN, password: 'first long password' },
    });
    const cookie = headers.get('Set-Cookie')!.split(';')[0]!;
    const app = await connectApp(user, 'notes');
    const code = (await approve(user, authorizationOf(app.clientId, { scope: 'notes.read' }))).searchParams.get(
      'code',
    )!;
    const change = (currentPassword: string) =>
      request('POST', '/auth/password', { cookie, body: { currentPassword, newPassword: 'second long password' } });
    expect((await change('wrong password')).status).toBe(403);
    expect(await ping('notes', app.access)).toBe(200);
    expect((await change('first long password')).status).toBe(200);
    expect(await ping('notes', app.access)).toBe(401);
    expect((await refresh(app.clientId, app.refresh)).status).toBe(400);
    expect((await exchange(app.clientId, code)).status).toBe(400);
  });

  it('also stops an exchange that has already begun', async () => {
    const { client_id: id } = await register();
    const url = await approve(user, authorizationOf(id!, { scope: 'notes.read' }));
    const form = new URLSearchParams({ code: url.searchParams.get('code')!, code_verifier: VERIFIER });
    const client = await getClient(env, id!);
    const DB = new Proxy(env.DB, {
      get: (db, key) => {
        if (key !== 'batch') return Reflect.get(db, key).bind(db);
        return async (statements: D1PreparedStatement[]) => {
          await db.batch(disconnectAllApps(db));
          return db.batch(statements);
        };
      },
    });
    await expect(exchangeCode({ ...env, DB }, client, ORIGIN, form)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect([await count('oauth_grants'), await count('oauth_tokens')]).toEqual([0, 0]);
  });

  it('works for the app itself, but not for another one', async () => {
    const app = await connectApp(user, 'notes');
    const { client_id: other } = await register();
    await postForm('/oauth/revoke', { client_id: other!, token: app.refresh });
    expect(await ping('notes', app.access)).toBe(200);
    expect((await postForm('/oauth/revoke', { client_id: app.clientId, token: app.refresh })).status).toBe(200);
    expect(await ping('notes', app.access)).toBe(401);
  });
});

describe('apps that are known by their address', () => {
  const id = 'https://app.example/oauth/client.json';
  const describeApp = (document: object, headers: HeadersInit = {}) => {
    const fetch = vi.fn(async () => Response.json(document, { headers }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };

  it('are shown with a proven host, and read again only when outdated', async () => {
    const fetch = describeApp({ client_id: id, redirect_uris: [REDIRECT] }, { 'Cache-Control': 'max-age=3600' });
    const ask = () => preview(authorizationOf(id, { scope: 'notes.read' }));
    expect((await ask()).body.app).toEqual({ name: null, verifiedHost: 'app.example', redirectHost: '127.0.0.1' });
    await ask();
    expect(fetch).toHaveBeenCalledTimes(1);
    advance(HOUR + 1);
    fetch.mockRejectedValueOnce(new Error('offline'));
    expect((await ask()).status).toBe(200);
  });

  it.each([
    { client_id: 'https://other.example/client.json', redirect_uris: [REDIRECT] },
    { client_id: id, redirect_uris: ['javascript:alert(1)'] },
    { client_id: id, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'private_key_jwt' },
    { client_id: id },
  ])('are refused with the description %j', async (document) => {
    describeApp(document);
    expect((await preview(authorizationOf(id))).body.error.code).toBe('unknown_app');
  });

  it.each([
    'https://127.0.0.1/c.json',
    'https://internal/c.json',
    'http://app.example/c.json',
    'https://app.example:8443/c',
  ])('are not looked up at %s', async (address) => {
    const fetch = describeApp({});
    expect((await preview(authorizationOf(address))).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('are never looked up for somebody who is not signed in', async () => {
    const fetch = describeApp({ client_id: id, redirect_uris: [REDIRECT] });
    expect((await exchange(id, 'code')).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

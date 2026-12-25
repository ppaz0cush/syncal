import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthGuard } from '../../src/worker/platform/auth-guard';
import { hashPassword } from '../../src/worker/platform/password';
import { createSession } from '../../src/worker/platform/sessions';
import { advance, cookieOf, DAY, HOUR, MINUTE, request, resetApp, signedIn, START } from '../helpers/app';

beforeEach(resetApp);

const PASSWORD = 'correct horse battery';
const SETUP = { setupToken: 'test-setup-token', password: PASSWORD };

const setup = (body: unknown = SETUP) => request('POST', '/auth/setup', { body });
const login = (password = PASSWORD, ip = '203.0.113.1') =>
  request('POST', '/auth/login', { body: { password }, headers: { 'CF-Connecting-IP': ip } });
const state = async (cookie?: string) => (await request('GET', '/auth/state', cookie ? { cookie } : {})).body;
const isSignedIn = async (cookie: string) => (await request('GET', '/settings', { cookie })).status === 200;

describe('setup', () => {
  it('sets the password once and signs in', async () => {
    expect(await state()).toEqual({ configured: false, authenticated: false });
    expect((await login()).body.error.code).toBe('not_configured');

    const response = await setup();
    expect(response).toMatchObject({ status: 200, body: { configured: true, authenticated: true } });
    expect(await state(cookieOf(response))).toEqual({ configured: true, authenticated: true });
    expect(await state()).toEqual({ configured: true, authenticated: false });

    expect(await setup({ ...SETUP, password: 'another password' })).toMatchObject({
      status: 409,
      body: { error: { code: 'already_configured' } },
    });
    expect((await login()).status).toBe(200);
  });

  it('needs the setup token and a long password', async () => {
    expect(await setup({ ...SETUP, setupToken: 'wrong' })).toMatchObject({
      status: 403,
      body: { error: { code: 'invalid_setup_token' } },
    });
    expect(await setup({ ...SETUP, password: 'too short' })).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_input', details: [{ path: 'password' }] } },
    });
    expect(await state()).toEqual({ configured: false, authenticated: false });
  });

  it('accepts only one of several simultaneous requests', async () => {
    const passwords = ['first password', 'second password', 'third password'];
    const answers = await Promise.all(passwords.map((password) => setup({ ...SETUP, password })));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    const winner = passwords[answers.findIndex(({ status }) => status === 200)]!;
    expect((await login(winner)).status).toBe(200);
  });

  it('is not possible without the secret', async () => {
    const result = await runInDurableObject(env.AUTH_GUARD.getByName('main'), (_instance, ctx) =>
      new AuthGuard(ctx, { ...env, SETUP_TOKEN: undefined }).setup(
        { setupToken: 'undefined', password: PASSWORD },
        { client: 'a', userAgent: null },
      ),
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'setup_unavailable' } });
  });
});

describe('login', () => {
  it('protects the cookie and stores only a hash of its value', async () => {
    await setup();
    const response = await login();
    expect(response.headers.get('Set-Cookie')).toMatch(
      /^__Host-syncal_session=[\w-]{43}; Max-Age=7776000; Path=\/; HttpOnly; Secure; SameSite=Strict$/,
    );

    const token = cookieOf(response).split('=')[1]!;
    const { results } = await env.DB.prepare('SELECT * FROM sessions').all();
    expect(results.map((row) => row.token_hash)).toContain(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(results)).not.toContain(token);
  });

  it('rejects a wrong password and an unknown cookie', async () => {
    await setup();
    const response = await login('wrong password');
    expect(response).toMatchObject({ status: 403, body: { error: { code: 'invalid_password' } } });
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(await isSignedIn('__Host-syncal_session=invented')).toBe(false);
  });

  it('strengthens an old hash without changing the password', async () => {
    await setup();
    const storedHash = () => env.DB.prepare('SELECT password_hash FROM auth_credential').first<string>('password_hash');
    const weak = hashPassword(PASSWORD, { N: 2 ** 10, r: 8, p: 1 });
    await env.DB.prepare('UPDATE auth_credential SET password_hash = ?').bind(weak).run();

    expect((await login('wrong password')).status).toBe(403);
    expect(await storedHash()).toBe(weak);
    expect(await isSignedIn(cookieOf(await login()))).toBe(true);
    const strong = await storedHash();
    expect(strong).toMatch(/^scrypt\$16384\$8\$5\$/);
    expect((await login()).status).toBe(200);
    expect(await storedHash()).toBe(strong);
  });

  it('stops checking passwords after too many failures, even the correct one', async () => {
    await setup();
    // At the same time, so that none of them can slip through before the others are counted.
    const guesses = await Promise.all(Array.from({ length: 8 }, () => login('wrong password')));
    expect(guesses.map(({ status }) => status).sort()).toEqual([403, 403, 403, 403, 403, 429, 429, 429]);
    expect(await login()).toMatchObject({
      status: 429,
      body: { error: { code: 'too_many_attempts', details: { retryAfterSeconds: 30 } } },
    });
    expect((await login(PASSWORD, '203.0.113.2')).status).toBe(200);
    advance(30_000);
    expect((await login()).status).toBe(200);
  });

  it('counts wrong setup tokens and wrong current passwords as well', async () => {
    for (let i = 0; i < 5; i++) await setup({ ...SETUP, setupToken: 'wrong' });
    expect((await setup()).status).toBe(429);

    advance(MINUTE);
    const cookie = cookieOf(await setup());
    const change = (currentPassword: string) =>
      request('POST', '/auth/password', { cookie, body: { currentPassword, newPassword: 'a new password' } });
    for (let i = 0; i < 5; i++) expect((await change('wrong password')).status).toBe(403);
    expect((await change(PASSWORD)).status).toBe(429);
  });
});

describe('sessions', () => {
  it('end with a logout', async () => {
    await setup();
    const [first, second] = [cookieOf(await login()), cookieOf(await login())];
    const response = await request('POST', '/auth/logout', { cookie: first });
    expect(response).toMatchObject({ status: 200, body: { configured: true, authenticated: false } });
    expect(response.headers.get('Set-Cookie')).toMatch(/^__Host-syncal_session=; Max-Age=0; Path=\/;.*Secure/);
    expect(await isSignedIn(first)).toBe(false);
    expect(await isSignedIn(second)).toBe(true);
  });

  it('are all closed except the current one when the password changes', async () => {
    const current = cookieOf(await setup());
    const other = cookieOf(await login());
    const change = await request('POST', '/auth/password', {
      cookie: current,
      body: { currentPassword: PASSWORD, newPassword: 'a new password' },
    });
    expect(change).toMatchObject({ status: 200, body: { ok: true } });
    expect(await isSignedIn(current)).toBe(true);
    expect(await isSignedIn(other)).toBe(false);
    expect((await login()).status).toBe(403);
    expect((await login('a new password')).status).toBe(200);
  });

  it('cannot be opened with a password that was replaced while it was being checked', async () => {
    await signedIn();
    expect(await createSession(env.DB, 'hash of the old password', null)).toBeNull();
  });

  it('can be listed and revoked', async () => {
    const [here, phone, tablet] = [await signedIn(), await signedIn(), await signedIn()];
    const { body } = await here('GET', '/auth/sessions');
    expect(body.sessions).toHaveLength(3);
    const own = body.sessions.filter((session: any) => session.current);
    expect(own).toEqual([
      expect.objectContaining({ userAgent: 'test', createdAt: START, lastSeenAt: START, expiresAt: START + 30 * DAY }),
    ]);

    const phoneId = (await phone('GET', '/auth/sessions')).body.sessions.find((session: any) => session.current).id;
    expect((await here('DELETE', `/auth/sessions/${phoneId}`)).body).toEqual({ ok: true });
    expect((await here('DELETE', `/auth/sessions/${phoneId}`)).status).toBe(404);
    expect((await phone('GET', '/settings')).status).toBe(401);
    expect((await tablet('GET', '/settings')).status).toBe(200);

    expect((await here('POST', '/auth/sessions/revoke-others')).body).toEqual({ ok: true });
    expect((await tablet('GET', '/settings')).status).toBe(401);
    expect((await here('GET', '/settings')).status).toBe(200);
  });

  it('expire after 30 days without use', async () => {
    const [active, idle] = [await signedIn(), await signedIn()];
    advance(29 * DAY);
    expect((await active('GET', '/settings')).status).toBe(200);
    advance(DAY);
    expect((await active('GET', '/settings')).status).toBe(200);
    expect((await idle('GET', '/settings')).status).toBe(401);
  });

  it('expire after 90 days in any case', async () => {
    const call = await signedIn();
    for (let day = 20; day < 90; day += 20) {
      advance(20 * DAY);
      expect((await call('GET', '/settings')).status).toBe(200);
    }
    advance(10 * DAY - 1);
    expect((await call('GET', '/settings')).status).toBe(200);
    advance(1);
    expect((await call('GET', '/settings')).status).toBe(401);
  });

  it('record their use at most once per hour', async () => {
    const call = await signedIn();
    const lastSeen = () => env.DB.prepare('SELECT last_seen_at FROM sessions').first<number>('last_seen_at');
    advance(HOUR - 1);
    await call('GET', '/settings');
    expect(await lastSeen()).toBe(START);
    advance(1);
    await call('GET', '/settings');
    expect(await lastSeen()).toBe(START + HOUR);
  });
});

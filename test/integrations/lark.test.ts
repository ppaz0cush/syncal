import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LarkState } from '../../src/shared/mcp/lark';
import worker from '../../src/worker/index';
import {
  getBotAccessToken,
  getUserAccessToken,
  loadAccount,
  reencryptAccount,
} from '../../src/worker/integrations/lark/account';
import { larkServer } from '../../src/worker/mcp-servers/lark';
import { registerMcpServer } from '../../src/worker/platform/registry';
import { advance, DAY, HOUR, resetApp, signedIn } from '../helpers/app';
import { connectApp, message } from '../helpers/mcp';
import { FakeLarkService } from './fake-lark-service';

const TOKEN = '/oauth/v3/token';
const REGISTRATION = '/oauth/v1/app/registration';

let lark: FakeLarkService;
let user: Awaited<ReturnType<typeof signedIn>>;

beforeEach(async () => {
  await resetApp();
  registerMcpServer(larkServer);
  lark = new FakeLarkService();
  user = await signedIn();
});
afterEach(() => vi.unstubAllGlobals());

async function act(name: string, input: object = {}): Promise<LarkState> {
  const { status, body } = await user('POST', `/mcp/servers/lark/actions/${name}`, input);
  if (status !== 200) throw new Error(JSON.stringify(body));
  return body;
}

/** Waits as long as Lark asks for, then looks again. */
const poll = () => {
  advance(5000);
  return act('state');
};

async function connect(): Promise<void> {
  await act('connect', { brand: lark.brand });
  lark.confirmed = true;
  await poll();
  expect((await poll()).account.status).toBe('connected');
}

const background = { waitUntil: () => undefined };
const accessToken = async (options = {}) => (await getUserAccessToken(env, background, options)).token;

describe('connecting', () => {
  it('takes two confirmations and stores every secret encrypted', async () => {
    const first = await act('connect');
    expect(first.confirmation).toMatchObject({
      step: 'register',
      url: 'https://open.larksuite.com/page/launcher?user_code=USER-1',
      userCode: 'USER-1',
    });
    expect((await poll()).confirmation?.step).toBe('register');

    lark.confirmed = true;
    const second = await poll();
    expect(second.account.status).toBe('app_only');
    expect(second.confirmation).toMatchObject({ step: 'authorize', url: 'https://accounts.example/confirm' });
    const { scope } = lark.calls.find(({ path }) => path === '/oauth/v1/device_authorization')!.body;
    expect(scope).toContain('offline_access');
    expect(scope).not.toContain('im:message.send_as_user');

    const last = await poll();
    expect(last).toMatchObject({
      account: { status: 'connected', userName: 'Test User', email: 'me@example.test' },
      confirmation: null,
      failure: null,
    });
    const stored = JSON.stringify(await loadAccount(env)) + JSON.stringify(last);
    for (const secret of ['APP_SECRET', 'ACCESS_1', 'REFRESH_1']) expect(stored).not.toContain(secret);
  });

  it('works for Feishu too', async () => {
    lark.brand = 'feishu';
    await connect();
    expect(await loadAccount(env)).toMatchObject({ brand: 'feishu', status: 'connected' });
  });

  it('asks Lark no more often than allowed, also with two open pages', async () => {
    await act('connect');
    await act('state');
    expect(lark.count(REGISTRATION)).toBe(1);
    advance(5000);
    await Promise.all([act('state'), act('state')]);
    expect(lark.count(REGISTRATION)).toBe(2);
    lark.on(REGISTRATION, () => Response.json({ error: 'slow_down' }));
    await poll();
    await poll();
    expect(lark.count(REGISTRATION)).toBe(3);
  });

  it('says why it failed, without the text of Lark', async () => {
    await act('connect');
    lark.on(REGISTRATION, () => Response.json({ error: 'access_denied', error_description: 'DEVICE_1 denied' }));
    const denied = await poll();
    expect(denied).toMatchObject({ confirmation: null, failure: expect.stringContaining('declined') });
    lark.off(REGISTRATION);
    await act('connect');
    lark.on(REGISTRATION, () => Response.json({ error: 'server_error', error_description: 'DEVICE_1 broke' }));
    const { failure } = await poll();
    expect(failure).toContain('server_error');
    expect(failure).not.toContain('DEVICE_1');
  });

  it('survives a network problem, and keeps the new Lark app if the second step cannot start', async () => {
    await act('connect');
    lark.on(REGISTRATION, () => Promise.reject(new TypeError('offline')));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await poll()).confirmation).not.toBeNull();
    lark.off(REGISTRATION);
    lark.confirmed = true;
    lark.on('/oauth/v1/device_authorization', () => Response.json({ error: 'busy' }, { status: 503 }));
    expect(await poll()).toMatchObject({
      account: { status: 'app_only' },
      failure: expect.stringContaining('Reauthorize'),
    });
    lark.off('/oauth/v1/device_authorization');
    await act('connect', { reauthorize: true });
    expect((await poll()).account.status).toBe('connected');
  });

  it('asks for more permissions without losing the earlier ones', async () => {
    await connect();
    await act('connect', { reauthorize: true, sendAsUser: true, extraScopes: ['im:chat:readonly'] });
    const { scope } = lark.calls.findLast(({ path }) => path === '/oauth/v1/device_authorization')!.body;
    expect(scope.split(' ')).toEqual(expect.arrayContaining(['im:message.send_as_user', 'im:chat:readonly']));
    expect(await accessToken()).toBe('ACCESS_1');
  });

  it('takes the permission to send messages back when the user wants that', async () => {
    lark.on(TOKEN, () =>
      Response.json({ ...lark.tokens(), scope: 'offline_access im:chat:read im:message.send_as_user' }),
    );
    await connect();
    expect((await act('state')).account.canSendAsUser).toBe(true);
    await act('connect', { reauthorize: true, sendAsUser: false });
    const { scope } = lark.calls.findLast(({ path }) => path === '/oauth/v1/device_authorization')!.body;
    expect(scope).toContain('im:chat:read');
    expect(scope).not.toContain('send_as_user');
  });
});

describe('the access token', () => {
  it('is renewed once, however many requests need it', async () => {
    await connect();
    advance(3 * HOUR);
    const tokens = await Promise.all([accessToken(), accessToken(), accessToken()]);
    expect(new Set(tokens)).toEqual(new Set(['ACCESS_2']));
    expect(await accessToken({ force: true, rejected: 'ACCESS_1' })).toBe('ACCESS_2');
    expect(lark.refreshToken).toBe('REFRESH_2');
  });

  it('is kept after a temporary problem', async () => {
    await connect();
    advance(3 * HOUR);
    lark.on(TOKEN, () => Response.json({ code: 500, msg: 'REFRESH_1' }, { status: 500 }));
    await expect(accessToken()).rejects.toMatchObject({ code: 'lark_unavailable' });
    expect((await act('state')).account).toMatchObject({
      status: 'connected',
      lastError: expect.stringContaining('500'),
    });
    expect(JSON.stringify(await loadAccount(env))).not.toContain('REFRESH_1');
    lark.off(TOKEN);
    expect(await accessToken()).toBe('ACCESS_2');
  });

  it('needs the user again when Lark refuses for good', async () => {
    await connect();
    advance(3 * HOUR);
    lark.on(TOKEN, () => Response.json({ code: 20037, msg: 'expired' }));
    await expect(accessToken()).rejects.toMatchObject({ code: 'lark_not_connected' });
    expect((await act('state')).account.status).toBe('reauth_required');
  });

  it('is renewed by the hourly job only when Lark would forget it soon', async () => {
    await connect();
    const hourly = async () => {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController(), env, ctx);
      await waitOnExecutionContext(ctx);
    };
    const before = lark.count(TOKEN);
    advance(3 * DAY);
    await hourly();
    expect(lark.count(TOKEN)).toBe(before);
    advance(DAY + HOUR);
    await hourly();
    expect(lark.count(TOKEN)).toBe(before + 1);
    advance(5 * DAY);
    await hourly();
    expect(await accessToken()).toBe('ACCESS_3');
  });

  it('survives a change of the encryption key, even during a renewal', async () => {
    await connect();
    const rotated = {
      ...env,
      ENCRYPTION_KEY_PREVIOUS: env.ENCRYPTION_KEY,
      ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    };
    await getBotAccessToken(env);
    advance(3 * HOUR);
    // The renewal stores a new refresh token after the old one was read, and before it is written back.
    const DB = new Proxy(env.DB, {
      get: (db, key) => {
        if (key !== 'prepare') return Reflect.get(db, key);
        return (sql: string) => {
          const statement = db.prepare(sql);
          if (!sql.startsWith('UPDATE lark_account SET tokens_enc = ?2')) return statement;
          const run = async (values: unknown[]) => {
            await getUserAccessToken(rotated, background);
            return statement.bind(...values).run();
          };
          return { bind: (...values: unknown[]) => ({ run: () => run(values) }) };
        };
      },
    });
    await reencryptAccount({ ...rotated, DB });
    expect(lark.refreshToken).toBe('REFRESH_2');
    await reencryptAccount(rotated);
    const { ENCRYPTION_KEY_PREVIOUS: _, ...finished } = rotated;
    expect((await getBotAccessToken(finished as typeof env)).token).toBe('BOT_1');
    advance(3 * HOUR);
    expect((await getUserAccessToken(finished as typeof env, background)).token).toBe('ACCESS_3');
  });

  it('is deleted when the user disconnects, even if Lark does not answer', async () => {
    await connect();
    lark.on('/oauth/v1/revoke', () => Promise.reject(new TypeError('offline')));
    expect((await act('disconnect')).account.status).toBe('disconnected');
    expect(lark.calls.at(-1)!.body.token).toBe('REFRESH_1');
    expect(await loadAccount(env)).toMatchObject({ app_secret_enc: null, tokens_enc: null, user_name: null });
  });
});

describe('a call of an app', () => {
  const EVENTS = '/open-apis/calendar/v4/calendars/c_1/events';
  let token: string;

  beforeEach(async () => {
    token = (await connectApp(user, 'lark')).access;
  });
  const callTool = async (name: string, args: object) => {
    const { body } = await message('lark', token, 'tools/call', { name, arguments: args });
    return { isError: body.result.isError === true, text: body.result.content[0].text as string };
  };
  const write = (path = '/open-apis/im/v1/messages') => callTool('lark_api_write', { method: 'POST', path, body: {} });

  it('says what to do when Lark is not connected', async () => {
    expect(await callTool('lark_me', {})).toMatchObject({
      isError: true,
      text: expect.stringContaining('connect it in syncal'),
    });
  });

  it('is repeated after a refused token or a rate limit, because Lark has done nothing then', async () => {
    await connect();
    const answers = [{ code: 99991668 }, { code: 99991400 }, { code: 0, data: { message_id: 'om_1' } }];
    lark.on('/open-apis/im/v1/messages', () => Response.json(answers.shift()));
    expect(await write()).toMatchObject({ isError: false, text: expect.stringContaining('om_1') });
  });

  it.each([
    ['no answer', () => Promise.reject(new TypeError('offline'))],
    ['a server error', () => Response.json({ code: 1, msg: 'broken' }, { status: 500 })],
    ['an unreadable answer', () => new Response('{"code":', { headers: { 'Content-Type': 'application/json' } })],
  ])('is not repeated after %s, and the AI model is told to look first', async (_, answer) => {
    await connect();
    lark.on('/open-apis/im/v1/messages', answer);
    expect(await write()).toMatchObject({
      isError: true,
      text: expect.stringContaining('not known whether Lark applied'),
    });
    expect(lark.count('/open-apis/im/v1/messages')).toBe(1);
  });

  it('names a missing permission and where to grant it', async () => {
    await connect();
    lark.on('/open-apis/im/v1/messages', () =>
      Response.json({
        code: 99991679,
        msg: 'denied',
        error: { permission_violations: [{ subject: 'im:chat:readonly' }] },
      }),
    );
    const { text } = await write();
    expect(text).toContain('https://syncal.test/apps?add_scopes=im%3Achat%3Areadonly');
    expect(text).not.toContain('not known');
  });

  it('that fails half-way says what is done already', async () => {
    await connect();
    lark
      .on('/open-apis/calendar/v4/calendars/primary', () =>
        Response.json({ code: 0, data: { calendar: { calendar_id: 'c_1' } } }),
      )
      .on(EVENTS, () => Response.json({ code: 0, data: { event: { event_id: 'evt_1' } } }))
      .on(`${EVENTS}/evt_1/attendees`, () => Promise.reject(new TypeError('offline')));
    const { isError, text } = await callTool('lark_calendar_create_event', {
      summary: 'Meeting',
      start: '2070-01-02T09:00:00+07:00',
      end: '2070-01-02T10:00:00+07:00',
      open_ids: ['ou_2'],
      calendar_id: 'c_1',
    });
    expect(isError).toBe(true);
    expect(text).toContain('The event evt_1 was created.');
    expect(text).toContain('Do not repeat the finished part.');
  });

  it('that fails at its first step does not claim that something is done', async () => {
    await connect();
    lark.on(`${EVENTS}/evt_1/attendees`, () => Promise.reject(new TypeError('offline')));
    const args = { event_id: 'evt_1', calendar_id: 'c_1', add_open_ids: ['ou_2'] };
    const { text } = await callTool('lark_calendar_update_event', args);
    expect(text).toContain('not known whether Lark applied');
    expect(text).not.toMatch(/Nothing was changed|finished part/);
  });

  it('cannot leave the Lark API', async () => {
    await connect();
    const before = lark.calls.length;
    for (const path of ['/open-apis/../x', '/open-apis//im', '/open-apis/im/%2e%2e/x', '/other', '/open-apis/im/:id']) {
      expect((await callTool('lark_api_read', { path })).isError).toBe(true);
    }
    expect(lark.calls).toHaveLength(before);
  });
});

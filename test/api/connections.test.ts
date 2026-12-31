import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageReport } from '../../src/shared/usage';
import type { AutomationDefinition } from '../../src/worker/platform/definitions';
import { advance, HOUR, resetApp, runAlarm, signedIn, START } from '../helpers/app';
import { fakeAutomation, fakeIntegration, type FakeClient, type FakeConfig } from '../helpers/fakes';

let call: Awaited<ReturnType<typeof signedIn>>;

beforeEach(async () => {
  await resetApp();
  call = await signedIn();
});

const TOKEN = 'token-of-the-first-account';
const connect = (name = 'Personal', token = TOKEN, integration = 'mailbox') =>
  call('POST', '/connections', { integration, name, credentials: { token, server: 'mail.test' } });
const list = async () => (await call('GET', '/connections')).body.connections;
const useConnection = (connectionId: string, greeting = 'Hello') =>
  call('PUT', '/automations/greeter/config', { config: { greeting, connectionId } });

describe('creating a connection', () => {
  it('tests it and keeps the credentials to itself', async () => {
    fakeIntegration();
    const { status, body } = await connect();
    expect(status).toBe(200);
    expect(body).toEqual({
      id: expect.any(String),
      integration: 'mailbox',
      name: 'Personal',
      accountLabel: 'me@example.test',
      status: 'ok',
      statusMessage: 'Works',
      lastCheckedAt: START,
      createdAt: START,
      updatedAt: START,
      usedBy: [],
    });
    expect(await list()).toEqual([body]);
  });

  it('saves it even when the test fails, without showing unexpected errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeIntegration();
    expect((await connect('Revoked', 'revoked')).body).toMatchObject({ status: 'auth_error', statusMessage: 'Mailbox: auth' });
    const broken = await connect('Broken', 'broken');
    expect(broken.body.status).toBe('error');
    expect(broken.body.statusMessage).not.toContain('broken');
    expect(log).toHaveBeenCalled();
    expect(await list()).toHaveLength(2);
  });

  it('accepts exactly the fields of the integration', async () => {
    fakeIntegration();
    const create = async (credentials: unknown, integration = 'mailbox') =>
      (await call('POST', '/connections', { integration, name: 'Personal', credentials })).body.error;
    expect(await create({ token: 'a' })).toMatchObject({ details: [{ path: 'credentials.server' }] });
    expect(await create({ token: 'a', server: ' ' })).toMatchObject({ details: [{ path: 'credentials.server' }] });
    expect(await create({ token: 'a', server: 'b', constructor: 'c' })).toMatchObject({
      code: 'invalid_input',
      details: [{ path: 'credentials.constructor' }],
    });
    expect(await create({ token: 'a', server: 'b' }, 'unknown')).toMatchObject({ details: [{ path: 'integration' }] });
    expect(await list()).toEqual([]);
  });

  it('needs a name that is unique within the integration', async () => {
    fakeIntegration();
    fakeIntegration({ id: 'other', name: 'Other' });
    expect((await connect()).status).toBe(200);
    expect(await connect()).toMatchObject({ status: 409, body: { error: { code: 'name_taken' } } });
    expect((await connect('Personal', TOKEN, 'other')).status).toBe(200);
    const work = (await connect('Work')).body;
    expect((await call('PATCH', `/connections/${work.id}`, { name: 'Personal' })).body.error.code).toBe('name_taken');
    expect((await call('PATCH', `/connections/${work.id}`, { name: 'Office' })).body.name).toBe('Office');
  });
});

describe('credentials', () => {
  it('never appear in a response or in readable form in the database', async () => {
    fakeIntegration();
    fakeAutomation();
    const answers: unknown[] = [];
    const created = await connect();
    const { id } = created.body;
    answers.push(created.body, (await useConnection(id)).body);
    answers.push((await call('PATCH', `/connections/${id}`, { credentials: { token: TOKEN, server: 'mail.test' } })).body);
    answers.push((await call('POST', `/connections/${id}/test`)).body, (await call('DELETE', `/connections/${id}`)).body);
    for (const path of ['/connections', '/integrations', '/automations', '/automations/greeter', '/runs', '/export']) {
      const { status, body } = await call('GET', path);
      expect(status).toBe(200);
      answers.push(body);
    }
    const envelope = await env.DB.prepare('SELECT credentials_enc FROM connections').first<string>('credentials_enc');
    expect(JSON.stringify(answers)).not.toContain(TOKEN);
    expect(JSON.stringify(answers)).not.toContain(envelope);
    expect(envelope).not.toContain(TOKEN);
  });

  it('belong to one connection and cannot be moved to another in the database', async () => {
    fakeIntegration();
    const first = (await connect('First')).body;
    const second = (await connect('Second', 'token-of-the-second-account')).body;
    await env.DB.prepare(
      'UPDATE connections SET credentials_enc = (SELECT credentials_enc FROM connections WHERE id = ?1) WHERE id = ?2',
    )
      .bind(first.id, second.id)
      .run();
    const { body } = await call('POST', `/connections/${second.id}/test`);
    expect(body.result.status).toBe('error');
    expect(body.result.message).toContain('cannot be decrypted');
  });

  it('are replaced as a whole and tested again', async () => {
    fakeIntegration();
    const { id } = (await connect('Personal', 'revoked')).body;
    advance(HOUR);
    const rename = await call('PATCH', `/connections/${id}`, { name: 'Renamed' });
    expect(rename.body).toMatchObject({ name: 'Renamed', status: 'auth_error', lastCheckedAt: START });

    const incomplete = await call('PATCH', `/connections/${id}`, { name: 'Again', credentials: { token: 'new' } });
    expect(incomplete.status).toBe(400);
    expect((await list())[0].name).toBe('Renamed');

    const replaced = await call('PATCH', `/connections/${id}`, { credentials: { token: 'new', server: 'mail.test' } });
    expect(replaced.body).toMatchObject({ status: 'ok', lastCheckedAt: START + HOUR });
  });

  it('do not get the test result of those they replaced', async () => {
    let id = '';
    fakeIntegration({
      test: async ({ token }) => {
        if (token !== 'slow') return { status: 'ok', message: 'Works', checks: [] };
        id = (await list())[0].id;
        await call('PATCH', `/connections/${id}`, { credentials: { token: 'new', server: 'mail.test' } });
        return { status: 'auth_error', message: 'Rejected', checks: [] };
      },
    });
    await connect('Personal', 'slow');
    expect(await list()).toMatchObject([{ id, status: 'ok' }]);
  });
});

describe('use by automations', () => {
  const runWith = async (run: AutomationDefinition<FakeConfig>['run'], connectionId: string) => {
    fakeAutomation({ run });
    await useConnection(connectionId);
    const started = await call('POST', '/automations/greeter/run');
    if (started.status !== 200) return started.body.error;
    await runAlarm('greeter');
    return (await call('GET', `/runs/${started.body.run.id}`)).body.run;
  };

  it('opens the selected one of several connections', async () => {
    const mailbox = fakeIntegration();
    await connect('First');
    const second = (await connect('Second', 'token-of-the-second-account')).body;
    const run = await runWith(async (ctx) => {
      const client = await ctx.connect(mailbox, ctx.config.connectionId);
      return { summary: `Used ${client.token.slice(9)}` };
    }, second.id);
    expect(run).toMatchObject({ status: 'success', summary: 'Used the-second-account' });
  });

  it('tells apart the credentials before and after a replacement', async () => {
    const mailbox = fakeIntegration();
    const seen: number[] = [];
    fakeAutomation({
      run: async (ctx) => {
        seen.push((await ctx.open(mailbox, ctx.config.connectionId)).credentialsSetAt);
        return { summary: 'Opened' };
      },
    });
    const { id } = (await connect()).body;
    await useConnection(id);
    for (const change of [{}, { name: 'Renamed' }, { credentials: { token: 'other', server: 'mail.test' } }]) {
      advance(HOUR);
      await call('PATCH', `/connections/${id}`, change);
      await call('POST', '/automations/greeter/run');
      await runAlarm('greeter');
    }
    expect(seen).toEqual([START, START, START + 3 * HOUR]);
  });

  it('refuses a connection of another integration', async () => {
    const mailbox = fakeIntegration();
    fakeIntegration({ id: 'other', name: 'Other' });
    const other = (await connect('Other', TOKEN, 'other')).body;
    const run = await runWith(async (ctx) => {
      await ctx.connect(mailbox, ctx.config.connectionId);
      return { summary: 'Never' };
    }, other.id);
    expect(run).toMatchObject({ status: 'failed', error: { code: 'connection_missing' } });
  });

  it('marks the connection when its credentials are rejected, but not for other problems', async () => {
    const mailbox = fakeIntegration();
    const { id } = (await connect()).body;
    const failWith = (kind: 'network' | 'auth') =>
      runWith(async (ctx) => {
        const client = await ctx.connect(mailbox, ctx.config.connectionId);
        return client.fail(kind);
      }, id);
    advance(HOUR);
    expect((await failWith('network')).error.code).toBe('mailbox_network');
    expect(await list()).toMatchObject([{ status: 'ok', lastCheckedAt: START }]);
    expect((await failWith('auth')).error.code).toBe('mailbox_auth');
    expect(await list()).toMatchObject([
      { status: 'auth_error', statusMessage: 'Mailbox: auth', lastCheckedAt: START + HOUR },
    ]);
  });

  it('protects a connection from deletion as long as it is used', async () => {
    fakeIntegration();
    fakeAutomation();
    const { id } = (await connect()).body;
    await useConnection(id);
    const usedBy = [{ automationId: 'greeter', name: 'Greeter' }];
    expect(await list()).toMatchObject([{ usedBy }]);
    expect(await call('DELETE', `/connections/${id}`)).toMatchObject({
      status: 409,
      body: { error: { code: 'connection_in_use', details: { automations: usedBy } } },
    });

    // The configuration is unreadable for this version of the app, but still needs the connection.
    fakeAutomation({ configVersion: 0 });
    expect((await call('DELETE', `/connections/${id}`)).status).toBe(409);

    fakeAutomation();
    await useConnection('');
    expect((await call('DELETE', `/connections/${id}`)).body).toEqual({ ok: true });
    expect(await list()).toEqual([]);
    expect((await call('DELETE', `/connections/${id}`)).status).toBe(404);
  });

  it('does not start with a connection that has disappeared', async () => {
    fakeIntegration();
    fakeAutomation();
    await useConnection('gone');
    expect((await call('POST', '/automations/greeter/run')).body.error).toMatchObject({
      code: 'not_ready',
      details: [{ code: 'connection_missing' }],
    });
  });
});

describe('usage', () => {
  const report: UsageReport = {
    readAt: START,
    accountName: 'Personal',
    metrics: [],
    apps: null,
    unavailable: [],
    warnings: ['Read with the token of this connection'],
  };
  const readUsage = async () => call('GET', `/connections/${(await list())[0].id}/usage`);

  it('is read with the saved credentials on every request', async () => {
    const usage = vi.fn(async ({ token }: FakeClient) => ({ ...report, accountName: token.slice(0, 5) }));
    fakeIntegration({ usage });
    await connect();
    expect((await call('GET', '/integrations')).body.integrations).toMatchObject([{ id: 'mailbox', hasUsage: true }]);
    expect(usage).not.toHaveBeenCalled();
    expect(await readUsage()).toMatchObject({ status: 200, body: { ...report, accountName: 'token' } });
    await readUsage();
    expect(usage).toHaveBeenCalledTimes(2);
  });

  it('marks the connection when its credentials are rejected, but not for other problems', async () => {
    let kind: 'network' | 'auth' = 'network';
    fakeIntegration({ usage: (client) => client.fail(kind) });
    await connect();
    expect(await readUsage()).toMatchObject({ status: 502, body: { error: { code: 'mailbox_network' } } });
    expect(await list()).toMatchObject([{ status: 'ok' }]);
    kind = 'auth';
    expect(await readUsage()).toMatchObject({ status: 502, body: { error: { code: 'mailbox_auth' } } });
    expect(await list()).toMatchObject([{ status: 'auth_error', statusMessage: 'Mailbox: auth' }]);
  });

  it('is refused for an integration that has none and for an unknown connection', async () => {
    fakeIntegration();
    await connect();
    expect((await call('GET', '/integrations')).body.integrations).toMatchObject([{ hasUsage: false }]);
    expect(await readUsage()).toMatchObject({ status: 400, body: { error: { code: 'not_supported' } } });
    expect((await call('GET', '/connections/unknown/usage')).status).toBe(404);
  });
});

describe('diagnostics', () => {
  it('run on request and update the status', async () => {
    fakeIntegration({
      diagnostics: {
        label: 'Write test',
        description: 'Writes and removes a message.',
        run: async ({ token }) => ({
          status: 'permission_error',
          message: 'Read only',
          checks: [{ label: 'Write', ok: token !== TOKEN }],
        }),
      },
    });
    expect((await call('GET', '/integrations')).body.integrations).toMatchObject([
      { id: 'mailbox', diagnostics: { label: 'Write test', description: 'Writes and removes a message.' } },
    ]);
    const { id } = (await connect()).body;
    expect((await call('POST', `/connections/${id}/diagnostics`)).body).toMatchObject({
      connection: { id, status: 'permission_error', statusMessage: 'Read only', accountLabel: 'me@example.test' },
      result: { status: 'permission_error', checks: [{ label: 'Write', ok: false }] },
    });
  });

  it('are refused when the integration has none', async () => {
    fakeIntegration();
    const { id } = (await connect()).body;
    expect((await call('POST', `/connections/${id}/diagnostics`)).body.error.code).toBe('not_supported');
    expect(await list()).toMatchObject([{ status: 'ok' }]);
  });
});

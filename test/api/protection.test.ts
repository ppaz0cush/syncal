import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import contract from '../../src/shared/api.ts?raw';
import { app } from '../../src/worker/api/app';
import { request, resetApp, signedIn } from '../helpers/app';
import { fakeAutomation } from '../helpers/fakes';

beforeEach(resetApp);

/** The endpoints as documented at the top of the contract. */
const documented = [...contract.matchAll(/^ \* {3}(GET|POST|PUT|PATCH|DELETE) +\/api([^\s?]+)\S*( \(public\))?/gm)].map(
  ([, method, path, isPublic]) => ({ method: method!, path: path!, isPublic: isPublic !== undefined }),
);

describe('access', () => {
  it('offers exactly the documented endpoints', () => {
    const name = ({ method, path }: { method: string; path: string }) => `${method} ${path.replace(/^\/api|\/$/g, '')}`;
    const existing = app.routes.filter(({ method }) => method !== 'ALL').map(name);
    expect(new Set(existing)).toEqual(new Set(documented.map(name)));
  });

  it.each(documented.filter(({ isPublic }) => !isPublic))('requires a session for $method $path', async (endpoint) => {
    const response = await request(endpoint.method, endpoint.path.replace(/:\w+/g, 'x'));
    expect(response).toMatchObject({ status: 401, body: { error: { code: 'unauthenticated' } } });
  });

  it('answers unknown paths with JSON', async () => {
    const call = await signedIn();
    for (const response of [
      await request('GET', '/unknown'),
      await request('POST', '/unknown'),
      await request('GET', ''),
      await call('DELETE', '/settings'),
      await call('GET', '/automations/unknown'),
      await call('POST', '/automations/unknown/enable'),
    ]) {
      expect(response).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
    }
  });

  it('forbids caching and content sniffing, also for errors', async () => {
    for (const path of ['/health', '/settings', '/unknown']) {
      const { headers } = await request('GET', path);
      expect(headers.get('Cache-Control')).toBe('no-store');
      expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
    }
  });
});

describe('requests from other sites', () => {
  it.each([[null], ['null'], ['https://evil.test'], ['http://syncal.test'], ['https://syncal.test.evil.test']])(
    'are refused with the origin %s',
    async (origin) => {
      const { cookie } = await signedIn();
      const headers = { Origin: origin };
      const refused = { status: 403, body: { error: { code: 'forbidden_origin' } } };
      expect(await request('PUT', '/settings', { cookie, headers, body: { retentionDays: 7 } })).toMatchObject(refused);
      expect(await request('POST', '/auth/logout', { cookie, headers })).toMatchObject(refused);
      expect(await request('POST', '/auth/login', { headers, body: { password: 'x' } })).toMatchObject(refused);
      expect((await request('GET', '/settings', { cookie })).body.retentionDays).toBe(90);
    },
  );

  it('are refused when they send a form', async () => {
    const { cookie } = await signedIn();
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', null]) {
      const response = await request('PUT', '/settings', {
        cookie,
        headers: { 'Content-Type': type },
        body: { retentionDays: 7 },
      });
      expect(response).toMatchObject({ status: 415, body: { error: { code: 'unsupported_media_type' } } });
    }
  });
});

describe('request bodies', () => {
  it('need no content type when they are empty', async () => {
    const { cookie } = await signedIn();
    const response = await request('POST', '/auth/logout', { cookie, body: '', headers: { 'Content-Type': null } });
    expect(response.status).toBe(200);
  });

  it('must be valid JSON', async () => {
    const { cookie } = await signedIn();
    for (const body of ['{', '[]', 'null']) {
      const response = await request('PUT', '/settings', { cookie, body });
      expect(response).toMatchObject({ status: 400, body: { error: { code: 'invalid_input' } } });
    }
  });

  it('are limited to 1 MB, and to 10 MB for an import', async () => {
    fakeAutomation();
    const call = await signedIn();
    const text = (megabytes: number) => 'x'.repeat(megabytes * 1024 * 1024);
    const tooLarge = { status: 413, body: { error: { code: 'payload_too_large' } } };
    const save = (greeting: string) =>
      call('PUT', '/automations/greeter/config', { config: { greeting, connectionId: '' } });
    expect((await save(text(0.9))).status).toBe(200);
    expect(await save(text(1))).toMatchObject(tooLarge);
    expect((await call('POST', '/import', { file: text(9) })).body.error.code).toBe('invalid_input');
    expect(await call('POST', '/import', { file: text(10) })).toMatchObject(tooLarge);
  });
});

it('hides the details of unexpected errors', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const call = await signedIn();
  await env.DB.prepare('DROP TABLE settings').run();
  const { status, body } = await call('GET', '/settings');
  expect(status).toBe(500);
  expect(body.error.code).toBe('internal_error');
  expect(JSON.stringify(body)).not.toMatch(/table|sql/i);
  expect(log).toHaveBeenCalled();
});

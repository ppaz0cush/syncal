import { applyD1Migrations, reset, runDurableObjectAlarm, runInDurableObject, type D1Migration } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { vi } from 'vitest';
import { automationRegistry } from '../../src/worker/automations/registry';
import { integrationRegistry } from '../../src/worker/integrations/registry';
import { createSession } from '../../src/worker/platform/sessions';

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('../../src/worker/index');
    }
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

// The clock of some hosts, such as WSL 2, jumps by several seconds now and then, which vitest counts as test time.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

export const ORIGIN = 'https://syncal.test';
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/**
 * Wednesday, 07:00 in Asia/Ho_Chi_Minh. Alarms are set from this clock but kept by the runtime with the real one, so
 * a date in the distant future keeps them pending until a test runs them.
 */
export const START = Date.parse('2070-01-01T00:00:00Z');

/** Empty database, empty registries and a clock that only moves when told to. Call it before each test. */
export async function resetApp(): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  automationRegistry.clear();
  integrationRegistry.clear();
}

export function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

export interface ApiResponse {
  status: number;
  body: any;
  headers: Headers;
}

/** One HTTP request to the Worker, by default as the web app of a signed-out user would send it. */
export async function request(
  method: string,
  path: string,
  { body, cookie, headers = {} }: { body?: unknown; cookie?: string; headers?: Record<string, string | null> } = {},
): Promise<ApiResponse> {
  const all = new Headers();
  const defaults = {
    Origin: method === 'GET' ? null : ORIGIN,
    'Content-Type': body === undefined ? null : 'application/json',
    Cookie: cookie ?? null,
  };
  for (const [name, value] of Object.entries({ ...defaults, ...headers })) if (value !== null) all.set(name, value);
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/api${path}`, {
      method,
      headers: all,
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }),
  );
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text), headers: response.headers };
}

export const cookieOf = ({ headers }: ApiResponse): string => (headers.get('Set-Cookie') ?? '').split(';')[0]!;

/** Client with a session. Skips the password, which takes a noticeable time to hash. */
export async function signedIn() {
  await env.DB.prepare(`INSERT OR IGNORE INTO auth_credential VALUES (1, 'unused', 0)`).run();
  const token = await createSession(env.DB, 'unused', 'test');
  const cookie = `__Host-syncal_session=${token}`;
  const call = (method: string, path: string, body?: unknown) => request(method, path, { body, cookie });
  return Object.assign(call, { cookie });
}

const runner = (id: string) => env.RUNNER.getByName(id);

export const alarmOf = (id: string): Promise<number | null> =>
  runInDurableObject(runner(id), (_instance, state) => state.storage.getAlarm());

/** Runs the pending alarm of an automation now. Returns false when there is none. */
export const runAlarm = (id: string): Promise<boolean> => runDurableObjectAlarm(runner(id));

/** Moves the clock to the pending alarm of an automation and runs it. */
export async function runNextAlarm(id: string): Promise<void> {
  const at = await alarmOf(id);
  if (at === null) throw new Error(`No alarm is pending for ${id}`);
  if (at > Date.now()) vi.setSystemTime(at);
  await runAlarm(id);
}

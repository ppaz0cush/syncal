import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/worker/platform/errors';
import { clientKey, RateLimiter } from '../../src/worker/platform/rate-limit';
import { advance, DAY, HOUR, MINUTE, resetApp } from '../helpers/app';

beforeEach(resetApp);

const withLimiter = (test: (limiter: RateLimiter, sql: SqlStorage) => void) =>
  runInDurableObject(env.AUTH_GUARD.getByName('limiter'), (_instance, { storage }) =>
    test(new RateLimiter(storage.sql), storage.sql),
  );

/** Seconds that the client has to wait. */
function wait(limiter: RateLimiter, client: string): number {
  try {
    limiter.check(client);
    return 0;
  } catch (error) {
    return ((error as AppError).details as { retryAfterSeconds: number }).retryAfterSeconds;
  }
}

function fail(limiter: RateLimiter, client: string, times: number): void {
  for (let i = 0; i < times; i++) limiter.fail(client);
}

describe('limit per client', () => {
  it('allows five failures, then waits longer and longer, up to 15 minutes', () =>
    withLimiter((limiter) => {
      const waits: number[] = [];
      for (let i = 0; i < 11; i++) {
        limiter.fail('a');
        waits.push(wait(limiter, 'a'));
        advance(wait(limiter, 'a') * 1000);
        expect(wait(limiter, 'a')).toBe(0);
      }
      expect(waits).toEqual([0, 0, 0, 0, 30, 60, 120, 240, 480, 900, 900]);
    }));

  it('does not affect others, and is forgotten after a success or a quiet hour', () =>
    withLimiter((limiter) => {
      fail(limiter, 'a', 6);
      expect(wait(limiter, 'a')).toBe(60);
      expect(wait(limiter, 'b')).toBe(0);

      advance(MINUTE);
      limiter.succeed('a');
      fail(limiter, 'a', 4);
      expect(wait(limiter, 'a')).toBe(0);

      advance(HOUR);
      fail(limiter, 'a', 4);
      expect(wait(limiter, 'a')).toBe(0);
    }));

  it('survives a restart of the object', () =>
    withLimiter((limiter, sql) => {
      fail(limiter, 'a', 6);
      expect(wait(new RateLimiter(sql), 'a')).toBe(60);
    }));
});

describe('limit for everyone', () => {
  const attack = (limiter: RateLimiter, name: string) => {
    for (let i = 0; i < 25; i++) limiter.fail(`${name}-${i}`);
  };

  it('stops guesses from many addresses for at most a minute', () =>
    withLimiter((limiter) => {
      attack(limiter, 'bot');
      expect(wait(limiter, 'new')).toBe(60);
      advance(MINUTE);
      expect(wait(limiter, 'new')).toBe(0);
    }));

  it('never locks out an address that signed in before', () =>
    withLimiter((limiter) => {
      limiter.succeed('owner');
      advance(30 * DAY);
      attack(limiter, 'bot');
      expect(wait(limiter, 'owner')).toBe(0);
      fail(limiter, 'owner', 5);
      expect(wait(limiter, 'owner')).toBe(30);
    }));

  it('does not keep data about old attacks', () =>
    withLimiter((limiter, sql) => {
      attack(limiter, 'bot');
      advance(2 * HOUR);
      limiter.fail('a');
      expect(sql.exec('SELECT client FROM attempts ORDER BY client').toArray()).toEqual([
        { client: '*' },
        { client: 'a' },
      ]);
    }));
});

describe('clientKey', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:0:1:aaaa:bbbb:cccc:dddd', '2001:db8:0:1::/64'],
    ['2001:DB8:0000:0001::5', '2001:db8:0:1::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    [undefined, 'unknown'],
  ])('groups %s as %s', (ip, expected) => expect(clientKey(ip)).toBe(expected));
});

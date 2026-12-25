import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/**
 * About 0.2 s of CPU: only affordable inside a Durable Object. The parameters are stored with each hash, so they can be
 * raised at any time. The Workers runtime rejects N * r * p above 2^20.
 */
export const SCRYPT_PARAMS: ScryptParams = { N: 2 ** 14, r: 8, p: 5 };
const KEY_BYTES = 32;

function derive(password: string, salt: Buffer, { N, r, p }: ScryptParams): Buffer {
  // The same accented letter can be typed as one or two code points, depending on the keyboard.
  // scrypt needs 128 * N * r bytes, and Node refuses anything above maxmem.
  return scryptSync(password.normalize('NFKC'), salt, KEY_BYTES, { N, r, p, maxmem: 256 * N * r });
}

/** Self-describing: `scrypt$N$r$p$salt$hash`, base64url. */
export function hashPassword(password: string, params = SCRYPT_PARAMS): string {
  const salt = randomBytes(16);
  const hash = derive(password, salt, params);
  return ['scrypt', params.N, params.r, params.p, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

export function verifyPassword(password: string, stored: string): { valid: boolean; outdated: boolean } {
  const [algorithm, N, r, p, salt, hash] = stored.split('$');
  if (algorithm !== 'scrypt' || !salt || !hash) throw new Error('Unknown password hash format');
  const params = { N: Number(N), r: Number(r), p: Number(p) };
  const expected = Buffer.from(hash, 'base64url');
  const actual = derive(password, Buffer.from(salt, 'base64url'), params);
  return {
    valid: expected.length === actual.length && timingSafeEqual(expected, actual),
    outdated: params.N !== SCRYPT_PARAMS.N || params.r !== SCRYPT_PARAMS.r || params.p !== SCRYPT_PARAMS.p,
  };
}

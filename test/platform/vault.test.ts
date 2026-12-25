import { describe, expect, it } from 'vitest';
import { decryptCredentials, encryptCredentials } from '../../src/worker/platform/vault';

const key = (byte: number, length = 32) => Buffer.alloc(length, byte).toString('base64');
const OLD = { ENCRYPTION_KEY: key(1) };
const ROTATED = { ENCRYPTION_KEY: key(2), ENCRYPTION_KEY_PREVIOUS: key(1) };
const SECRET = { token: 'top-secret' };

describe('credential encryption', () => {
  it('uses a new IV each time and reveals nothing', async () => {
    const [first, second] = [await encryptCredentials(OLD, 'c1', SECRET), await encryptCredentials(OLD, 'c1', SECRET)];
    expect(await decryptCredentials(OLD, 'c1', first)).toEqual(SECRET);
    expect(first.split('.')[2]).not.toBe(second.split('.')[2]);
    expect(Buffer.from(first.split('.')[3]!, 'base64url').toString('latin1')).not.toContain('secret');
  });

  it('refuses an envelope that was moved to another connection or changed', async () => {
    const envelope = await encryptCredentials(OLD, 'c1', SECRET);
    const unreadable = { code: 'credentials_unreadable' };
    await expect(decryptCredentials(OLD, 'c2', envelope)).rejects.toMatchObject(unreadable);

    const parts = envelope.split('.');
    const bytes = Buffer.from(parts[3]!, 'base64url');
    bytes[0]! ^= 1;
    const changed = [...parts.slice(0, 3), bytes.toString('base64url')].join('.');
    await expect(decryptCredentials(OLD, 'c1', changed)).rejects.toMatchObject(unreadable);
    await expect(decryptCredentials(OLD, 'c1', '')).rejects.toMatchObject(unreadable);
  });

  it('reads old envelopes during a key rotation, but never writes them', async () => {
    const old = await encryptCredentials(OLD, 'c1', SECRET);
    expect(await decryptCredentials(ROTATED, 'c1', old)).toEqual(SECRET);

    const current = await encryptCredentials(ROTATED, 'c1', SECRET);
    expect(await decryptCredentials({ ENCRYPTION_KEY: key(2) }, 'c1', current)).toEqual(SECRET);
    await expect(decryptCredentials({ ENCRYPTION_KEY: key(2) }, 'c1', old)).rejects.toMatchObject({
      code: 'credentials_unreadable',
    });
  });

  it.each([[undefined], [''], ['not a key'], [key(1, 31)], [key(1, 33)], [`${key(1).slice(0, -2)}!=`]])(
    'reports the unusable key %j without repeating it',
    async (value) => {
      const failure = await encryptCredentials({ ENCRYPTION_KEY: value as string }, 'c1', SECRET).catch((error) => error);
      expect(failure).toMatchObject({ code: 'encryption_not_configured', status: 503 });
      if (value) expect(failure.message).not.toContain(value);
    },
  );
});

/**
 * Encrypts connection credentials with AES-256-GCM.
 *
 * Envelope: `v1.<key fingerprint>.<iv>.<ciphertext>`, base64url. The connection id is authenticated as additional data,
 * so an envelope copied to another connection cannot be decrypted.
 */
import type { Env } from '../env';
import { AppError } from './errors';

type Keys = Pick<Env, 'ENCRYPTION_KEY' | 'ENCRYPTION_KEY_PREVIOUS'>;

interface VaultKey {
  key: CryptoKey;
  /** Start of every envelope written with this key. */
  prefix: string;
}

const encode = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) => Buffer.from(bytes as ArrayBuffer).toString('base64url');
const utf8 = (text: string) => new TextEncoder().encode(text);

async function importKey(name: keyof Keys, value: string | undefined): Promise<VaultKey> {
  // Exactly 32 bytes in base64. Buffer would silently accept anything.
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new AppError('encryption_not_configured', `The ${name} secret is missing or is not 32 bytes in base64.`, 503);
  }
  const bytes = Buffer.from(value, 'base64');
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const fingerprint = encode(await crypto.subtle.digest('SHA-256', bytes)).slice(0, 12);
  return { key, prefix: `v1.${fingerprint}.` };
}

const currentKey = (env: Keys) => importKey('ENCRYPTION_KEY', env.ENCRYPTION_KEY);

/** Envelopes that start differently were written with another key. */
export async function currentPrefix(env: Keys): Promise<string> {
  return (await currentKey(env)).prefix;
}

export async function encryptCredentials(
  env: Keys,
  connectionId: string,
  credentials: Record<string, string>,
): Promise<string> {
  const { key, prefix } = await currentKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const algorithm = { name: 'AES-GCM', iv, additionalData: utf8(connectionId) };
  const ciphertext = await crypto.subtle.encrypt(algorithm, key, utf8(JSON.stringify(credentials)));
  return `${prefix}${encode(iv)}.${encode(ciphertext)}`;
}

export async function decryptCredentials(
  env: Keys,
  connectionId: string,
  envelope: string,
): Promise<Record<string, string>> {
  let used = await currentKey(env);
  if (!envelope.startsWith(used.prefix) && env.ENCRYPTION_KEY_PREVIOUS) {
    used = await importKey('ENCRYPTION_KEY_PREVIOUS', env.ENCRYPTION_KEY_PREVIOUS);
  }
  try {
    if (!envelope.startsWith(used.prefix)) throw new Error('Written with another key');
    const [iv = '', ciphertext = ''] = envelope.slice(used.prefix.length).split('.');
    const algorithm = {
      name: 'AES-GCM',
      iv: Buffer.from(iv, 'base64url'),
      additionalData: utf8(connectionId),
    };
    const plain = await crypto.subtle.decrypt(algorithm, used.key, Buffer.from(ciphertext, 'base64url'));
    return JSON.parse(new TextDecoder().decode(plain)) as Record<string, string>;
  } catch {
    throw new AppError(
      'credentials_unreadable',
      'The saved credentials cannot be decrypted. Restore the previous ENCRYPTION_KEY or enter the credentials again.',
      409,
    );
  }
}

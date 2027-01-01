import { createHash, timingSafeEqual } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import type { ChangePasswordInput, SetupInput } from '../../shared/api';
import type { Env } from '../env';
import { AppError } from './errors';
import { hashPassword, verifyPassword } from './password';
import { disconnectAllApps } from './oauth/tokens';
import { RateLimiter } from './rate-limit';
import { toRpcResult, type RpcResult } from './rpc';
import { createSession } from './sessions';

export interface Caller {
  /** See clientKey(). */
  client: string;
  userAgent: string | null;
}

const invalidPassword = () => new AppError('invalid_password', 'The password is not correct.', 403);
const alreadyConfigured = () => new AppError('already_configured', 'A password has already been set.', 409);

const digest = (value: string) => createHash('sha256').update(value).digest();
const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/**
 * The only place that handles the password. A single Durable Object, because hashing needs more CPU time than a Worker
 * request has on the free plan, and because one instance can count attempts reliably.
 *
 * Checking the limit, comparing and counting happen without an `await` in between, so parallel guesses cannot slip
 * through.
 */
export class AuthGuard extends DurableObject<Env> {
  private readonly limiter = new RateLimiter(this.ctx.storage.sql);

  /** First run only. Returns the token of a new session. */
  setup(input: SetupInput, caller: Caller): Promise<RpcResult<string>> {
    return toRpcResult('auth.setup', async () => {
      const expected = this.env.SETUP_TOKEN;
      if (await this.passwordHash()) throw alreadyConfigured();
      if (!expected) {
        throw new AppError('setup_unavailable', 'The SETUP_TOKEN secret is not configured on the Worker.', 503);
      }
      this.limiter.check(caller.client);
      if (!sameSecret(input.setupToken, expected)) {
        this.limiter.fail(caller.client);
        throw new AppError('invalid_setup_token', 'The setup token is not correct.', 403);
      }
      this.limiter.succeed(caller.client);

      const hash = hashPassword(input.password);
      const { meta } = await this.env.DB.prepare(
        'INSERT INTO auth_credential (id, password_hash, updated_at) VALUES (1, ?1, ?2) ON CONFLICT DO NOTHING',
      )
        .bind(hash, Date.now())
        .run();
      if (meta.changes === 0) throw alreadyConfigured();
      return this.signIn(hash, caller);
    });
  }

  /** Returns the token of a new session. */
  login(password: string, caller: Caller): Promise<RpcResult<string>> {
    return toRpcResult('auth.login', async () => {
      const stored = await this.requirePasswordHash();
      if (!this.verify(password, stored, caller).outdated) return this.signIn(stored, caller);

      const upgraded = hashPassword(password);
      await this.replaceHash(stored, upgraded).run();
      return this.signIn(upgraded, caller);
    });
  }

  /** Signs out every session except the given one, and every app: whoever knew the password could have allowed one. */
  changePassword(input: ChangePasswordInput, sessionId: string, caller: Caller): Promise<RpcResult<null>> {
    return toRpcResult('auth.password', async () => {
      const stored = await this.requirePasswordHash();
      this.verify(input.currentPassword, stored, caller);
      const hash = hashPassword(input.newPassword);
      const [replaced] = await this.env.DB.batch([
        this.replaceHash(stored, hash),
        this.env.DB.prepare(
          `DELETE FROM sessions WHERE id <> ?1 AND EXISTS (SELECT 1 FROM auth_credential WHERE password_hash = ?2)`,
        ).bind(sessionId, hash),
        ...disconnectAllApps(
          this.env.DB,
          'EXISTS (SELECT 1 FROM auth_credential WHERE password_hash = ?1)',
          hash,
        ),
      ]);
      // Somebody else changed it in the meantime, so the current password is not correct any more.
      if (replaced!.meta.changes === 0) throw invalidPassword();
      return null;
    });
  }

  private verify(password: string, stored: string, { client }: Caller): { outdated: boolean } {
    this.limiter.check(client);
    const { valid, outdated } = verifyPassword(password, stored);
    if (!valid) {
      this.limiter.fail(client);
      throw invalidPassword();
    }
    this.limiter.succeed(client);
    return { outdated };
  }

  private async signIn(passwordHash: string, { userAgent }: Caller): Promise<string> {
    const token = await createSession(this.env.DB, passwordHash, userAgent);
    if (!token) throw invalidPassword();
    return token;
  }

  private replaceHash(from: string, to: string): D1PreparedStatement {
    return this.env.DB.prepare(
      'UPDATE auth_credential SET password_hash = ?2, updated_at = ?3 WHERE id = 1 AND password_hash = ?1',
    ).bind(from, to, Date.now());
  }

  private async passwordHash(): Promise<string | null> {
    return this.env.DB.prepare('SELECT password_hash FROM auth_credential WHERE id = 1').first<string>('password_hash');
  }

  private async requirePasswordHash(): Promise<string> {
    const hash = await this.passwordHash();
    if (!hash) throw new AppError('not_configured', 'Set a password first.', 409);
    return hash;
  }
}

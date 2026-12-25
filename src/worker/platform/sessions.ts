import { createHash, randomBytes } from 'node:crypto';
import type { SessionInfo } from '../../shared/api';

const DAY_MS = 86_400_000;
const IDLE_MS = 30 * DAY_MS;
export const SESSION_MAX_MS = 90 * DAY_MS;
const TOUCH_EVERY_MS = 60 * 60_000;

interface SessionRow {
  id: string;
  user_agent: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

const COLUMNS = 'id, user_agent, created_at, last_seen_at, expires_at';

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const expiry = (createdAt: number, now: number) => Math.min(now + IDLE_MS, createdAt + SESSION_MAX_MS);

/**
 * Returns the secret token for the cookie. Only its hash is stored. Returns null when `passwordHash` is no longer the
 * current one, so a sign-in that overlaps with a password change cannot survive it.
 */
export async function createSession(
  db: D1Database,
  passwordHash: string,
  userAgent: string | null,
): Promise<string | null> {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const { meta } = await db
    .prepare(
      `INSERT INTO sessions (id, token_hash, user_agent, created_at, last_seen_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?4, ?5 FROM auth_credential WHERE id = 1 AND password_hash = ?6`,
    )
    .bind(crypto.randomUUID(), hashToken(token), userAgent?.slice(0, 300) ?? null, now, expiry(now, now), passwordHash)
    .run();
  return meta.changes > 0 ? token : null;
}

/** Returns the id of the valid session that belongs to the token and keeps it alive. */
export async function findSession(db: D1Database, token: string): Promise<string | null> {
  const now = Date.now();
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM sessions WHERE token_hash = ?1 AND expires_at > ?2`)
    .bind(hashToken(token), now)
    .first<SessionRow>();
  if (!row) return null;
  if (now - row.last_seen_at >= TOUCH_EVERY_MS) {
    await db
      .prepare('UPDATE sessions SET last_seen_at = ?2, expires_at = ?3 WHERE id = ?1')
      .bind(row.id, now, expiry(row.created_at, now))
      .run();
  }
  return row.id;
}

export async function listSessions(db: D1Database, currentId: string): Promise<SessionInfo[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM sessions WHERE expires_at > ?1 ORDER BY last_seen_at DESC`)
    .bind(Date.now())
    .all<SessionRow>();
  return results.map((row) => ({
    id: row.id,
    current: row.id === currentId,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
  }));
}

export async function deleteSession(db: D1Database, id: string): Promise<boolean> {
  const { meta } = await db.prepare('DELETE FROM sessions WHERE id = ?1').bind(id).run();
  return meta.changes > 0;
}

export async function deleteOtherSessions(db: D1Database, currentId: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE id <> ?1').bind(currentId).run();
}

export async function deleteExpiredSessions(db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?1').bind(Date.now()).run();
}

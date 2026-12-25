import { AppError } from './errors';

const FREE_FAILURES = 5;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 15 * 60_000;
const CLIENT_TTL_MS = 60 * 60_000;

/** Against guessing from many addresses. Also keeps the writes of a day-long attack within the free plan. */
const GLOBAL_FAILURES = 20;
const GLOBAL_WINDOW_MS = 60_000;
/** Addresses that signed in before are exempt from the global limit, so an attacker cannot lock the owner out. */
const KNOWN_TTL_MS = 90 * 86_400_000;

const EVERYONE = '*';

type Row = {
  failures: number;
  blocked_until: number;
  /** When the failures are forgotten. */
  expires_at: number;
  known_until: number;
};

const EMPTY: Row = { failures: 0, blocked_until: 0, expires_at: 0, known_until: 0 };

/** Failed password attempts per client and in total, kept in the SQLite storage of a Durable Object. */
export class RateLimiter {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS attempts (
      client TEXT PRIMARY KEY,
      failures INTEGER NOT NULL,
      blocked_until INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      known_until INTEGER NOT NULL
    ) WITHOUT ROWID`);
  }

  /** Throws while the client has to wait. */
  check(client: string): void {
    const now = Date.now();
    const own = this.row(client, now);
    const everyone = own.known_until > now ? EMPTY : this.row(EVERYONE, now);
    const until = Math.max(own.blocked_until, everyone.failures >= GLOBAL_FAILURES ? everyone.expires_at : 0);
    if (until <= now) return;
    throw new AppError('too_many_attempts', 'Too many failed attempts. Wait a moment and try again.', 429, {
      retryAfterSeconds: Math.ceil((until - now) / 1000),
    });
  }

  fail(client: string): void {
    const now = Date.now();
    const own = this.row(client, now);
    const failures = own.failures + 1;
    const wait = failures < FREE_FAILURES ? 0 : Math.min(FIRST_WAIT_MS * 2 ** (failures - FREE_FAILURES), MAX_WAIT_MS);
    this.save(client, { ...own, failures, blocked_until: now + wait, expires_at: now + CLIENT_TTL_MS });

    const everyone = this.row(EVERYONE, now);
    // At most once per window: without an index this reads the whole table.
    if (everyone.failures === 0) {
      this.sql.exec('DELETE FROM attempts WHERE expires_at <= ?1 AND known_until <= ?1', now);
    }
    this.save(EVERYONE, {
      ...everyone,
      failures: everyone.failures + 1,
      expires_at: everyone.failures === 0 ? now + GLOBAL_WINDOW_MS : everyone.expires_at,
    });
  }

  succeed(client: string): void {
    this.save(client, { ...EMPTY, known_until: Date.now() + KNOWN_TTL_MS });
  }

  private row(client: string, now: number): Row {
    const [row = EMPTY] = this.sql
      .exec<Row>('SELECT failures, blocked_until, expires_at, known_until FROM attempts WHERE client = ?', client)
      .toArray();
    return row.expires_at > now ? row : { ...EMPTY, known_until: row.known_until };
  }

  private save(client: string, row: Row): void {
    this.sql.exec(
      'INSERT OR REPLACE INTO attempts (client, failures, blocked_until, expires_at, known_until) VALUES (?, ?, ?, ?, ?)',
      client,
      row.failures,
      row.blocked_until,
      row.expires_at,
      row.known_until,
    );
  }
}

/** One household or server usually owns a whole IPv6 /64, so its addresses count as one client. */
export function clientKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const groups = head === '' ? [] : head.split(':');
  if (tail !== undefined) {
    const end = tail === '' ? [] : tail.split(':');
    while (groups.length + end.length < 8) groups.push('0');
    groups.push(...end);
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

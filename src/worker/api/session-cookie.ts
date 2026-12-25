import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { SESSION_MAX_MS } from '../platform/sessions';

// The browser accepts the __Host- prefix only with Secure, Path=/ and without a domain.
const NAME = '__Host-syncal_session';
const ATTRIBUTES = { path: '/', secure: true, httpOnly: true, sameSite: 'Strict' } as const;

export const readSessionCookie = (c: Context) => getCookie(c, NAME);

/** Lives as long as a session possibly can. The database decides when it really ends. */
export const writeSessionCookie = (c: Context, token: string) =>
  setCookie(c, NAME, token, { ...ATTRIBUTES, maxAge: SESSION_MAX_MS / 1000 });

export const clearSessionCookie = (c: Context) => deleteCookie(c, NAME, ATTRIBUTES);

import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { matchedRoutes } from 'hono/route';
import { AppError } from '../platform/errors';
import { findSession } from '../platform/sessions';
import type { AppEnv } from './request';
import { readSessionCookie } from './session-cookie';

const MEGABYTE = 1024 * 1024;

/** Everything else needs a session, so a new endpoint is private unless it is added here on purpose. */
const PUBLIC = new Set(['GET /api/health', 'GET /api/auth/state', 'POST /api/auth/setup', 'POST /api/auth/login']);

export const secureHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.res.headers.set('Cache-Control', 'no-store');
  c.res.headers.set('X-Content-Type-Options', 'nosniff');
};

const isRead = (method: string) => method === 'GET' || method === 'HEAD';

/** Together with the SameSite=Strict cookie this keeps other sites from acting on behalf of the user. */
export const requireSameOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isRead(c.req.method) && c.req.header('Origin') !== new URL(c.req.url).origin) {
    throw new AppError('forbidden_origin', 'This request did not come from the app itself.', 403);
  }
  await next();
};

export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const isEndpoint = matchedRoutes(c).some(({ method }) => method !== 'ALL');
  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method;
  if (isEndpoint && !PUBLIC.has(`${method} ${c.req.path}`)) {
    const token = readSessionCookie(c);
    const sessionId = token ? await findSession(c.env.DB, token) : null;
    if (!sessionId) throw new AppError('unauthenticated', 'Sign in to continue.', 401);
    c.set('sessionId', sessionId);
  }
  await next();
};

const limit = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new AppError('payload_too_large', `The request is larger than ${maxSize / MEGABYTE} MB.`, 413);
    },
  });
const defaultLimit = limit(MEGABYTE);
const importLimit = limit(10 * MEGABYTE);

export const limitBody: MiddlewareHandler<AppEnv> = (c, next) =>
  (c.req.path === '/api/import' ? importLimit : defaultLimit)(c, next);

/** A form on another site cannot send JSON. Requests without a body need no content type. */
export const requireJson: MiddlewareHandler<AppEnv> = async (c, next) => {
  const isJson = /^application\/json\s*(;|$)/i.test(c.req.header('Content-Type') ?? '');
  // Browsers send an empty body with `Content-Length: 0`, which still counts as a body here.
  if (!isRead(c.req.method) && !isJson && c.req.raw.body && (await c.req.arrayBuffer()).byteLength > 0) {
    throw new AppError('unsupported_media_type', 'Send the request body as application/json.', 415);
  }
  await next();
};

import { Hono, type Context } from 'hono';
import { changePasswordInputSchema, loginInputSchema, setupInputSchema, type AuthState } from '../../shared/api';
import type { Caller } from '../platform/auth-guard';
import { AppError } from '../platform/errors';
import { clientKey } from '../platform/rate-limit';
import { unwrap } from '../platform/rpc';
import { deleteOtherSessions, deleteSession, findSession, listSessions } from '../platform/sessions';
import { readBody, type AppEnv } from './request';
import { clearSessionCookie, readSessionCookie, writeSessionCookie } from './session-cookie';

const guard = (c: Context<AppEnv>) => c.env.AUTH_GUARD.getByName('main');

const caller = (c: Context<AppEnv>): Caller => ({
  client: clientKey(c.req.header('CF-Connecting-IP')),
  userAgent: c.req.header('User-Agent') ?? null,
});

const SIGNED_IN: AuthState = { configured: true, authenticated: true };

export const authRoutes = new Hono<AppEnv>()
  .get('/state', async (c) => {
    const token = readSessionCookie(c);
    const [credential, sessionId] = await Promise.all([
      c.env.DB.prepare('SELECT id FROM auth_credential WHERE id = 1').first(),
      token ? findSession(c.env.DB, token) : null,
    ]);
    return c.json({ configured: credential !== null, authenticated: sessionId !== null } satisfies AuthState);
  })
  .post('/setup', async (c) => {
    const input = await readBody(c, setupInputSchema);
    writeSessionCookie(c, unwrap(await guard(c).setup(input, caller(c))));
    return c.json(SIGNED_IN);
  })
  .post('/login', async (c) => {
    const { password } = await readBody(c, loginInputSchema);
    writeSessionCookie(c, unwrap(await guard(c).login(password, caller(c))));
    return c.json(SIGNED_IN);
  })
  .post('/logout', async (c) => {
    await deleteSession(c.env.DB, c.get('sessionId'));
    clearSessionCookie(c);
    return c.json({ configured: true, authenticated: false } satisfies AuthState);
  })
  .post('/password', async (c) => {
    const input = await readBody(c, changePasswordInputSchema);
    unwrap(await guard(c).changePassword(input, c.get('sessionId'), caller(c)));
    return c.json({ ok: true });
  })
  .get('/sessions', async (c) => c.json({ sessions: await listSessions(c.env.DB, c.get('sessionId')) }))
  .post('/sessions/revoke-others', async (c) => {
    await deleteOtherSessions(c.env.DB, c.get('sessionId'));
    return c.json({ ok: true });
  })
  .delete('/sessions/:id', async (c) => {
    const id = c.req.param('id');
    if (!(await deleteSession(c.env.DB, id))) throw new AppError('not_found', 'This session does not exist.', 404);
    if (id === c.get('sessionId')) clearSessionCookie(c);
    return c.json({ ok: true });
  });

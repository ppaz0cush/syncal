import { Hono } from 'hono';
import { authorizationRequestSchema, decideAuthorizationInputSchema } from '../../shared/api';
import { AppError } from '../platform/errors';
import { listApps, listServers, requireAction } from '../platform/oauth/apps';
import { decideAuthorization, previewAuthorization } from '../platform/oauth/authorize';
import { disconnectAllApps, disconnectApp } from '../platform/oauth/tokens';
import { readBody, type AppEnv } from './request';

const originOf = (url: string) => new URL(url).origin;

/** What the web app needs to manage the access of AI apps. Their own endpoints are in src/worker/mcp/. */
export const appRoutes = new Hono<AppEnv>()
  .get('/servers', (c) => c.json({ servers: listServers(originOf(c.req.url)) }))
  .post('/servers/:id/actions/:name', async (c) => {
    const action = requireAction(c.req.param('id'), c.req.param('name'));
    const input = await readBody(c, action.input);
    const call = { env: c.env, background: c.executionCtx, origin: originOf(c.req.url) };
    return c.json((await action.handler(call, input as never)) as object);
  })
  .get('/apps', async (c) => c.json({ apps: await listApps(c.env.DB) }))
  .post('/apps/disconnect', async (c) => {
    await c.env.DB.batch(disconnectAllApps(c.env.DB));
    return c.json({ ok: true });
  })
  .delete('/apps/:id', async (c) => {
    const known = await disconnectApp(c.env, c.req.param('id'));
    if (!known) throw new AppError('not_found', 'This app is not connected any more.', 404);
    return c.json({ ok: true });
  })
  .post('/authorize/preview', async (c) => {
    const request = await readBody(c, authorizationRequestSchema);
    return c.json(await previewAuthorization(c.env, originOf(c.req.url), request));
  })
  .post('/authorize/decide', async (c) => {
    const { request, ...decision } = await readBody(c, decideAuthorizationInputSchema);
    return c.json(await decideAuthorization(c.env, originOf(c.req.url), c.get('sessionId'), request, decision));
  });

import { Hono } from 'hono';
import { createConnectionInputSchema, updateConnectionInputSchema } from '../../shared/api';
import {
  createConnection,
  deleteConnection,
  diagnoseConnection,
  listConnections,
  testConnection,
  updateConnection,
} from '../platform/connections';
import { unwrap } from '../platform/rpc';
import { transferRunner } from '../platform/runners';
import { jsonText, readBody, type AppEnv } from './request';

export const connectionRoutes = new Hono<AppEnv>()
  .get('/', async (c) => c.json({ connections: await listConnections(c.env) }))
  .post('/', async (c) => c.json(await createConnection(c.env, await readBody(c, createConnectionInputSchema))))
  .patch('/:id', async (c) => {
    const input = await readBody(c, updateConnectionInputSchema);
    return c.json(await updateConnection(c.env, c.req.param('id'), input));
  })
  .delete('/:id', async (c) => {
    await deleteConnection(c.env, c.req.param('id'));
    return c.json({ ok: true });
  })
  .get('/:id/usage', async (c) => jsonText(unwrap(await transferRunner(c.env).readUsage(c.req.param('id')))))
  .post('/:id/test', async (c) => c.json(await testConnection(c.env, c.req.param('id'))))
  .post('/:id/diagnostics', async (c) => c.json(await diagnoseConnection(c.env, c.req.param('id'))));

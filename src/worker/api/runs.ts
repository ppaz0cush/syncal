import { Hono } from 'hono';
import { runQuerySchema } from '../../shared/api';
import { unwrap } from '../platform/rpc';
import { runnerFor } from '../platform/runners';
import { getRun, listRuns, requireRetryable } from '../platform/runs';
import { parseInput } from '../platform/validation';
import type { AppEnv } from './request';

export const runRoutes = new Hono<AppEnv>()
  .get('/', async (c) => c.json(await listRuns(c.env.DB, parseInput(runQuerySchema, c.req.query()))))
  .get('/:id', async (c) => c.json(await getRun(c.env.DB, c.req.param('id'))))
  .post('/:id/retry', async (c) => {
    const { row } = await requireRetryable(c.env.DB, c.req.param('id'));
    return c.json(unwrap(await runnerFor(c.env, row.automation_id).retry(row.id)));
  });

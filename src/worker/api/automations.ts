import { Hono } from 'hono';
import {
  startRunInputSchema,
  updateConfigInputSchema,
  updateScheduleInputSchema,
  type AutomationDetail,
} from '../../shared/api';
import type { Env } from '../env';
import { loadAutomation, loadAutomations, toDetail, toSummary } from '../platform/automations';
import { saveConfig } from '../platform/configuration';
import { unwrap } from '../platform/rpc';
import { runnerFor } from '../platform/runners';
import { latestRuns } from '../platform/runs';
import { jsonText, readBody, type AppEnv } from './request';

async function detail(env: Env, id: string): Promise<AutomationDetail> {
  const automation = await loadAutomation(env, id);
  const runs = await latestRuns(env.DB, [id]);
  return toDetail(automation, runs.get(id) ?? null);
}

export const automationRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const automations = await loadAutomations(c.env);
    const runs = await latestRuns(
      c.env.DB,
      automations.map(({ row }) => row.id),
    );
    return c.json({ automations: automations.map((one) => toSummary(one, runs.get(one.row.id) ?? null)) });
  })
  .get('/:id', async (c) => c.json(await detail(c.env, c.req.param('id'))))
  .put('/:id/config', async (c) => {
    const id = c.req.param('id');
    const { config } = await readBody(c, updateConfigInputSchema);
    await saveConfig(c.env, id, config);
    return c.json(await detail(c.env, id));
  })
  .put('/:id/schedule', async (c) => {
    const id = c.req.param('id');
    const { schedule } = await readBody(c, updateScheduleInputSchema);
    unwrap(await runnerFor(c.env, id).setSchedule(schedule));
    return c.json(await detail(c.env, id));
  })
  .post('/:id/enable', async (c) => {
    const id = c.req.param('id');
    unwrap(await runnerFor(c.env, id).enable());
    return c.json(await detail(c.env, id));
  })
  .post('/:id/disable', async (c) => {
    const id = c.req.param('id');
    unwrap(await runnerFor(c.env, id).disable());
    return c.json(await detail(c.env, id));
  })
  .post('/:id/run', async (c) => {
    const { input } = await readBody(c, startRunInputSchema);
    return c.json(unwrap(await runnerFor(c.env, c.req.param('id')).start(input)));
  })
  .post('/:id/actions/:name', async (c) => {
    const runner = runnerFor(c.env, c.req.param('id'));
    return jsonText(unwrap(await runner.action(c.req.param('name'), await c.req.text())));
  });

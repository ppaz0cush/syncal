import { Hono } from 'hono';
import { appSettingsSchema } from '../../shared/api';
import { updateRunners } from '../platform/runners';
import { loadSettings, settingsStatements } from '../platform/settings';
import { readBody, type AppEnv } from './request';

export const settingsRoutes = new Hono<AppEnv>()
  .get('/', async (c) => c.json(await loadSettings(c.env.DB)))
  .put('/', async (c) => {
    const patch = await readBody(c, appSettingsSchema.partial());
    const before = await loadSettings(c.env.DB);
    const statements = settingsStatements(c.env.DB, patch);
    if (statements.length > 0) await c.env.DB.batch(statements);
    if (patch.timeZone !== undefined && patch.timeZone !== before.timeZone) await updateRunners(c.env, 'reschedule');
    return c.json({ ...before, ...patch });
  });

import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { version } from '../../../package.json';
import type { ApiErrorBody, HealthInfo } from '../../shared/api';
import { listIntegrations } from '../platform/connections';
import { AppError, logUnexpected, toSafeError } from '../platform/errors';
import { unwrap } from '../platform/rpc';
import { transferRunner } from '../platform/runners';
import { authRoutes } from './auth';
import { appRoutes } from './apps';
import { automationRoutes } from './automations';
import { connectionRoutes } from './connections';
import { limitBody, requireJson, requireSameOrigin, requireSession, secureHeaders } from './protection';
import { jsonText, type AppEnv } from './request';
import { runRoutes } from './runs';
import { settingsRoutes } from './settings';

/** Implements the contract in src/shared/api.ts. */
export const app = new Hono<AppEnv>().basePath('/api');

app.use('*', secureHeaders, requireSameOrigin, requireSession, limitBody, requireJson);

app.get('/health', (c) => c.json({ ok: true, version } satisfies HealthInfo));
app.route('/auth', authRoutes);
app.route('/automations', automationRoutes);
app.route('/mcp', appRoutes);
app.route('/runs', runRoutes);
app.get('/integrations', (c) => c.json({ integrations: listIntegrations() }));
app.route('/connections', connectionRoutes);
app.route('/settings', settingsRoutes);
app.get('/export', async (c) => jsonText(unwrap(await transferRunner(c.env).exportFile())));
app.post('/import', async (c) =>
  jsonText(unwrap(await transferRunner(c.env).importFile(await c.req.arrayBuffer()))),
);

app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Not found' } } satisfies ApiErrorBody, 404));

app.onError((error, c) => {
  logUnexpected('api', error);
  const known = error instanceof AppError ? error : null;
  const body: ApiErrorBody = {
    error: { ...toSafeError(error), ...(known?.details === undefined ? {} : { details: known.details }) },
  };
  return c.json(body, (known?.status ?? 500) as ContentfulStatusCode);
});

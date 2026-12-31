import type { ConnectionCheck } from '../../../shared/api';
import { failedTest } from '../../platform/connection-test';
import type { IntegrationDefinition } from '../../platform/definitions';
import { IntegrationError } from '../../platform/errors';
import { CloudflareClient } from './client';
import { checkPermissions, collect } from './collect';
import { PERMISSIONS } from './parts';
import { buildReport } from './report';

/** Opens the form for a new token with the permissions that such a link can preselect. The others are in the steps. */
const TOKEN_FORM = `https://dash.cloudflare.com/profile/api-tokens?${new URLSearchParams({
  permissionGroupKeys: JSON.stringify(
    [
      'account_analytics',
      'account_settings',
      'billing',
      'page',
      'd1',
      'queues',
      'workers_kv_storage',
      'workers_scripts',
    ].map((key) => ({ key, type: 'read' })),
  ),
  accountId: '*',
  zoneId: 'all',
  name: 'syncal',
})}`;

export const cloudflareIntegration: IntegrationDefinition<CloudflareClient> = {
  id: 'cloudflare',
  name: 'Cloudflare',
  description:
    'Shows how much of the free limits of a Cloudflare account is used. syncal never changes anything in Cloudflare.',
  credentialFields: [
    {
      key: 'token',
      label: 'API token',
      help: 'Needs only permissions of the level "Read". Cloudflare shows it once, right after you create it.',
    },
  ],
  setupUrl: TOKEN_FORM,
  setupSteps: [
    'Open the link below. It opens the form for a new API token with most of the permissions already selected.',
    `Select exactly these account permissions, each with "Read" and never with "Edit": ${PERMISSIONS.join(', ')}.`,
    'Limit the token to the one account that you want to see.',
    'Create the token, copy it and paste it here.',
  ],
  createClient: (credentials, ctx) => new CloudflareClient(credentials.token ?? '', ctx),

  async test(client, { now }) {
    const checks: ConnectionCheck[] = [];
    try {
      const account = await client.findAccount();
      const accountLabel = account.name;
      checks.push({ label: 'Token accepted', ok: true, detail: `Account: ${accountLabel}` });

      const permissions = await checkPermissions(client, account, now());
      for (const { permission, result } of permissions) {
        checks.push({ label: `${permission} Read`, ok: result.ok, ...(result.ok ? {} : { detail: result.problem }) });
      }
      const failed = permissions.flatMap(({ permission, result }) => (result.ok ? [] : [{ permission, ...result }]));
      if (failed.length === 0) return { status: 'ok', message: 'Connected to Cloudflare.', accountLabel, checks };

      const names = failed.map(({ permission }) => `${permission} Read`).join(', ');
      return failed.some(({ kind }) => kind === 'permission')
        ? {
            status: 'permission_error',
            message: `The token works, but without these permissions some numbers stay unknown: ${names}.`,
            accountLabel,
            checks,
          }
        : { status: 'error', message: `These permissions could not be checked: ${names}.`, accountLabel, checks };
    } catch (error) {
      return failedTest(error, checks);
    }
  },

  async usage(client, ctx) {
    const report = buildReport(await collect(client, ctx));
    if (report.metrics.some(({ used }) => used !== null)) return report;
    const problem = report.metrics[0]?.problem ?? '';
    throw new IntegrationError('Cloudflare', 'unavailable', 'not_applied', `No usage could be read. ${problem}`.trim());
  },
};

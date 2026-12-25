import type { ConnectionCheck } from '../../../shared/api';
import { failedTest } from '../../platform/connection-test';
import type { IntegrationDefinition } from '../../platform/definitions';
import { NotionClient } from './client';

export const notionIntegration: IntegrationDefinition<NotionClient> = {
  id: 'notion',
  name: 'Notion',
  description: 'Reads databases from a Notion workspace. syncal never changes anything in Notion.',
  credentialFields: [
    {
      key: 'token',
      label: 'Internal integration secret',
      help: 'Shown on the configuration page of your integration.',
      placeholder: 'ntn_…',
    },
  ],
  setupUrl: 'https://www.notion.so/profile/integrations',
  setupSteps: [
    'Open https://www.notion.so/profile/integrations and create an internal integration in your workspace.',
    'Under Capabilities, select only "Read content". syncal needs no other permission.',
    'Open the database in Notion as a full page, choose ••• > Connections and add the integration.',
    'Copy the internal integration secret and paste it here.',
  ],
  createClient: (credentials, ctx) => new NotionClient(credentials.token ?? '', ctx),

  async test(client) {
    const checks: ConnectionCheck[] = [];
    try {
      const { workspace } = await client.identify();
      const accountLabel = workspace ?? undefined;
      checks.push({ label: 'Token accepted', ok: true, detail: workspace ? `Workspace: ${workspace}` : undefined });

      const shared = await client.searchDataSources(100);
      if (shared.length === 0) {
        const message =
          'The token works, but no database is shared with the integration. In Notion, open the database, choose ••• > Connections and add the integration.';
        checks.push({ label: 'At least one database is shared', ok: false });
        return { status: 'permission_error', message, accountLabel, checks };
      }
      checks.push({ label: 'At least one database is shared', ok: true, detail: shared[0]!.name });
      return { status: 'ok', message: 'Connected to Notion.', accountLabel, checks };
    } catch (error) {
      return failedTest(error, checks);
    }
  },
};

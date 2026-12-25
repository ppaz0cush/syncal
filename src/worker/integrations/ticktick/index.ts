import type { ConnectionCheck } from '../../../shared/api';
import { isValidTimeZone, offsetMinutes } from '../../../shared/time';
import { failedTest } from '../../platform/connection-test';
import type { IntegrationDefinition } from '../../platform/definitions';
import { IntegrationError } from '../../platform/errors';
import { TickTickClient } from './client';
import { verifyTaskCreation } from './diagnostics';

const MONTH_MS = 30 * 86_400_000;
const TIME_ZONE_LABEL = 'The time zone matches';

export const tickTickIntegration: IntegrationDefinition<TickTickClient> = {
  id: 'ticktick',
  name: 'TickTick',
  description: 'Creates tasks in your TickTick Inbox.',
  credentialFields: [
    {
      key: 'token',
      label: 'API token',
      help: 'It gives full access to your TickTick account. You can revoke it in TickTick at any time.',
    },
  ],
  setupUrl: 'https://ticktick.com/webapp/',
  setupSteps: [
    'Log in to the TickTick web app at https://ticktick.com/webapp/.',
    'Click your avatar in the top-left corner and open Settings > Account > API Token.',
    'Create a token, copy it and paste it here.',
  ],
  createClient: (credentials, ctx) => new TickTickClient(credentials.token ?? '', ctx),

  async test(client, ctx) {
    const checks: ConnectionCheck[] = [];
    try {
      await client.listProjects();
      checks.push({ label: 'Token accepted', ok: true });
    } catch (error) {
      return failedTest(error, checks);
    }

    let accountZone: string | null = null;
    try {
      accountZone = (await client.getPreferences()).timeZone;
    } catch (error) {
      // Only a hint is missing. The token works.
      if (!(error instanceof IntegrationError)) throw error;
    }
    if (accountZone === null || !isValidTimeZone(accountZone)) {
      checks.push({ label: TIME_ZONE_LABEL, ok: false, detail: 'TickTick did not report the time zone of the account.' });
      return { status: 'ok', message: 'Connected to TickTick. The time zone could not be checked.', checks };
    }
    if (!sameClock(accountZone, ctx.timeZone, ctx.now())) {
      const detail = `TickTick uses ${accountZone}, syncal uses ${ctx.timeZone}. Tasks could show up on another day.`;
      checks.push({ label: TIME_ZONE_LABEL, ok: false, detail });
      return { status: 'ok', message: 'Connected to TickTick, but its time zone is different.', checks };
    }
    checks.push({ label: TIME_ZONE_LABEL, ok: true, detail: accountZone });
    return { status: 'ok', message: 'Connected to TickTick.', checks };
  },

  diagnostics: {
    label: 'Verify task creation',
    description: 'Creates one test task in your TickTick Inbox, checks that it is stored correctly, and deletes it.',
    run: (client, ctx) => verifyTaskCreation(client, ctx),
  },
};

/** Time zones have aliases, such as Asia/Saigon and Asia/Ho_Chi_Minh, so the clocks are compared instead of the names. */
function sameClock(a: string, b: string, now: number): boolean {
  return Array.from({ length: 13 }, (_, month) => now + month * MONTH_MS).every(
    (instant) => offsetMinutes(instant, a) === offsetMinutes(instant, b),
  );
}

import {
  NER_CONFIG_VERSION,
  NER_DEFAULT_CONFIG,
  NER_TYPE,
  nerConfigSchema,
  nerRunInputSchema,
  type NerConfig,
} from '../../../shared/automations/notion-expiration-reminder';
import type { AutomationDefinition } from '../../platform/definitions';
import { actions } from './actions';
import { exportData, importData } from './backup';
import { readinessIssues } from './readiness';
import { retryInput, runReminder } from './run';
import { ensureBaseline } from './store';

export const notionExpirationReminder: AutomationDefinition<NerConfig> = {
  type: NER_TYPE,
  name: 'Notion Expiration Reminder → TickTick',
  description: 'Creates one TickTick task for each Notion entry that is about to expire.',
  configSchema: nerConfigSchema,
  configVersion: NER_CONFIG_VERSION,
  migrateConfig: (config) => config,
  defaultConfig: NER_DEFAULT_CONFIG,
  defaultSchedule: { kind: 'daily', time: '06:00' },
  connectionIds: ({ notionConnectionId, tickTickConnectionId }) =>
    [notionConnectionId, tickTickConnectionId].filter((id) => id !== null),
  readiness: readinessIssues,
  onActivate: ensureBaseline,
  runInput: nerRunInputSchema,
  retryInput,
  run: runReminder,
  actions,
  exportData,
  importData,
};

/** Runs the real automation against D1, the real effect ledger and the in-memory services. */
import { env } from 'cloudflare:workers';
import { vi } from 'vitest';
import type { RunTrigger } from '../../src/shared/api';
import {
  NER_DEFAULT_CONFIG,
  type NerConfig,
  type NerEntryList,
  type NerPreview,
} from '../../src/shared/automations/notion-expiration-reminder';
import { zonedToInstant } from '../../src/shared/time';
import { notionExpirationReminder as definition } from '../../src/worker/automations/notion-expiration-reminder';
import type { AutomationContext, IntegrationDefinition, RunItemInput, RunOutcome } from '../../src/worker/platform/definitions';
import { EffectLedger } from '../../src/worker/platform/effects';
import { AppError, type IntegrationError } from '../../src/worker/platform/errors';
import { CallBudget } from '../../src/worker/platform/http';
import {
  DATA_SOURCE_ID,
  FakeServices,
  NOTION_TOKEN,
  PROPERTY_IDS,
  TICKTICK_TOKEN,
  type FakeEntry,
} from '../integrations/fake-services';

export const NOTION = 'notion-connection';
export const TICKTICK = 'ticktick-connection';

export type RunReport = RunOutcome & { items: RunItemInput[] };

export class Scenario {
  readonly automationId = crypto.randomUUID();
  timeZone = 'Asia/Ho_Chi_Minh';
  now = 0;
  readonly services = new FakeServices(() => this.now);
  readonly notion = this.services.notion;
  readonly ticktick = this.services.ticktick;
  readonly effects = new EffectLedger(env.DB, this.automationId, () => this.now);
  readonly connections = new Map<string, { integrationId: string; token: string; credentialsSetAt?: number }>([
    [NOTION, { integrationId: 'notion', token: NOTION_TOKEN }],
    [TICKTICK, { integrationId: 'ticktick', token: TICKTICK_TOKEN }],
  ]);
  readonly connectionErrors: IntegrationError[] = [];
  state: Record<string, unknown> = {};
  /** External calls that one run or action may make. */
  calls: number | undefined;
  config: NerConfig = {
    ...NER_DEFAULT_CONFIG,
    notionConnectionId: NOTION,
    tickTickConnectionId: TICKTICK,
    dataSource: { id: DATA_SOURCE_ID, name: 'Time Track' },
    expirationProperty: { id: PROPERTY_IDS.expiration, name: 'Expired' },
    statusProperty: { id: PROPERTY_IDS.status, name: 'Status' },
    excludedStatuses: ['Done', 'Cancelled'],
    defaultLeadDays: 7,
  };

  constructor(date: string, time = '06:00') {
    this.goTo(date, time);
    vi.stubGlobal('fetch', this.services.fetch);
  }

  goTo(date: string, time = '06:00'): void {
    this.now = zonedToInstant(date, time, this.timeZone);
  }

  /** Adds a Notion entry and returns its id in the form used by the app. */
  entry(title: string, expires: FakeEntry['expires'], status: string | null = null): string {
    return this.notion.add({ title, expires, status }).id.replaceAll('-', '');
  }

  page(pageId: string): FakeServices['notion']['pages'][number] {
    return this.notion.pages.find(({ id }) => id.replaceAll('-', '') === pageId)!;
  }

  context(): AutomationContext<NerConfig> {
    const budget = new CallBudget(this.calls);
    const open = async <Client>(integration: IntegrationDefinition<Client>, connectionId: string) => {
      const connection = this.connections.get(connectionId);
      if (connection?.integrationId !== integration.id) {
        throw new AppError('connection_missing', `The ${integration.name} connection does not exist.`, 409);
      }
      const client = integration.createClient(
        { token: connection.token },
        {
          env,
          budget,
          now: () => this.now,
          timeZone: this.timeZone,
          onError: async (error) => void this.connectionErrors.push(error),
        },
      );
      return { client, credentialsSetAt: connection.credentialsSetAt ?? 0 };
    };
    return {
      automationId: this.automationId,
      config: this.config,
      timeZone: this.timeZone,
      now: () => this.now,
      db: env.DB,
      budget,
      effects: this.effects,
      connect: async (integration, connectionId) => (await open(integration, connectionId)).client,
      open,
      getState: async () => structuredClone(this.state),
      setState: async (patch) => {
        for (const [key, value] of Object.entries(JSON.parse(JSON.stringify(patch)) as Record<string, unknown>)) {
          if (value === null) delete this.state[key];
          else this.state[key] = value;
        }
      },
    };
  }

  async run(input?: { pageIds: string[] }, trigger: RunTrigger = 'manual'): Promise<RunReport> {
    const items: RunItemInput[] = [];
    const outcome = await definition.run({
      ...this.context(),
      run: { id: crypto.randomUUID(), trigger, input },
      recordItem: async (item) => void items.push(item),
    });
    return { ...outcome, items };
  }

  async action<Result = any>(name: string, input: object = {}): Promise<Result> {
    const action = definition.actions[name]!;
    return (await action.handler(this.context(), action.input.parse(input) as never)) as Result;
  }

  /** Unlike the action, this includes excluded entries. */
  list(config?: NerConfig): Promise<NerEntryList> {
    return this.action('listEntries', { config, includeExcluded: true });
  }

  preview(config?: NerConfig): Promise<NerPreview> {
    return this.action('preview', { config });
  }

  setLead(pageId: string, days: number): Promise<unknown> {
    return this.action('setOverride', { pageId, override: { mode: 'days', days } });
  }

  /** Titles of all tasks in TickTick, in creation order. */
  titles(): string[] {
    return this.ticktick.tasks.map(({ title }) => title);
  }

  /** Everything this automation has stored permanently. */
  async stored(): Promise<{ effects: Record<string, unknown>[]; overrides: Record<string, unknown>[] }> {
    const rows = async (table: string) =>
      (
        await env.DB.prepare(`SELECT * FROM ${table} WHERE automation_id = ?1`)
          .bind(this.automationId)
          .all<Record<string, unknown>>()
      ).results;
    return { effects: await rows('effects'), overrides: await rows('ner_overrides') };
  }
}

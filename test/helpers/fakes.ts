import { vi } from 'vitest';
import { z } from 'zod';
import { registerAutomation } from '../../src/worker/automations/registry';
import { registerIntegration } from '../../src/worker/integrations/registry';
import type { AutomationDefinition, IntegrationDefinition, RunContext } from '../../src/worker/platform/definitions';
import { IntegrationError, type IntegrationErrorKind } from '../../src/worker/platform/errors';

export interface FakeConfig {
  /** Required before the automation can run. */
  greeting: string;
  connectionId: string;
}

export type FakeRun = AutomationDefinition<FakeConfig>['run'];

/** Registers an automation that is ready to run, unless the overrides say otherwise. */
export function fakeAutomation(overrides: Partial<AutomationDefinition<FakeConfig>> = {}) {
  const run = vi.fn<FakeRun>(overrides.run ?? (async () => ({ summary: 'Nothing to do' })));
  const definition: AutomationDefinition<FakeConfig> = {
    type: 'greeter',
    name: 'Greeter',
    description: 'Says hello.',
    configSchema: z.object({ greeting: z.string(), connectionId: z.string() }),
    configVersion: 1,
    migrateConfig: (config) => config,
    defaultConfig: { greeting: 'Hello', connectionId: '' },
    defaultSchedule: { kind: 'daily', time: '06:00' },
    connectionIds: ({ connectionId }) => (connectionId ? [connectionId] : []),
    readiness: ({ greeting }) => (greeting ? [] : [{ code: 'greeting_missing', message: 'Enter a greeting.' }]),
    actions: {},
    ...overrides,
    run,
  };
  registerAutomation(definition);
  return { ...definition, run };
}

export const record = (ctx: RunContext<FakeConfig>, key: string, status: 'success' | 'failed' | 'skipped') =>
  ctx.recordItem({ key, title: `Item ${key}`, status });

export const serviceError = (kind: IntegrationErrorKind, retryAfterMs: number | null = null) =>
  new IntegrationError('Mailbox', kind, 'not_applied', `Mailbox: ${kind}`, null, retryAfterMs);

export interface FakeClient {
  token: string;
  /** Fails the way HttpClient does. */
  fail: (kind: IntegrationErrorKind) => Promise<never>;
}

/** Registers an integration that accepts every token except "revoked" and "broken". */
export function fakeIntegration(overrides: Partial<IntegrationDefinition<FakeClient>> = {}) {
  const definition: IntegrationDefinition<FakeClient> = {
    id: 'mailbox',
    name: 'Mailbox',
    description: 'A fake service.',
    credentialFields: [
      { key: 'token', label: 'Token' },
      { key: 'server', label: 'Server' },
    ],
    setupSteps: [],
    createClient: ({ token = '' }, ctx) => ({
      token,
      fail: async (kind) => {
        const error = serviceError(kind);
        await ctx.onError(error);
        throw error;
      },
    }),
    test: async (client) => {
      if (client.token === 'broken') throw new Error(`Bug that mentions ${client.token}`);
      if (client.token === 'revoked') return client.fail('auth');
      return { status: 'ok', message: 'Works', accountLabel: 'me@example.test', checks: [{ label: 'Read', ok: true }] };
    },
    ...overrides,
  };
  registerIntegration(definition);
  return definition;
}

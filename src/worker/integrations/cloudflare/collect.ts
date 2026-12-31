import { z } from 'zod';
import type { IntegrationContext } from '../../platform/definitions';
import { checkAnalytics, readAnalytics, readR2Analytics, type Analytics } from './analytics';
import type { CloudflareAccount, CloudflareClient, ListRequest } from './client';
import { allParts, attempt, failure, mapPart, PERMISSIONS, type Part, type Permission } from './parts';
import { periodsAt, r2Period, type BillingPeriod, type Periods } from './periods';
import {
  deploymentsOf,
  LISTS,
  schedulesSchema,
  settingsSchema,
  type Binding,
  type ListItem,
  type ListName,
} from './resources';

export type Lists = { [Name in ListName]: Part<ListItem<Name>[]> };

/** Everything the report is made of. */
export interface AccountData {
  accountName: string;
  readAt: number;
  periods: Periods;
  r2Period: BillingPeriod;
  lists: Lists;
  analytics: Analytics;
  /** Deployments of this month for every Pages project. */
  deployments: Part<{ project: string; count: number }[]>;
  cronTriggers: Part<{ script: string; count: number }[]>;
  bindings: { script: string; bindings: Part<Binding[]> }[];
}

/**
 * Reads the account with as few requests as possible. The lists and the analytics come first because every number
 * depends on them. What is left of the budget goes to the requests that are needed for every single Worker.
 */
export async function collect(client: CloudflareClient, { budget, now }: IntegrationContext): Promise<AccountData> {
  const readAt = now();
  const periods = periodsAt(readAt);
  const account = await client.findAccount();

  const pendingLists = readLists(client, account);
  const [analytics, lists, r2] = await Promise.all([
    readAnalytics(client, account, periods),
    pendingLists.all,
    pendingLists.subscriptions.then(async (subscriptions) => {
      const period = r2Period(subscriptions.ok ? subscriptions.data : [], readAt);
      return { period, analytics: await readR2Analytics(client, account, period) };
    }),
  ]);
  const deployments = await readDeployments(client, account, lists.projects, periods);

  const scripts = lists.scripts.ok ? lists.scripts.data.map(({ id }) => id) : [];
  const readScripts = <Data>(names: string[], read: (path: string) => Promise<Data>) =>
    Promise.all(
      names.map((name) => attempt('Workers Scripts', () => read(`workers/scripts/${encodeURIComponent(name)}`))),
    );

  let cronTriggers: AccountData['cronTriggers'];
  if (!lists.scripts.ok) {
    cronTriggers = lists.scripts;
  } else if (budget.remaining < scripts.length) {
    // Only the sum of all Workers is of any use, so nothing is spent on a part of it.
    cronTriggers = failure('budget', 'The account has too many Workers to read the cron triggers of all of them.');
  } else {
    const parts = await readScripts(scripts, (path) => client.get(account, `${path}/schedules`, schedulesSchema));
    cronTriggers = mapPart(allParts(parts), (all) =>
      all.map(({ schedules }, index) => ({ script: scripts[index]!, count: schedules?.length ?? 0 })),
    );
  }

  const settings = await readScripts(scripts, async (path) => {
    const { bindings } = await client.get(account, `${path}/settings`, settingsSchema);
    return bindings;
  });

  return {
    accountName: account.name,
    readAt,
    periods,
    r2Period: r2.period,
    lists,
    analytics: { ...analytics, ...r2.analytics },
    deployments,
    cronTriggers,
    bindings: scripts.map((script, index) => ({ script, bindings: settings[index]! })),
  };
}

function readLists(client: CloudflareClient, account: CloudflareAccount) {
  const requests: { [Name in ListName]: ListRequest<z.ZodType<ListItem<Name>>> } = LISTS;
  const read = <Name extends ListName>(name: Name): Promise<Part<ListItem<Name>[]>> =>
    attempt(LISTS[name].permission, () => client.list(account, requests[name]));
  const subscriptions = read('subscriptions');
  const names = (Object.keys(LISTS) as ListName[]).filter((name) => name !== 'subscriptions');
  const all = Promise.all([
    subscriptions.then((part) => ['subscriptions', part]),
    ...names.map(async (name) => [name, await read(name)]),
  ]).then((entries) => Object.fromEntries(entries) as Lists);
  return { subscriptions, all };
}

async function readDeployments(
  client: CloudflareClient,
  account: CloudflareAccount,
  projects: Lists['projects'],
  { monthStart }: Periods,
): Promise<AccountData['deployments']> {
  if (!projects.ok) return projects;
  const isOlder = ({ created_on: createdOn }: { created_on: number }) => createdOn < monthStart;
  const parts = await Promise.all(
    projects.data
      .filter(({ latest_deployment: latest }) => latest && !isOlder(latest))
      .map(({ name }) =>
        attempt('Cloudflare Pages', async () => {
          const deployments = await client.list(account, deploymentsOf(name), isOlder);
          const count = deployments.filter((deployment) => !isOlder(deployment) && !deployment.is_skipped).length;
          return { project: name, count };
        }),
      ),
  );
  return allParts(parts);
}

/** Tries every permission once, with one small request each. */
export async function checkPermissions(
  client: CloudflareClient,
  account: CloudflareAccount,
  now: number,
): Promise<{ permission: Permission; result: Part<unknown> }[]> {
  const lists = Object.values(LISTS);
  return Promise.all(
    PERMISSIONS.map(async (permission) => {
      if (permission === 'Account Settings') return { permission, result: { ok: true, data: account } };
      const list = lists.find((candidate) => candidate.permission === permission);
      const result = list
        ? await attempt(permission, () => client.get(account, list.path, z.unknown()))
        : await checkAnalytics(client, account, periodsAt(now));
      return { permission, result };
    }),
  );
}

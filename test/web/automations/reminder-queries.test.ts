import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NER_DEFAULT_CONFIG, type NerConfig } from '../../../src/shared/automations/notion-expiration-reminder';
import { queryClient } from '../../../src/web/api/queries';
import {
  entriesQuery,
  refreshEntries,
  storeOverride,
} from '../../../src/web/automations/notion-expiration-reminder/queries';

const config: NerConfig = {
  ...NER_DEFAULT_CONFIG,
  statusProperty: { id: 'status', name: 'Status' },
  excludedStatuses: ['Done'],
};
const disabled = { mode: 'disabled' } as const;

interface Request {
  includeExcluded: boolean;
  answer(mode: 'default' | 'disabled'): void;
}
let requests: Request[];
let cleanups: (() => void)[];

beforeEach(() => {
  requests = [];
  cleanups = [];
  vi.stubGlobal('fetch', (_: string, init: RequestInit) => {
    const { includeExcluded } = JSON.parse(String(init.body)) as { includeExcluded: boolean };
    return new Promise((resolve) => {
      const answer = (mode: string) =>
        resolve(Response.json({ entries: [{ pageId: 'page', override: { mode } }], unresolved: [] }));
      requests.push({ includeExcluded, answer });
    });
  });
});
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

function observe(includeCompleted: boolean, settings = config) {
  const observer = new QueryObserver(queryClient, entriesQuery('reminder', settings, includeCompleted));
  const stop = observer.subscribe(() => {});
  cleanups.push(stop);
  return { stop, mode: () => observer.getCurrentResult().data?.entries[0]!.override.mode };
}

async function answer(index: number, mode: 'default' | 'disabled'): Promise<void> {
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(index));
  requests[index]!.answer(mode);
}
const settled = () => vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));

describe('the lists of open and of all entries', () => {
  it('are the same request when no status is excluded', async () => {
    const lists = [observe(false, NER_DEFAULT_CONFIG), observe(true, NER_DEFAULT_CONFIG)];
    await answer(0, 'default');
    await settled();
    expect(requests).toMatchObject([{ includeExcluded: true }]);
    expect(lists.map((list) => list.mode())).toEqual(['default', 'default']);
  });

  it('keep a change that was saved while one of them was loading for the first time', async () => {
    const open = observe(false);
    await answer(0, 'default');
    await settled();
    const all = observe(true);
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    storeOverride('reminder', 'page', disabled);
    expect(open.mode()).toBe('disabled');
    requests[1]!.answer('default');
    await vi.waitFor(() => expect(requests.filter(({ includeExcluded }) => includeExcluded)).toHaveLength(2));
    for (const request of requests) request.answer('disabled');
    await settled();
    expect([open.mode(), all.mode()]).toEqual(['disabled', 'disabled']);
  });

  it('are loaded again when they become visible after a refresh, even if a row was changed since', async () => {
    const open = observe(false);
    await answer(0, 'default');
    await settled();
    open.stop();
    observe(true);
    await answer(1, 'default');
    await settled();

    void refreshEntries('reminder');
    await answer(2, 'default');
    await settled();
    storeOverride('reminder', 'page', disabled);
    await settled();
    expect(requests).toHaveLength(3);

    observe(false);
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    expect(requests[3]!.includeExcluded).toBe(false);
  });
});

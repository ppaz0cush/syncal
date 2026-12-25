import { QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { AutomationDetail } from '../../src/shared/api';
import { automationQuery, queryClient, storeAutomation } from '../../src/web/api/queries';

afterEach(() => vi.unstubAllGlobals());

it('keeps the answer of a change when an older request finishes later', async () => {
  const version = (name: string) => ({ id: 'reminder', name }) as AutomationDetail;
  const answers: ((automation: AutomationDetail) => void)[] = [];
  vi.stubGlobal(
    'fetch',
    () => new Promise((resolve) => answers.push((automation) => resolve(Response.json(automation)))),
  );
  const observer = new QueryObserver(queryClient, automationQuery('reminder'));
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(answers).toHaveLength(1));

  storeAutomation(version('new'));
  answers[0]!(version('old'));
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]!(version('new'));
  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(observer.getCurrentResult().data?.name).toBe('new');
  unsubscribe();
});

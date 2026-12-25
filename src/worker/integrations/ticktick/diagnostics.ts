import type { ConnectionCheck, ConnectionTestResult } from '../../../shared/api';
import { addDays, toLocalDate } from '../../../shared/time';
import { failedTest } from '../../platform/connection-test';
import type { IntegrationContext } from '../../platform/definitions';
import { IntegrationError } from '../../platform/errors';
import { TASK_STATUS, type TickTickClient, type TickTickTask } from './client';
import { dayOf, startOfDay } from './dates';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Creates one test task, checks everything syncal relies on, and removes the task again, whatever the checks say.
 * The lookups matter most: they decide whether a task whose creation was unclear is created a second time.
 */
export async function verifyTaskCreation(
  client: TickTickClient,
  ctx: Pick<IntegrationContext, 'now' | 'timeZone'>,
  wait: (ms: number) => Promise<unknown> = (ms) => scheduler.wait(ms),
): Promise<ConnectionTestResult> {
  const { timeZone } = ctx;
  const startedAt = ctx.now();
  const today = toLocalDate(startedAt, timeZone);
  const id = crypto.randomUUID().replaceAll('-', '');
  const title = `syncal connection test ${id.slice(0, 8)} (safe to delete)`;
  const url = `https://www.notion.so/syncal-connection-test-${id}`;
  const content = `Created by syncal to check this connection. It is removed automatically.\nNotion: ${url}`;

  const checks: ConnectionCheck[] = [];
  const check = async (label: string, test: () => Promise<boolean>, problem: string): Promise<boolean> => {
    let ok = false;
    let detail: string | undefined = problem;
    try {
      ok = await test();
    } catch (error) {
      if (!(error instanceof IntegrationError)) throw error;
      detail = error.message;
    }
    checks.push(ok ? { label, ok } : { label, ok, detail });
    return ok;
  };

  /** A new task may need a moment to appear in lists. */
  const eventually = async (test: () => Promise<boolean>): Promise<boolean> => {
    for (const pause of [1000, 2000]) {
      if (await test()) return true;
      await wait(pause);
    }
    return test();
  };

  const nearToday = { from: startOfDay(addDays(today, -1), timeZone), to: startOfDay(addDays(today, 2), timeZone) };

  let task: TickTickTask;
  try {
    task = await client.createTask({ title, content, date: today, timeZone });
    checks.push({ label: 'Create a test task', ok: true });
  } catch (error) {
    if (!(error instanceof IntegrationError)) throw error;
    checks.push({ label: 'Create a test task', ok: false, detail: error.message });
    if (error.outcome === 'not_applied') return failedTest(error, checks);
    const found = await findByTitle();
    if (found === null) {
      const message = `TickTick did not confirm the test task. If "${title}" shows up in your Inbox, delete it.`;
      return { ...failedTest(error, checks), message };
    }
    task = found;
  }

  const projectId = task.projectId ?? 'inbox';
  const hasTask = (tasks: TickTickTask[]) => tasks.some((other) => other.id === task.id);
  let removed = false;
  try {
    await inspect();
  } finally {
    removed = await remove();
  }

  if (!removed) {
    const message = `The test task "${title}" could not be deleted. Delete it in your TickTick Inbox.`;
    return { status: 'error', message, checks };
  }
  const failed = checks.filter((item) => !item.ok).length;
  if (failed === 0) {
    return { status: 'ok', message: 'Task creation works. The test task was deleted again.', checks };
  }
  const message = `${failed} of ${checks.length} checks failed. The test task was deleted again.`;
  return { status: 'error', message, checks };

  async function inspect(): Promise<void> {
    let copy: TickTickTask | null = null;
    await check(
      'Read the task back',
      () => eventually(async () => (copy = await client.getTask(projectId, task.id)) !== null),
      'TickTick does not return the task.',
    );
    const actual = copy as TickTickTask | null;
    if (actual !== null) {
      const dueOn = dayOf(actual.dueDate, timeZone);
      const expect = (label: string, ok: boolean, detail: string) =>
        checks.push(ok ? { label, ok } : { label, ok, detail });
      expect('It is an all-day task', actual.isAllDay === true, 'TickTick turned it into a task with a time.');
      expect('It is due today', dueOn === today, `Expected ${today}, but TickTick reports ${dueOn ?? 'no due date'}.`);
      expect('The title is unchanged', actual.title === title, 'TickTick changed the title.');
      expect('The description is unchanged', actual.content === content, 'TickTick changed the description.');
      expect('The link is unchanged', actual.content?.includes(url) === true, 'TickTick changed the link.');
    }

    await check(
      'It is in the Inbox',
      () => eventually(async () => hasTask(await client.listUndone(nearToday, ['inbox']))),
      'TickTick did not list the task in the Inbox.',
    );
    await check(
      'The lookup of open tasks finds it',
      () => eventually(async () => hasTask(await client.listUndone(nearToday))),
      'The task is missing from the open tasks.',
    );
    await check(
      'The lookup by date finds it',
      () => eventually(async () => hasTask(await client.filterTasks(nearToday, Object.values(TASK_STATUS)))),
      'The task is missing from the filtered tasks.',
    );
    await check(
      'The lookup of completed tasks finds it',
      async () => {
        await client.completeTask(projectId, task.id);
        const range = { from: startedAt - HOUR_MS, to: startedAt + DAY_MS };
        return eventually(async () => hasTask(await client.listCompleted(range)));
      },
      'The task is missing from the completed tasks.',
    );
  }

  async function remove(): Promise<boolean> {
    return check(
      'Delete the test task',
      async () => {
        await client.deleteTask(projectId, task.id);
        // A deleted task may stay readable by id for a while, but no longer shows up in lists.
        return eventually(
          async () =>
            (await client.getTask(projectId, task.id)) === null ||
            !hasTask(await client.filterTasks(nearToday, Object.values(TASK_STATUS))),
        );
      },
      'The task still exists.',
    );
  }

  async function findByTitle(): Promise<TickTickTask | null> {
    let found: TickTickTask | null = null;
    try {
      await eventually(async () => {
        found = (await client.listUndone(nearToday)).find((other) => other.title === title) ?? null;
        return found !== null;
      });
    } catch (error) {
      if (!(error instanceof IntegrationError)) throw error;
    }
    return found;
  }
}

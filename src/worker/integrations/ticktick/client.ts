import { z } from 'zod';
import type { LocalDate } from '../../../shared/time';
import type { IntegrationContext } from '../../platform/definitions';
import { IntegrationError } from '../../platform/errors';
import { HttpClient, type HttpRequest } from '../../platform/http';
import { formatStartOfDay } from './dates';

const DEFAULT_BASE_URL = 'https://api.ticktick.com';

/** The completed and filter lookups return at most this many tasks without telling that there are more. */
export const LOOKUP_LIMIT = 200;
/** Longest range the undone lookup accepts. TickTick answers a longer one with an empty list, not with an error. */
export const UNDONE_RANGE_MS = 14 * 86_400_000 - 1000;

export const TASK_STATUS = { wontDo: -1, open: 0, completed: 2 } as const;

const text = z.string().nullish().catch(null).transform((value) => value ?? null);

const taskSchema = z.looseObject({
  id: z.string().min(1),
  projectId: text,
  title: text,
  content: text,
  /** Holds the description of checklist tasks. */
  desc: text,
  isAllDay: z.boolean().nullish().catch(null),
  startDate: text,
  dueDate: text,
});
export type TickTickTask = z.infer<typeof taskSchema>;

const projectSchema = z.looseObject({ id: z.string().min(1), name: text });
export type TickTickProject = z.infer<typeof projectSchema>;

const projectDataSchema = z.looseObject({ tasks: z.array(taskSchema).nullish() });
const preferencesSchema = z.looseObject({ timeZone: text });

/** An all-day task in the Inbox. */
export interface NewTask {
  title: string;
  content: string;
  date: LocalDate;
  timeZone: string;
}

/** Instants in epoch milliseconds, both inclusive. */
export interface TimeRange {
  from: number;
  to: number;
}

/**
 * TickTick Open API client.
 *
 * TickTick repeats the token in the body of 401 responses, so error bodies are never read here.
 */
export class TickTickClient {
  private readonly http: HttpClient;
  private readonly baseUrl: string;

  constructor(
    private readonly token: string,
    ctx: Pick<IntegrationContext, 'env' | 'budget' | 'onError'>,
  ) {
    this.baseUrl = `${ctx.env.TICKTICK_API_BASE ?? DEFAULT_BASE_URL}/open/v1`;
    this.http = new HttpClient({ service: 'TickTick', budget: ctx.budget, onError: ctx.onError });
  }

  /**
   * NOT idempotent: every call can create another task. It is never repeated automatically, and an unreadable success
   * is reported as an unknown outcome.
   */
  async createTask(task: NewTask): Promise<TickTickTask> {
    const day = formatStartOfDay(task.date, task.timeZone);
    const body = await this.send('POST', '/task', {
      // Without a project id the task goes to the Inbox.
      json: {
        title: task.title,
        content: task.content,
        isAllDay: true,
        startDate: day,
        dueDate: day,
        timeZone: task.timeZone,
      },
      idempotent: false,
    });
    return this.parse(taskSchema, body);
  }

  /** Null when the task does not exist. */
  async getTask(projectId: string, taskId: string): Promise<TickTickTask | null> {
    try {
      const body = await this.read('GET', taskPath(projectId, taskId));
      return body === null ? null : this.parse(taskSchema, body);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** Succeeds as well when the task is already gone. */
  async deleteTask(projectId: string, taskId: string): Promise<void> {
    try {
      await this.send('DELETE', taskPath(projectId, taskId), { idempotent: true });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async completeTask(projectId: string, taskId: string): Promise<void> {
    await this.send('POST', `${taskPath(projectId, taskId)}/complete`, { idempotent: false });
  }

  /** All lists except the Inbox, which TickTick leaves out. */
  async listProjects(): Promise<TickTickProject[]> {
    return this.parse(z.array(projectSchema), await this.read('GET', '/project'));
  }

  async getPreferences(): Promise<{ timeZone: string | null }> {
    return this.parse(preferencesSchema, await this.read('POST', '/preference'));
  }

  /** Open tasks in the Inbox. The id "inbox" is not documented for this endpoint, so do not depend on it. */
  async listInboxTasks(): Promise<TickTickTask[]> {
    return this.parse(projectDataSchema, await this.read('GET', '/project/inbox/data')).tasks ?? [];
  }

  /** Open tasks dated within a range of at most UNDONE_RANGE_MS, in all lists unless project ids are given. */
  async listUndone(range: TimeRange, projectIds?: string[]): Promise<TickTickTask[]> {
    if (range.to - range.from > UNDONE_RANGE_MS) throw new RangeError('The range of undone tasks is too long');
    return this.lookup('/task/undone', {
      ...(projectIds ? { projectIds } : {}),
      startDate: formatUtc(range.from).replace(/\.\d{3}/, ''),
      endDate: formatUtc(range.to).replace(/\.\d{3}/, ''),
    });
  }

  /** Tasks completed within the range, in all lists. At most LOOKUP_LIMIT. */
  async listCompleted(range: TimeRange): Promise<TickTickTask[]> {
    return this.lookup('/task/completed', { startDate: formatUtc(range.from), endDate: formatUtc(range.to) });
  }

  /** Tasks starting within the range and having one of the statuses, in all lists. At most LOOKUP_LIMIT. */
  async filterTasks(range: TimeRange, status: number[]): Promise<TickTickTask[]> {
    return this.lookup('/task/filter', { startDate: formatUtc(range.from), endDate: formatUtc(range.to), status });
  }

  /** An empty answer is not an empty list: callers conclude from a list that a task does not exist. */
  private async lookup(path: string, json: Record<string, unknown>): Promise<TickTickTask[]> {
    return this.parse(z.array(taskSchema), await this.read('POST', path, json));
  }

  private read(method: 'GET' | 'POST', path: string, json?: unknown): Promise<unknown> {
    return this.send(method, path, { json, idempotent: true });
  }

  private async send(
    method: HttpRequest['method'],
    path: string,
    options: Pick<HttpRequest, 'json' | 'idempotent'>,
  ): Promise<unknown> {
    const { body } = await this.http.request({
      method,
      url: `${this.baseUrl}${path}`,
      headers: { Authorization: `Bearer ${this.token}` },
      ...options,
    });
    return body;
  }

  private parse<Schema extends z.ZodType>(schema: Schema, value: unknown): z.infer<Schema> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw this.http.badResponse();
    return parsed.data;
  }
}

function taskPath(projectId: string, taskId: string): string {
  return `/project/${encodeURIComponent(projectId)}/task/${encodeURIComponent(taskId)}`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof IntegrationError && error.kind === 'not_found';
}

/** 2026-03-01T00:58:20.000+0000 */
function formatUtc(instant: number): string {
  return new Date(instant).toISOString().replace('Z', '+0000');
}

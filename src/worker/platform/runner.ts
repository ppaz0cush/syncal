import { DurableObject } from 'cloudflare:workers';
import type { RunCounts, StartRunResult } from '../../shared/api';
import { nextRunAfter, type Schedule } from '../../shared/schedule';
import type { Env } from '../env';
import {
  loadAutomation,
  notReady,
  requireDefinition,
  scheduleStatement,
  type Automation,
} from './automations';
import { readUsage } from './connections';
import { createContext } from './context';
import type { RunItemInput, RunOutcome } from './definitions';
import { AppError, logUnexpected, toSafeError } from './errors';
import { followUpForError, followUpForUnresolved, planFollowUp, type FollowUpRequest } from './follow-up';
import { automationRegistry } from './registry';
import { toRpcResult, type RpcResult } from './rpc';
import { addItem, enqueue, findRunning, finishRun, nextDue, takeNext, type RunResult } from './run-queue';
import { countItems, requireRetryable, type RunRow } from './runs';
import { loadSettings } from './settings';
import { exportFile, importFile } from './transfer';
import { invalidInput, parseInput, parseJson } from './validation';

const MINUTE_MS = 60_000;
/** Number of alarms in a row that failed for technical reasons, for example because D1 was not available. */
const FAILURES = 'alarm_failures';

const changedMeanwhile = () =>
  new AppError('conflict', 'The automation was changed in the meantime. Try again.', 409);

/**
 * Executes the work of one automation; its name is the automation id. Everything it needs to know is in D1, so losing
 * an instance or an alarm never loses work: the next alarm, start or hourly check picks it up.
 *
 * Runs happen in alarm() only. A Durable Object has at most one active alarm, which makes runs strictly sequential.
 */
export class AutomationRunner extends DurableObject<Env> {
  private arming: Promise<unknown> = Promise.resolve();

  private get id(): string {
    return this.ctx.id.name!;
  }

  // --- Starting runs ------------------------------------------------------------------------------

  start(input: unknown): Promise<RpcResult<StartRunResult>> {
    return toRpcResult('runner.start', () => this.enqueue('manual', input, null));
  }

  retry(runId: string): Promise<RpcResult<StartRunResult>> {
    return toRpcResult('runner.retry', async () => {
      const { row, failedKeys } = await requireRetryable(this.env.DB, runId);
      const original = row.input === null ? undefined : parseJson(row.input);
      const { retryInput } = requireDefinition(this.id);
      return this.enqueue('retry', retryInput ? retryInput(original, failedKeys) : original, runId);
    });
  }

  private async enqueue(trigger: 'manual' | 'retry', input: unknown, retryOf: string | null): Promise<StartRunResult> {
    const { definition, issues } = await loadAutomation(this.env, this.id);
    let json: string | null = null;
    if (input !== undefined) {
      if (!definition.runInput) throw invalidInput([{ path: 'input', message: 'This automation accepts no input' }]);
      json = JSON.stringify(parseInput(definition.runInput, input, 'input') ?? null);
    }
    if (issues.length > 0) throw notReady(issues);

    const result = await enqueue(this.env.DB, { automationId: this.id, trigger, input: json, retryOf });
    // Also when nothing was created: this revives an active run whose alarm was lost.
    await this.arm();
    if (!result.created && json !== null) {
      throw new AppError('run_in_progress', 'Another run is still in progress. Try again when it has finished.', 409);
    }
    return result;
  }

  // --- Settings that affect the schedule ----------------------------------------------------------

  enable(): Promise<RpcResult<null>> {
    return toRpcResult('runner.enable', async () => {
      const automation = await loadAutomation(this.env, this.id);
      const { definition, row, schedule, config, issues } = automation;
      if (row.enabled) return null;
      if (!config || issues.length > 0) throw notReady(issues);
      const { timeZone } = await loadSettings(this.env.DB);
      await definition.onActivate?.(createContext(this.env, automation, config.value, timeZone));

      const now = Date.now();
      const { meta } = await this.env.DB.prepare(
        `UPDATE automations SET enabled = 1, next_run_at = ?4, updated_at = ?5
         WHERE id = ?1 AND config = ?2 AND schedule = ?3`,
      )
        .bind(this.id, row.config, row.schedule, nextRunAfter(schedule, now, timeZone), now)
        .run();
      if (meta.changes === 0) throw changedMeanwhile();
      await this.arm();
      return null;
    });
  }

  /** Also cancels a waiting follow-up. A run that is queued or running still finishes. */
  disable(): Promise<RpcResult<null>> {
    return toRpcResult('runner.disable', async () => {
      await this.env.DB.prepare(
        `UPDATE automations SET enabled = 0, next_run_at = NULL, follow_up_at = NULL, follow_up_input = NULL,
           follow_up_attempts = 0, updated_at = ?2 WHERE id = ?1 AND enabled = 1`,
      )
        .bind(this.id, Date.now())
        .run();
      await this.arm();
      return null;
    });
  }

  setSchedule(schedule: Schedule): Promise<RpcResult<null>> {
    return toRpcResult('runner.setSchedule', async () => {
      await loadAutomation(this.env, this.id);
      const { timeZone } = await loadSettings(this.env.DB);
      const next = nextRunAfter(schedule, Date.now(), timeZone);
      await scheduleStatement(this.env.DB, this.id, schedule, next).run();
      await this.arm();
      return null;
    });
  }

  /** After a change of the time zone. */
  reschedule(): Promise<RpcResult<null>> {
    return toRpcResult('runner.reschedule', async () => {
      const { row, schedule } = await loadAutomation(this.env, this.id);
      const { timeZone } = await loadSettings(this.env.DB);
      await this.setNextRun(row.schedule, nextRunAfter(schedule, Date.now(), timeZone));
      await this.arm();
      return null;
    });
  }

  /** Called every hour and after an import. Repairs whatever could have been lost. */
  sync(): Promise<RpcResult<null>> {
    return toRpcResult('runner.sync', async () => {
      const { row, schedule } = await loadAutomation(this.env, this.id);
      if (row.enabled && row.next_run_at === null) {
        const { timeZone } = await loadSettings(this.env.DB);
        await this.setNextRun(row.schedule, nextRunAfter(schedule, Date.now(), timeZone));
      }
      await this.arm();
      return null;
    });
  }

  private async setNextRun(schedule: string, nextRunAt: number | null): Promise<void> {
    await this.env.DB.prepare('UPDATE automations SET next_run_at = ?3 WHERE id = ?1 AND enabled = 1 AND schedule = ?2')
      .bind(this.id, schedule, nextRunAt)
      .run();
  }

  // --- Actions ------------------------------------------------------------------------------------

  /** Takes and returns JSON text, which saves the Worker from parsing it. */
  action(name: string, body: string): Promise<RpcResult<string>> {
    return toRpcResult(`${this.id}.${name}`, async () => {
      const automation = await loadAutomation(this.env, this.id);
      const { definition, config, issues } = automation;
      const action = Object.hasOwn(definition.actions, name) ? definition.actions[name] : undefined;
      if (!action) throw new AppError('not_found', 'This action does not exist.', 404);
      // Incomplete is fine: actions help to complete the configuration.
      if (!config) throw notReady(issues);
      const input = parseInput(action.input, body === '' ? {} : parseJson(body));
      const { timeZone } = await loadSettings(this.env.DB);
      const data = await action.handler(createContext(this.env, automation, config.value, timeZone), input as never);
      return JSON.stringify(data ?? null);
    });
  }

  // --- Export, import and usage -------------------------------------------------------------------
  // They belong to no automation. They run in an instance of their own only because of its generous CPU limit.

  exportFile(): Promise<RpcResult<string>> {
    return toRpcResult('transfer.export', async () => JSON.stringify(await exportFile(this.env)));
  }

  importFile(body: ArrayBuffer): Promise<RpcResult<string>> {
    return toRpcResult('transfer.import', async () =>
      JSON.stringify(await importFile(this.env, parseJson(new TextDecoder().decode(body)))),
    );
  }

  readUsage(connectionId: string): Promise<RpcResult<string>> {
    return toRpcResult('connections.usage', async () => JSON.stringify(await readUsage(this.env, connectionId)));
  }

  // --- Execution ----------------------------------------------------------------------------------

  /** Never throws: Cloudflare gives up on an alarm after a few failures. */
  override async alarm(): Promise<void> {
    // Not part of this version of the app. The hourly check continues when it is back.
    if (!automationRegistry.has(this.id)) return;
    try {
      await this.work();
      await this.arm();
      this.ctx.storage.kv.delete(FAILURES);
    } catch (error) {
      logUnexpected('runner.alarm', error);
      const failures = (this.ctx.storage.kv.get<number>(FAILURES) ?? 0) + 1;
      this.ctx.storage.kv.put(FAILURES, failures);
      await this.ctx.storage.setAlarm(Date.now() + Math.min(2 ** (failures - 1), 15) * MINUTE_MS);
    }
  }

  /** Points the alarm at the next due time. One at a time, so that the last call sees the changes of all others. */
  private arm(): Promise<void> {
    const armed = this.arming.then(async () => {
      const due = await nextDue(this.env.DB, this.id);
      if (due === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(due, Date.now()));
    });
    this.arming = armed.catch(() => {});
    return armed;
  }

  private async work(): Promise<void> {
    let automation = await loadAutomation(this.env, this.id);
    const { timeZone } = await loadSettings(this.env.DB);

    const interrupted = await findRunning(this.env.DB, this.id);
    if (interrupted) {
      await this.closeInterrupted(automation, interrupted);
      automation = await loadAutomation(this.env, this.id);
    }
    const run = await takeNext(this.env.DB, automation, timeZone);
    if (run) await this.execute(automation, run, timeZone);
  }

  /** Only one alarm is active at a time, so a run that is still marked as running belongs to an execution that died. */
  private async closeInterrupted({ row }: Automation, run: RunRow): Promise<void> {
    const counts = await countItems(this.env.DB, run.id);
    const result: RunResult = {
      status: 'failed',
      summary: null,
      counts,
      error: { code: 'interrupted', message: 'The run was interrupted before it could finish.' },
    };
    const request: FollowUpRequest = { kind: 'verify', notBefore: 0 };
    // Scheduled runs only start while the automation is enabled. For others nothing is known.
    await this.finish(run, result, request, row.follow_up_attempts, run.trigger === 'schedule');
  }

  private async execute(automation: Automation, run: RunRow, timeZone: string): Promise<void> {
    const { definition, config, issues, row } = automation;
    const counts: RunCounts = { succeeded: 0, failed: 0, skipped: 0 };
    const enabled = row.enabled === 1;
    if (!config || issues.length > 0) {
      const summary = `Not ready: ${issues.map(({ message }) => message).join(' ')}`;
      await this.finish(run, { status: 'skipped', summary, counts, error: null }, undefined, 0, enabled);
      return;
    }

    const ctx = createContext(this.env, automation, config.value, timeZone);
    let seq = 0;
    let result: RunResult;
    let followUp: FollowUpRequest | undefined;
    try {
      const outcome = await definition.run({
        ...ctx,
        run: { id: run.id, trigger: run.trigger, input: run.input === null ? undefined : parseJson(run.input) },
        recordItem: async (item: RunItemInput) => {
          await addItem(this.env.DB, run.id, seq++, item);
          counts[item.status === 'success' ? 'succeeded' : item.status]++;
        },
      });
      const { summary, error = null } = outcome;
      result = { status: outcome.status ?? statusFor(counts), summary, counts, error };
      followUp = outcome.followUp;
    } catch (error) {
      logUnexpected(`${this.id}.run`, error);
      result = { status: 'failed', summary: null, counts, error: toSafeError(error) };
      followUp = followUpForError(error, Date.now()) ?? (await followUpForUnresolved(ctx.effects));
    }
    await this.finish(run, result, followUp, row.follow_up_attempts, enabled);
  }

  /** `attempts` is the number of follow-ups without success so far. Every other kind of run starts from zero. */
  private async finish(
    run: RunRow,
    result: RunResult,
    request: FollowUpRequest | undefined,
    attempts: number,
    wasEnabled: boolean,
  ): Promise<void> {
    const plan = request
      ? planFollowUp(request, {
          attempts: run.trigger === 'follow_up' ? attempts : 0,
          progressed: result.counts.succeeded > 0,
          now: Date.now(),
        })
      : null;
    await finishRun(this.env.DB, run, result, plan, wasEnabled);
  }
}

function statusFor({ succeeded, failed, skipped }: RunCounts): NonNullable<RunOutcome['status']> {
  if (failed === 0) return 'success';
  return succeeded + skipped === 0 ? 'failed' : 'partial';
}

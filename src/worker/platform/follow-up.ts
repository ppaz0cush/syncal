import type { RunOutcome } from './definitions';
import type { EffectLedger } from './effects';
import { IntegrationError } from './errors';

export type FollowUpRequest = NonNullable<RunOutcome['followUp']>;

export interface FollowUpPlan {
  /** Null when there is no point in trying again before the next regular run. */
  at: number | null;
  /** Consecutive follow-ups without any success, including the planned one. */
  attempts: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BACKOFF_MS = [10 * MINUTE_MS, 30 * MINUTE_MS, 2 * HOUR_MS, 6 * HOUR_MS, 12 * HOUR_MS];
/** A service that asks for more patience than this gets another try with the next follow-up anyway. */
const MAX_RETRY_AFTER_MS = 24 * HOUR_MS;

/** `attempts` is the count before the run that just ended; `progressed` tells whether that run achieved anything. */
export function planFollowUp(
  request: FollowUpRequest,
  { attempts, progressed, now }: { attempts: number; progressed: boolean; now: number },
): FollowUpPlan {
  const failures = progressed ? 0 : attempts;
  if (request.kind === 'continue' && progressed) return { at: now + MINUTE_MS, attempts: 0 };
  const backoff = BACKOFF_MS[failures];
  if (backoff === undefined) return { at: null, attempts: failures };
  const notBefore = request.kind === 'verify' ? request.notBefore : 0;
  return { at: Math.max(notBefore, now + backoff), attempts: failures + 1 };
}

/** The follow-up for a run that threw: only for problems that can disappear by themselves. */
export function followUpForError(error: unknown, now: number): FollowUpRequest | undefined {
  if (!(error instanceof IntegrationError)) return undefined;
  switch (error.kind) {
    case 'budget':
      return { kind: 'continue' };
    case 'rate_limited':
    case 'unavailable':
    case 'network':
    case 'timeout':
      return { kind: 'verify', notBefore: now + Math.min(error.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS) };
    default:
      return undefined;
  }
}

/** The follow-up for a run that threw anything else: unclear operations still have to be checked. */
export async function followUpForUnresolved(effects: EffectLedger): Promise<FollowUpRequest | undefined> {
  const times = (await effects.listUnresolved()).map(({ verifyAfter }) => verifyAfter ?? 0);
  return times.length > 0 ? { kind: 'verify', notBefore: Math.max(...times) } : undefined;
}

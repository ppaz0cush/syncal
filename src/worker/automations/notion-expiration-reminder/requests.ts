/**
 * Entries that the user wants transferred right away, whatever their transfer date is. They are stored until they are
 * settled, because the run that was started for them can fail, and the follow-ups of several runs can be combined into
 * one normal run.
 */
import { z } from 'zod';
import { canTransferNow, type EvaluatedEntry, type NerConfig } from '../../../shared/automations/notion-expiration-reminder';
import type { AutomationContext } from '../../platform/definitions';
import { hasExpiration, keyOf, type Evaluation, type TransferCandidate } from './evaluation';

type Context = AutomationContext<NerConfig>;

export interface Requests {
  /** Transfer keys. After a new expiration date, the entry waits for its own date again. */
  keys: ReadonlySet<string>;
  /** Entries whose current expiration date has not been read since they were chosen. */
  pages: ReadonlySet<string>;
}

/** Far more than anybody chooses by hand while earlier ones are still open. */
const MAX_STORED = 200;

const storedSchema = z.array(z.string()).catch([]);

export async function readRequests(ctx: Context): Promise<Requests> {
  const { requested, requestedPages } = await ctx.getState();
  return { keys: new Set(storedSchema.parse(requested)), pages: new Set(storedSchema.parse(requestedPages)) };
}

export async function saveRequests(ctx: Context, { keys, pages }: Requests): Promise<void> {
  const toStored = (values: ReadonlySet<string>) => (values.size > 0 ? [...values].slice(-MAX_STORED) : null);
  await ctx.setState({ requested: toStored(keys), requestedPages: toStored(pages) });
}

export function hasRequests({ keys, pages }: Requests): boolean {
  return keys.size + pages.size > 0;
}

export function isRequested({ keys, pages }: Requests, entry: TransferCandidate): boolean {
  return pages.has(entry.pageId) || keys.has(keyOf(entry));
}

/** The requests that are still open according to a list of all entries. */
export function openRequests(requests: Requests, { entries, truncated }: Evaluation): Requests {
  const isOpen = (entry: EvaluatedEntry) => canTransferNow(entry) || ['uncertain', 'in_progress'].includes(entry.status);
  const found = entries.filter(hasExpiration).filter((entry) => isRequested(requests, entry));
  const open = found.filter(isOpen).map(keyOf);
  if (!truncated) return { keys: new Set(open), pages: new Set() };
  // Entries that are missing in a list that was cut off may still exist.
  const seenKeys = new Set(found.map(keyOf));
  const seenPages = new Set(entries.map(({ pageId }) => pageId));
  return {
    keys: new Set([...[...requests.keys].filter((key) => !seenKeys.has(key)), ...open]),
    pages: new Set([...requests.pages].filter((pageId) => !seenPages.has(pageId))),
  };
}

export async function closeRequests(ctx: Context, settled: ReadonlySet<string>): Promise<void> {
  const { keys, pages } = await readRequests(ctx);
  const open = new Set([...keys].filter((key) => !settled.has(key)));
  if (open.size < keys.size) await saveRequests(ctx, { keys: open, pages });
}

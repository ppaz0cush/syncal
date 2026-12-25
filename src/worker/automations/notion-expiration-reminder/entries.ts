/** Reads the Notion data source and reduces its pages to what the planner needs. */
import type { NerConfig, NerEntry, NerProperty } from '../../../shared/automations/notion-expiration-reminder';
import { matchExcludedStatus, normalizePageId } from '../../../shared/automations/notion-expiration-reminder';
import { isLocalDate, isValidTimeZone, toLocalDate, zonedToInstant, type LocalDate } from '../../../shared/time';
import { plainText, type NotionClient, type NotionPage, type NotionProperty } from '../../integrations/notion/client';
import { readDate, readOptionNames, type NotionDate } from '../../integrations/notion/values';
import { AppError, IntegrationError } from '../../platform/errors';
import type { CallBudget } from '../../platform/http';

/** Entries read at most, by the table as well as by a run. */
export const MAX_ENTRIES = 3000;
const PAGE_SIZE = 100;
/** Requests kept free for repeating failed reads. */
const SPARE_REQUESTS = 4;

const STATUS_TYPES = ['status', 'select', 'multi_select'];
/** Other rollups return numbers. The first three return a date, the others a list that may hold a single date. */
const DATE_ROLLUPS = ['earliest_date', 'latest_date', 'date_range', 'show_original', 'show_unique'];

export interface EntrySource {
  dataSourceId: string;
  expiration: NotionProperty;
  status: NotionProperty | null;
  /** Statuses whose entries Notion leaves out. */
  leftOut: string[];
}

type NotionFilter = Record<string, unknown>;

export interface LoadedEntries {
  entries: NerEntry[];
  /** True when there are more entries than could be read. */
  truncated: boolean;
}

export function describeProperty(property: NotionProperty): NerProperty {
  return {
    id: property.id,
    name: property.name,
    type: property.type,
    canBeExpiration: canBeExpiration(property),
    canBeStatus: STATUS_TYPES.includes(property.type),
    options: property.options,
  };
}

function canBeExpiration({ type, rollupFunction }: NotionProperty): boolean {
  if (type === 'rollup') return rollupFunction !== null && DATE_ROLLUPS.includes(rollupFunction);
  return type === 'date' || type === 'formula';
}

/** Finds the configured properties by id, so that renaming them in Notion is harmless. */
export async function openSource(
  client: NotionClient,
  config: Pick<NerConfig, 'dataSource' | 'expirationProperty' | 'statusProperty' | 'excludedStatuses'>,
): Promise<EntrySource> {
  const { dataSource, expirationProperty, statusProperty } = config;
  if (!dataSource || !expirationProperty) throw new Error('The configuration is incomplete');

  const unavailable = () =>
    new AppError(
      'data_source_unavailable',
      `The Notion database "${dataSource.name}" is not available. It was deleted, or it is no longer shared with the integration.`,
      409,
    );
  const source = await client.getDataSource(dataSource.id).catch((error: unknown) => {
    throw error instanceof IntegrationError && error.kind === 'not_found' ? unavailable() : error;
  });
  if (source.inTrash) throw unavailable();

  const find = (role: string, ref: { id: string; name: string }, usable: (property: NotionProperty) => boolean) => {
    const property = source.properties.find((candidate) => candidate.id === ref.id);
    if (!property) {
      const message = `The ${role} property "${ref.name}" no longer exists in Notion. Choose another one in the configuration.`;
      throw new AppError('property_missing', message, 409);
    }
    if (!usable(property)) {
      const message = `The Notion property "${property.name}" can no longer be used as the ${role}, because its type changed. Choose another one in the configuration.`;
      throw new AppError('property_unusable', message, 409);
    }
    return property;
  };

  const expiration = find('expiration date', expirationProperty, canBeExpiration);
  const status = statusProperty && find('status', statusProperty, ({ type }) => STATUS_TYPES.includes(type));
  // Notion knows only the exact names, and refuses those that do not exist any more.
  const leftOut = status?.options.filter((name) => matchExcludedStatus([name], config.excludedStatuses) !== null) ?? [];
  return { dataSourceId: source.id, expiration, status, leftOut };
}

/**
 * What a run needs: everything that can expire until the given date. Notion compares only date properties with a date.
 * When there are too many entries, the ones that expired longest ago are left out.
 */
export function loadEntriesUntil(
  client: NotionClient,
  source: EntrySource,
  until: LocalDate,
  timeZone: string,
  limit = MAX_ENTRIES,
): Promise<LoadedEntries> {
  if (source.expiration.type !== 'date') return query(client, source, timeZone, limit);
  // Notion reads dates without a time zone as UTC. The end of the following day in UTC is late enough in every zone.
  const date = { on_or_before: `${until}T23:59:59Z` };
  return query(client, source, timeZone, limit, { property: source.expiration.name, date });
}

/**
 * All entries, for the table. If they are too many, those a run would look at come first, so that the table and the
 * preview never miss an entry that is about to be transferred.
 */
export async function loadAllEntries(
  client: NotionClient,
  source: EntrySource,
  until: LocalDate,
  timeZone: string,
  budget: CallBudget,
  reservedRequests = 0,
): Promise<LoadedEntries> {
  const all = await query(client, source, timeZone, MAX_ENTRIES);
  if (!all.truncated || source.expiration.type !== 'date') return all;

  const limit = Math.min(MAX_ENTRIES, (budget.remaining - reservedRequests - SPARE_REQUESTS) * PAGE_SIZE);
  if (limit <= 0) return all;
  const relevant = await loadEntriesUntil(client, source, until, timeZone, limit);
  const merged = new Map([...relevant.entries, ...all.entries].map((entry) => [entry.pageId, entry]));
  return { entries: [...merged.values()].slice(0, MAX_ENTRIES), truncated: true };
}

async function query(
  client: NotionClient,
  source: EntrySource,
  timeZone: string,
  limit: number,
  dateFilter?: NotionFilter,
): Promise<LoadedEntries> {
  const { expiration, status } = source;
  const read = (filters: NotionFilter[]) =>
    client.queryPages(source.dataSourceId, {
      propertyIds: status ? [expiration.id, status.id] : [expiration.id],
      filter: filters.length > 1 ? { and: filters } : filters[0],
      // A defined order keeps the pages of the result consistent, and makes every query leave out the same entries.
      sorts: [
        expiration.type === 'date'
          ? { property: expiration.name, direction: 'descending' }
          : { timestamp: 'created_time', direction: 'descending' },
      ],
      limit,
    });

  const required = dateFilter ? [dateFilter] : [];
  const optional = statusFilters(source);
  const { pages, truncated } = await read([...required, ...optional]).catch((error: unknown) => {
    // Leaving out entries only saves time. Those with an excluded status are recognized after reading as well.
    const refused = error instanceof IntegrationError && error.kind === 'invalid_request';
    if (refused && optional.length > 0) return read(required);
    throw error;
  });
  return { entries: pages.map((page) => toEntry(page, source, timeZone)), truncated };
}

/** An entry without a status is open. This is spelled out, so that it does not depend on how Notion compares nothing. */
function statusFilters({ status, leftOut }: EntrySource): NotionFilter[] {
  if (!status) return [];
  const { name: property, type } = status;
  const differs = type === 'multi_select' ? 'does_not_contain' : 'does_not_equal';
  return leftOut.map((name) => ({
    or: [
      { property, [type]: { is_empty: true } },
      { property, [type]: { [differs]: name } },
    ],
  }));
}

export function toEntry(page: NotionPage, source: EntrySource, timeZone: string): NerEntry {
  const title = [...page.properties.values()].find((value) => value.type === 'title');
  const expiration = page.properties.get(source.expiration.id);
  const reading = expiration ? readDate(expiration) : ({ kind: 'unusable' } as const);
  const expiresOn = reading.kind === 'date' ? toExpirationDate(reading.date, timeZone) : null;
  return {
    pageId: normalizePageId(page.id),
    title: plainText(title?.data) || 'Untitled',
    url: page.url,
    expiresOn,
    expirationIssue: expiresOn !== null ? null : reading.kind === 'empty' ? 'missing' : 'invalid',
    statuses: source.status ? readStatuses(page, source.status) : [],
  };
}

/** Without a readable status, a completed entry would look like an open one. Stop instead of creating wrong tasks. */
function readStatuses(page: NotionPage, property: NotionProperty): string[] {
  const value = page.properties.get(property.id);
  const names = value ? readOptionNames(value) : null;
  if (names === null) {
    throw new AppError('status_unreadable', `The Notion property "${property.name}" could not be read.`, 502);
  }
  return names;
}

const DATETIME = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d)(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** The local day on which something expires. A range expires at its end. */
export function toExpirationDate(date: NotionDate, timeZone: string): LocalDate | null {
  const value = date.end ?? date.start;
  if (isLocalDate(value)) return value;

  const [, day, time, offset] = DATETIME.exec(value) ?? [];
  if (day === undefined || time === undefined || !isLocalDate(day)) return null;
  // Without an offset, the time is a wall clock time in the zone of the property, or in UTC if there is none.
  const zone = date.timeZone ?? 'UTC';
  if (offset === undefined && !isValidTimeZone(zone)) return null;
  const instant =
    offset === undefined
      ? zonedToInstant(day, time, zone)
      : Date.parse(`${day}T${time}:00${offset.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')}`);
  if (Number.isNaN(instant)) return null;
  const local = toLocalDate(instant, timeZone);
  return isLocalDate(local) ? local : null;
}

import { z } from 'zod';
import type { NotionValue } from './client';

/**
 * A date as Notion reports it. `start` and `end` are either 'YYYY-MM-DD' or an ISO datetime. A datetime without an
 * offset is a wall clock time in `timeZone`.
 */
export interface NotionDate {
  start: string;
  end: string | null;
  timeZone: string | null;
}

export type DateReading = { kind: 'date'; date: NotionDate } | { kind: 'empty' } | { kind: 'unusable' };

const EMPTY: DateReading = { kind: 'empty' };
const UNUSABLE: DateReading = { kind: 'unusable' };

const dateSchema = z.looseObject({
  start: z.string().min(1),
  end: z.string().min(1).nullish(),
  time_zone: z.string().min(1).nullish(),
});
const typedSchema = z.looseObject({ type: z.string() });
const namedSchema = z.looseObject({ name: z.string() });

/** Reads a date property, or a formula or rollup that returns a date. */
export function readDate(value: NotionValue): DateReading {
  const { type, data } = value;
  if (type === 'formula' || type === 'rollup') {
    const result = typedSchema.safeParse(data).data;
    if (!result) return UNUSABLE;
    const content = result[result.type];
    if (type === 'rollup' && result.type === 'array') return readSingleDate(content);
    // Without a result, a date formula can also come back as an empty number or text.
    if (content === null || content === '') return EMPTY;
    return result.type === 'date' ? readDate({ type: 'date', data: content }) : UNUSABLE;
  }
  if (type !== 'date') return UNUSABLE;
  if (data === null) return EMPTY;
  const date = dateSchema.safeParse(data).data;
  if (!date) return UNUSABLE;
  return { kind: 'date', date: { start: date.start, end: date.end ?? null, timeZone: date.time_zone ?? null } };
}

/** A rollup that lists the related values is only a date when exactly one of them has a value. */
function readSingleDate(items: unknown): DateReading {
  const parsed = z.array(typedSchema).safeParse(items).data;
  if (!parsed) return UNUSABLE;
  const readings = parsed
    .map((item) => readDate({ type: item.type, data: item[item.type] }))
    .filter((reading) => reading.kind !== 'empty');
  return readings.length > 1 ? UNUSABLE : (readings[0] ?? EMPTY);
}

/** Selected option names of a status, select or multi_select property, or null for any other type. */
export function readOptionNames({ type, data }: NotionValue): string[] | null {
  if (type === 'multi_select') {
    return z.array(namedSchema).safeParse(data).data?.map((option) => option.name) ?? null;
  }
  if (type !== 'status' && type !== 'select') return null;
  if (data === null) return [];
  const option = namedSchema.safeParse(data).data;
  return option ? [option.name] : null;
}

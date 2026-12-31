import type { UsageItem } from '../../../shared/usage';
import { mapPart, type Part } from './parts';
import type { ResourceKind } from './resources';

export interface Reading {
  used: number;
  /** Largest first, without the resources that used nothing. */
  items: UsageItem[];
}

/** Cloudflare writes the same generated id with dashes in some answers and without them in others. */
function sameId(id: string): string {
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id.replaceAll('-', '') : id;
}

export function keyOf(kind: ResourceKind, id: string): string {
  return `${kind}:${sameId(id)}`;
}

/** Gives the resources of one kind the key and the readable name that they have everywhere in the report. */
export interface Directory {
  item: (id: string, used: number) => UsageItem;
  /** False only for a resource that is certainly gone. */
  mayExist: (id: string) => boolean;
}

export function directory<Entry>(
  kind: ResourceKind,
  noun: string,
  list: Part<Entry[]>,
  identify: (entry: Entry) => [id: string, name: string | null | undefined],
): Directory {
  const names = list.ok
    ? new Map(list.data.map(identify).map(([id, name]): [string, typeof name] => [sameId(id), name]))
    : null;
  const nameOf = (id: string) => {
    if (id === '') return `Unknown ${noun}`;
    if (names && !names.has(sameId(id))) return `Deleted ${noun} (${shortId(id)})`;
    return names?.get(sameId(id)) || `${noun[0]!.toUpperCase()}${noun.slice(1)} ${shortId(id)}`;
  };
  return {
    item: (id, used) => ({ key: keyOf(kind, id), name: nameOf(id), used }),
    mayExist: (id) => id === '' || !names || names.has(sameId(id)),
  };
}

/** For resources that are in no list, but have an id that is readable. */
export function unlisted(kind: ResourceKind, id: string, used: number, nameWithoutId: string): UsageItem {
  return { key: keyOf(kind, id), name: id || nameWithoutId, used };
}

/** Generated ids are cut, names stay as they are. */
function shortId(id: string): string {
  return /^[0-9a-f-]{32,}$/i.test(id) ? id.slice(0, 8) : id;
}

export function sumOf(values: number[]): Reading {
  return { used: values.reduce((sum, value) => sum + value, 0), items: [] };
}

export function total(items: UsageItem[]): Reading {
  const byKey = new Map<string, UsageItem>();
  for (const { key, name, used } of items) byKey.set(key, { key, name, used: used + (byKey.get(key)?.used ?? 0) });
  const merged = [...byKey.values()].filter(({ used }) => used > 0).toSorted((a, b) => b.used - a.used);
  return { ...sumOf(merged.map(({ used }) => used)), items: merged };
}

export function totalOf<Row>(part: Part<Row[]>, toItem: (row: Row) => UsageItem): Part<Reading> {
  return mapPart(part, (rows) => total(rows.map(toItem)));
}

export function countOf(list: Part<unknown[]>): Part<Reading> {
  return mapPart(list, ({ length }) => ({ used: length, items: [] }));
}

/** The most recent row of every resource. */
export function latest<Row extends { dimensions: { date: string } }>(rows: Row[], idOf: (row: Row) => string): Row[] {
  const byId = new Map<string, Row>();
  for (const row of rows) {
    const known = byId.get(idOf(row));
    if (!known || row.dimensions.date > known.dimensions.date) byId.set(idOf(row), row);
  }
  return [...byId.values()];
}

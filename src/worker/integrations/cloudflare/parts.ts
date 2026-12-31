import { IntegrationError, type IntegrationErrorKind } from '../../platform/errors';

/** In the order in which the setup lists them. Each needs only the level "Read". */
export const PERMISSIONS = [
  'Account Analytics',
  'Account Settings',
  'Billing',
  'Cloudflare Pages',
  'D1',
  'Hyperdrive',
  'Queues',
  'Vectorize',
  'Workers KV Storage',
  'Workers Scripts',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export interface Failure {
  ok: false;
  kind: IntegrationErrorKind;
  /** For the user: why these numbers are unknown and, if possible, what to do about it. */
  problem: string;
}

/** One part of the report. Parts fail on their own, and a part that failed must never look like no usage. */
export type Part<Data> = { ok: true; data: Data } | Failure;

export const failure = (kind: IntegrationErrorKind, problem: string): Failure => ({ ok: false, kind, problem });

export async function attempt<Data>(permission: Permission, read: () => Promise<Data>): Promise<Part<Data>> {
  try {
    return { ok: true, data: await read() };
  } catch (error) {
    if (!(error instanceof IntegrationError)) throw error;
    return failure(error.kind, describe(error, permission));
  }
}

function describe({ kind, message }: IntegrationError, permission: Permission): string {
  if (kind === 'permission') return `Cloudflare denied access. The token needs the permission "${permission} Read".`;
  if (kind === 'budget') return 'The account has too many resources to read all of them at once.';
  return message;
}

export function mapPart<From, To>(part: Part<From>, convert: (data: From) => To): Part<To> {
  return part.ok ? { ok: true, data: convert(part.data) } : part;
}

/** Both parts, or the problem of one that failed: half of a sum is as wrong as no sum. */
export function bothParts<A, B, To>(a: Part<A>, b: Part<B>, combine: (a: A, b: B) => To): Part<To> {
  if (!a.ok) return a;
  return mapPart(b, (data) => combine(a.data, data));
}

export function allParts<Data>(parts: Part<Data>[]): Part<Data[]> {
  const data: Data[] = [];
  for (const part of parts) {
    if (!part.ok) return part;
    data.push(part.data);
  }
  return { ok: true, data };
}

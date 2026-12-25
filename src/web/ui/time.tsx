import { formatAgo, formatDateTime, formatUntil } from '../lib/format';
import { useNow, useTimeZone } from '../lib/hooks';

/** Exact time only. */
export function DateTime({ at, className }: { at: number; className?: string }) {
  const timeZone = useTimeZone();
  return (
    <time dateTime={new Date(at).toISOString()} className={className}>
      {formatDateTime(at, timeZone)}
    </time>
  );
}

export function Ago({ at }: { at: number }) {
  return <>{formatAgo(at, useNow())}</>;
}

export function Until({ at }: { at: number }) {
  return <>{formatUntil(at, useNow())}</>;
}

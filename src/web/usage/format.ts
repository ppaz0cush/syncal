import type { UsageMetric } from '../../shared/usage';

type Unit = UsageMetric['unit'];

const suffixes = { count: '', 'gb-month': ' GB-month', 'gb-seconds': ' GB-s', minutes: ' min' };
const byteUnits = ['B', 'kB', 'MB', 'GB', 'TB'];

function plain(value: number): string {
  if (value > 0 && value < 0.01) return '<0.01';
  return value.toLocaleString('en-US', { maximumFractionDigits: value < 100 ? 2 : 0 });
}

/** Decimal units, because the limits are decimal too. */
function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  // From 999.5 on, three digits would read '1,000'.
  while (value >= 999.5 && unit < byteUnits.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toLocaleString('en-US', { maximumSignificantDigits: 3 })} ${byteUnits[unit]}`;
}

export function formatAmount(value: number, unit: Unit): string {
  return unit === 'bytes' ? formatBytes(value) : plain(value) + suffixes[unit];
}

/** '5M' instead of '5,000,000', but only when it says exactly the same. */
export function formatLimit(value: number, unit: Unit): string {
  if (unit === 'bytes' || value < 10_000) return formatAmount(value, unit);
  const [size, letter] = value >= 1e6 ? [1e6, 'M'] : [1e3, 'k'];
  const short = value / size;
  return Number.isInteger(short * 10) ? short.toLocaleString('en-US') + letter + suffixes[unit] : formatAmount(value, unit);
}

/** '98,766 left' or '12 over'. */
export function formatLeft(used: number, { limit, unit }: Pick<UsageMetric, 'limit' | 'unit'>): string {
  return used > limit ? `${formatAmount(used - limit, unit)} over` : `${formatAmount(limit - used, unit)} left`;
}

/** Rounded down, so that 100% always means that the limit is reached. A limit of 0 has no percentage. */
export function formatShare(share: number): string {
  if (!Number.isFinite(share)) return '–';
  // Removes the noise of binary fractions: 0.29 * 100 is 28.999999999999996.
  const percent = Number((share * 100).toPrecision(12));
  if (percent > 0 && percent < 0.1) return '<0.1%';
  const digits = percent < 10 ? 10 : 1;
  return `${(Math.floor(percent * digits) / digits).toLocaleString('en-US')}%`;
}

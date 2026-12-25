import { describe, expect, it } from 'vitest';
import { readFilters, toRunQuery, writeFilters, type HistoryFilters } from '../../src/web/history/filters';

const none: HistoryFilters = { automation: null, status: null, from: null, to: null };

describe('history filters in the address', () => {
  it('survive a round trip', () => {
    const filters: HistoryFilters = { automation: 'sample', status: 'failed', from: '2027-01-01', to: null };
    expect(readFilters(writeFilters(filters))).toEqual(filters);
    expect(writeFilters(none).toString()).toBe('');
  });

  it('ignore values that were edited by hand', () => {
    expect(readFilters(new URLSearchParams('status=broken&from=2027-02-30&to=&automation='))).toEqual(none);
  });
});

describe('toRunQuery', () => {
  it('includes both days completely in the app time zone', () => {
    const range = { ...none, from: '2027-01-01', to: '2027-01-02' };
    expect(toRunQuery(range, 'Asia/Ho_Chi_Minh')).toEqual({
      from: Date.parse('2026-12-31T17:00:00Z'),
      to: Date.parse('2027-01-02T17:00:00Z'),
    });
  });

  it('follows daylight saving time', () => {
    const day = { ...none, from: '2027-03-28', to: '2027-03-28' };
    const { from, to } = toRunQuery(day, 'Europe/Berlin');
    expect((Number(to) - Number(from)) / 3_600_000).toBe(23);
  });

  it('accepts a range in the wrong order', () => {
    const range = { ...none, from: '2027-01-02', to: '2027-01-01' };
    expect(toRunQuery(range, 'UTC')).toEqual(toRunQuery({ ...none, from: '2027-01-01', to: '2027-01-02' }, 'UTC'));
  });
});

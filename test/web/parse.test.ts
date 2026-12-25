import { describe, expect, it } from 'vitest';
import { parseDayMonthYear, parseTimeOfDay, parseWholeNumber } from '../../src/web/lib/parse';

describe('parseDayMonthYear', () => {
  it.each([
    ['03/01/2027', '2027-01-03'],
    ['3/1/2027', '2027-01-03'],
    [' 31.12.2026 ', '2026-12-31'],
    ['29-02-2028', '2028-02-29'],
    ['03012027', '2027-01-03'],
  ])('reads %s as day, month, year', (text, date) => {
    expect(parseDayMonthYear(text)).toBe(date);
  });

  it.each(['', '29/02/2027', '12/31/2026', '1/1/27', '2027-01-03', 'tomorrow'])('rejects %j', (text) => {
    expect(parseDayMonthYear(text)).toBeNull();
  });
});

describe('parseTimeOfDay', () => {
  it.each([
    ['6:05', '06:05'],
    ['23.59', '23:59'],
    ['0600', '06:00'],
    ['630', '06:30'],
    ['6', '06:00'],
  ])('reads %s', (text, time) => {
    expect(parseTimeOfDay(text)).toBe(time);
  });

  it.each(['', '24:00', '12:60', '6:5', '6 pm'])('rejects %j', (text) => {
    expect(parseTimeOfDay(text)).toBeNull();
  });
});

describe('parseWholeNumber', () => {
  it('accepts only digits within the limits', () => {
    expect(parseWholeNumber(' 45 ', 0, 3650)).toBe(45);
    for (const text of ['', '-1', '1.5', '1e3', '3651']) expect(parseWholeNumber(text, 0, 3650)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { describeUserAgent, formatAgo, formatDateTime, formatDuration, formatUntil } from '../../src/web/lib/format';

describe('formatting times', () => {
  const now = Date.parse('2027-01-10T17:30:00Z');

  it('uses the app time zone and the 24-hour clock', () => {
    expect(formatDateTime(now, 'Asia/Ho_Chi_Minh')).toBe('11/01/2027 00:30');
  });

  it('describes distances without rounding surprises', () => {
    expect(formatAgo(now + 5_000, now)).toBe('just now');
    expect(formatAgo(now - 59.7 * 60_000, now)).toBe('1 h ago');
    expect(formatAgo(now - 47 * 3_600_000, now)).toBe('47 h ago');
    expect(formatUntil(now - 1, now)).toBe('any moment now');
    expect(formatUntil(now + 3 * 86_400_000, now)).toBe('in 3 days');
  });

  it('shows durations with a sensible precision', () => {
    expect([340, 59_400, 59_600, 125_000].map(formatDuration)).toEqual(['0.3 s', '59 s', '1 min 00 s', '2 min 05 s']);
  });
});

describe('describeUserAgent', () => {
  it('tells browsers apart that contain each other’s names', () => {
    const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
    expect(describeUserAgent(chrome)).toBe('Chrome on Windows');
    expect(describeUserAgent(`${chrome} Edg/140.0`)).toBe('Edge on Windows');
    expect(describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Version/19.0 Mobile Safari/604.1')).toBe(
      'Safari on iPhone',
    );
    expect(describeUserAgent(null)).toBe('Unknown device');
  });
});

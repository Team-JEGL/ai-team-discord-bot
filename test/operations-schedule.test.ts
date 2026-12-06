import { describe, expect, it } from 'vitest';
import { addDays, formatLocal, localDate, nextFireTime, zonedTimeToUtc } from '../src/features/operations/schedule.js';

const iso = (d: Date) => d.toISOString();

describe('scheduler next-fire math (Intl only)', () => {
  it('Asia/Seoul (UTC+9, no DST): 22:00 KST = 13:00Z', () => {
    expect(iso(zonedTimeToUtc('2026-12-07', '22:00', 'Asia/Seoul'))).toBe('2026-12-07T13:00:00.000Z');
    // Before 22:00 local → today; at/after → tomorrow.
    expect(iso(nextFireTime(new Date('2026-12-07T12:59:59.000Z'), '22:00', 'Asia/Seoul'))).toBe('2026-12-07T13:00:00.000Z');
    expect(iso(nextFireTime(new Date('2026-12-07T13:00:00.000Z'), '22:00', 'Asia/Seoul'))).toBe('2026-12-08T13:00:00.000Z');
    // 23:30Z on Dec 7 is already Dec 8 08:30 in Seoul.
    expect(localDate(new Date('2026-12-07T23:30:00.000Z'), 'Asia/Seoul')).toBe('2026-12-08');
    expect(iso(nextFireTime(new Date('2026-12-07T23:30:00.000Z'), '22:00', 'Asia/Seoul'))).toBe('2026-12-08T13:00:00.000Z');
    // Year end.
    expect(iso(nextFireTime(new Date('2026-12-31T14:00:00.000Z'), '22:00', 'Asia/Seoul'))).toBe('2027-01-01T13:00:00.000Z');
    expect(iso(nextFireTime(new Date('2026-12-07T00:00:00.000Z'), '00:00', 'Asia/Seoul'))).toBe('2026-12-07T15:00:00.000Z');
  });

  it('a DST zone (America/New_York) across both transitions', () => {
    // Winter EST (UTC−5), summer EDT (UTC−4).
    expect(iso(zonedTimeToUtc('2026-01-15', '22:00', 'America/New_York'))).toBe('2026-01-16T03:00:00.000Z');
    expect(iso(zonedTimeToUtc('2026-07-15', '22:00', 'America/New_York'))).toBe('2026-07-16T02:00:00.000Z');
    // Spring forward 2026-03-08: the day before is EST, the day of is EDT.
    expect(iso(nextFireTime(new Date('2026-03-08T02:00:00.000Z'), '22:00', 'America/New_York'))).toBe('2026-03-08T03:00:00.000Z');
    expect(iso(nextFireTime(new Date('2026-03-08T03:00:00.000Z'), '22:00', 'America/New_York'))).toBe('2026-03-09T02:00:00.000Z');
    // A skipped wall time resolves just after the jump (02:30 → 03:30 EDT).
    expect(iso(zonedTimeToUtc('2026-03-08', '02:30', 'America/New_York'))).toBe('2026-03-08T07:30:00.000Z');
    // Fall back 2026-11-01: a repeated wall time resolves to its first occurrence (EDT).
    expect(iso(zonedTimeToUtc('2026-11-01', '01:30', 'America/New_York'))).toBe('2026-11-01T05:30:00.000Z');
    expect(iso(nextFireTime(new Date('2026-10-31T12:00:00.000Z'), '22:00', 'America/New_York'))).toBe('2026-11-01T02:00:00.000Z');
    expect(iso(nextFireTime(new Date('2026-11-01T02:00:00.000Z'), '22:00', 'America/New_York'))).toBe('2026-11-02T03:00:00.000Z');
  });

  it('a southern-hemisphere DST zone and UTC', () => {
    // Australia/Sydney: AEDT (UTC+11) in January, AEST (UTC+10) in July.
    expect(iso(zonedTimeToUtc('2026-01-10', '22:00', 'Australia/Sydney'))).toBe('2026-01-10T11:00:00.000Z');
    expect(iso(zonedTimeToUtc('2026-07-10', '22:00', 'Australia/Sydney'))).toBe('2026-07-10T12:00:00.000Z');
    expect(iso(zonedTimeToUtc('2026-07-10', '22:00', 'UTC'))).toBe('2026-07-10T22:00:00.000Z');
  });

  it('helpers', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(formatLocal(new Date('2026-12-07T13:05:00.000Z'), 'Asia/Seoul')).toBe('2026-12-07 22:05');
  });
});

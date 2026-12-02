import { describe, expect, it } from 'vitest';
import { hour24, lastMatch, month, placeWallTime } from '../wallTime';

describe('hour24', () => {
  it('converts midnight and noon', () => {
    expect(hour24('12', 'am')).toBe(0);
    expect(hour24('12', 'pm')).toBe(12);
  });

  it('converts morning and evening hours regardless of meridiem case', () => {
    expect(hour24('8', 'AM')).toBe(8);
    expect(hour24('8', 'PM')).toBe(20);
  });
});

describe('month', () => {
  it('returns a zero-based month regardless of case', () => {
    expect(month('Jan')).toBe(0);
    expect(month('oCt')).toBe(9);
    expect(month('DEC')).toBe(11);
  });

  it('returns undefined for unknown or missing names', () => {
    expect(month('foo')).toBeUndefined();
    expect(month(undefined)).toBeUndefined();
    expect(month('')).toBeUndefined();
  });
});

describe('lastMatch', () => {
  it('returns the last match, including its capture and index', () => {
    const match = lastMatch(/reset (\d+)/g, 'reset 8; reset 12');

    expect(match?.[0]).toBe('reset 12');
    expect(match?.[1]).toBe('12');
    expect(match?.index).toBe(9);
  });

  it('returns null when there are no matches', () => {
    expect(lastMatch(/reset (\d+)/g, 'no limit')).toBeNull();
  });
});

describe('placeWallTime', () => {
  const now = new Date(2026, 0, 15, 12, 0);

  it('keeps a bare time later today on the same day', () => {
    expect(placeWallTime({ hour: 15, minute: 20 }, undefined, now))
      .toEqual(new Date(2026, 0, 15, 15, 20));
  });

  it('moves a bare time more than an hour past to tomorrow', () => {
    expect(placeWallTime({ hour: 10, minute: 59 }, undefined, now))
      .toEqual(new Date(2026, 0, 16, 10, 59));
  });

  it('keeps a bare time less than an hour past on the same day', () => {
    expect(placeWallTime({ hour: 11, minute: 1 }, undefined, now))
      .toEqual(new Date(2026, 0, 15, 11, 1));
  });

  it('keeps a bare time exactly an hour past on the same day', () => {
    expect(placeWallTime({ hour: 11, minute: 0 }, undefined, now))
      .toEqual(new Date(2026, 0, 15, 11, 0));
  });

  it('never moves an explicit day, even when the time is already past', () => {
    expect(placeWallTime({ day: 15, hour: 9, minute: 0 }, undefined, now))
      .toEqual(new Date(2026, 0, 15, 9, 0));
    expect(placeWallTime({ day: 14, hour: 9, minute: 0 }, undefined, now))
      .toEqual(new Date(2026, 0, 14, 9, 0));
  });

  it('honours an explicit month and year', () => {
    expect(placeWallTime({ year: 2027, month: 1, day: 3, hour: 9, minute: 15 }, undefined, now))
      .toEqual(new Date(2027, 1, 3, 9, 15));
  });

  it('uses the named zone for both the date and the time', () => {
    const instant = new Date('2026-01-15T01:00:00Z');

    expect(placeWallTime({ hour: 21, minute: 30 }, 'America/New_York', instant))
      .toEqual(new Date('2026-01-15T02:30:00Z'));
  });

  it('uses the offset after the spring DST change in the named zone', () => {
    const instant = new Date('2026-03-08T06:00:00Z');

    expect(placeWallTime({ hour: 3, minute: 30 }, 'America/New_York', instant))
      .toEqual(new Date('2026-03-08T07:30:00Z'));
  });

  it('moves to tomorrow using the new offset across the spring DST change', () => {
    const instant = new Date('2026-03-08T04:00:00Z');

    expect(placeWallTime({ hour: 4, minute: 0 }, 'America/New_York', instant))
      .toEqual(new Date('2026-03-08T08:00:00Z'));
  });

  it('uses the offset after the autumn DST change in the named zone', () => {
    const instant = new Date('2026-11-01T05:00:00Z');

    expect(placeWallTime({ hour: 3, minute: 30 }, 'America/New_York', instant))
      .toEqual(new Date('2026-11-01T08:30:00Z'));
  });
});

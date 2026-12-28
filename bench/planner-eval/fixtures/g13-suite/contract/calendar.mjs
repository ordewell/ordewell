import assert from 'node:assert/strict';
import * as calendar from '../packages/calendar/src/index.mjs';
import { run } from './expect.mjs';

const weekly = { title: 'Standup', start: '2026-03-23T09:00', end: '2026-03-23T09:15', zone: 'Europe/Berlin', repeat: 'FREQ=WEEKLY;COUNT=3' };

run([
  ['a weekly event repeats', () => {
    const cal = calendar.createCalendar();
    cal.add(weekly);
    assert.equal(cal.between('2026-03-01', '2026-05-01').length, 3);
  }],
  ['nine o\'clock stays nine o\'clock', () => {
    const cal = calendar.createCalendar();
    cal.add(weekly);
    assert.deepEqual(cal.between('2026-03-01', '2026-05-01').map((e) => e.start.slice(11, 16)), ['09:00', '09:00', '09:00']);
  }],
  ['the last Friday of a month', () => {
    const cal = calendar.createCalendar();
    cal.add({ ...weekly, start: '2026-01-30T09:00', end: '2026-01-30T10:00', repeat: 'FREQ=MONTHLY;BYDAY=-1FR;COUNT=2' });
    assert.equal(cal.between('2026-02-01', '2026-03-01')[0].start.slice(0, 10), '2026-02-27');
  }],
]);

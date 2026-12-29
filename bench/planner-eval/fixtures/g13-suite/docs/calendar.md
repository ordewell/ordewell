# packages/calendar

Events that repeat, in the time zones people live in, and the free time
between them.

## Events

- `add({ title, start, end, zone, repeat, people })`. A start is a local time
  in a named zone, never an offset. An all-day event has dates and no zone.
- `move`, `cancel` and `restore` change one event, one occurrence of it, or it
  and all that follow.

## Repeating

- `repeat` reads the RRULE parts FREQ, INTERVAL, COUNT, UNTIL, BYDAY (with
  `-1FR`), BYMONTHDAY (with negative days), BYMONTH, BYSETPOS and WKST.
- `EXDATE` leaves a date out and `RDATE` adds one.
- `between(from, to)` answers occurrences without building the whole series: a
  daily event since 1970 answers one week as fast as one since yesterday.

## Time zones

- An event at 09:00 stays at 09:00 across a change of the clocks. A time the
  clocks skip moves forward; a time that comes twice is the first of the two.

## Free time

- `freeTime({ people, from, to, hours, length })` answers the gaps all of them
  share inside their working hours, each in that person's zone.
- `suggest(...)` ranks them: fewest people outside 10:00 to 16:00 first.

## iCalendar

- `parseIcs` and `toIcs` read and write VEVENT with folded lines, escaped text,
  VTIMEZONE and VALARM. What it cannot read it keeps and writes back unchanged.

## Reminders

- `due(now)` answers each reminder once, also after a pause of days.

## Storage

- One file per calendar. A change from two devices merges by field, the later
  one first, and a deletion beats an older change.

## Command line

- `calendar add|list|move|free|import|export`, each with `--json` and `--zone`.

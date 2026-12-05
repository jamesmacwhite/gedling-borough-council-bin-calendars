/**
 * Convert the address search JSON samples in samples/refuse/*.json into the static iCal
 * calendars in ical/, matching the existing structure:
 *
 * - Each bin type is a weekly RRULE (Black every 2 weeks, Green / Green + Glass every 4 weeks)
 *   on the schedule weekday.
 * - A collection that does not fall on its regular date (e.g. moved for a bank holiday) is a
 *   single "(Changed Collection)" event, and the regular date it replaces is an EXDATE.
 *
 * Usage: node scripts/samples-to-ical.js
 */
import path from 'path';
import crypto from 'crypto';
import jetpack from 'fs-jetpack';

const samplesDir = 'samples/refuse';
const icalDir = 'ical';
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const byDay = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

// Bin types in the order they are written, and their regular interval in weeks.
const binTypes = [
  { summary: 'Black Bin Day', intervalWeeks: 2 },
  { summary: 'Green Bin Day', intervalWeeks: 4 },
  { summary: 'Green Bin + Glass Box Day', intervalWeeks: 4 },
  { summary: 'Glass Box Day', intervalWeeks: 4 },
];

/**
 * Map the council collection services on a date to calendar event titles.
 * Garden waste is a separate (paid) schedule, so it is not part of the refuse calendar.
 */
function summariesForServices(services) {
  const has = name => services.some(service => service.toLowerCase().startsWith(name));
  const summaries = [];

  if (has('general')) summaries.push('Black Bin Day');
  if (has('recycling') && has('glass')) summaries.push('Green Bin + Glass Box Day');
  else if (has('recycling')) summaries.push('Green Bin Day');
  else if (has('glass')) summaries.push('Glass Box Day');

  const known = ['general', 'recycling', 'glass', 'garden'];
  const unknown = services.filter(service => !known.some(name => service.toLowerCase().startsWith(name)));
  if (unknown.length) {
    throw new Error(`Unknown collection service(s): ${unknown.join(', ')}`);
  }

  return summaries;
}

const toDate = value => new Date(`${value}T00:00:00Z`);
const icalDate = date => date.toISOString().slice(0, 10).replace(/-/g, '');
const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);

// Stable UIDs so regenerating unchanged data produces the same events.
function uid(...parts) {
  const hash = crypto.createHash('sha1').update(parts.join('|')).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

/**
 * Work out the regular series for one bin type and which dates are changed collections.
 */
function buildSeries(dates, weekday, intervalWeeks, rangeStart, rangeEnd) {
  const onWeekday = dates.filter(date => date.getUTCDay() === weekday);

  if (onWeekday.length === 0) {
    return { series: null, changed: dates };
  }

  // Pick the phase (week offset) that most regular-weekday collections agree with.
  const phaseOf = date => Math.round((date - onWeekday[0]) / WEEK_MS) % intervalWeeks;
  const phaseCounts = new Map();
  onWeekday.forEach(date => phaseCounts.set(phaseOf(date), (phaseCounts.get(phaseOf(date)) ?? 0) + 1));
  const phase = [...phaseCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  let anchor = new Date(onWeekday[0].getTime() + phase * WEEK_MS);

  // Move the anchor back to the first regular date within the calendar range.
  while (anchor - intervalWeeks * WEEK_MS >= rangeStart) {
    anchor = new Date(anchor - intervalWeeks * WEEK_MS);
  }

  const expected = [];
  for (let date = anchor; date <= rangeEnd; date = new Date(date.getTime() + intervalWeeks * WEEK_MS)) {
    expected.push(date);
  }

  const expectedKeys = new Set(expected.map(icalDate));
  const actualKeys = new Set(dates.map(icalDate));
  const changed = dates.filter(date => !expectedKeys.has(icalDate(date)));
  const exdates = expected.filter(date => !actualKeys.has(icalDate(date)));

  // Each changed collection replaces the nearest regular date it was moved from.
  const unmatchedChanges = changed.filter(date => {
    const nearest = exdates.find(exdate => Math.abs(exdate - date) < WEEK_MS);
    return !nearest;
  });

  // Start and end the series on regular dates that are collected or replaced by a changed collection.
  const inUse = expected.filter(date => actualKeys.has(icalDate(date)) || changed.some(c => Math.abs(c - date) < WEEK_MS));
  const start = inUse[0];
  const until = inUse[inUse.length - 1];

  return {
    series: {
      start,
      until,
      exdates: exdates.filter(date => date >= start && date <= until),
    },
    changed,
    unmatchedChanges,
  };
}

function vevent(lines) {
  return ['BEGIN:VEVENT', ...lines, 'TRANSP:TRANSPARENT', 'END:VEVENT'];
}

function convert(sampleFile) {
  const sample = jetpack.read(sampleFile, 'json');
  const [dayName, code] = sample.schedule.split(' ');
  const weekday = weekdays.indexOf(dayName);
  const id = path.parse(sampleFile).name;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

  const firstMonth = sample.collections[0].month;
  const lastMonth = sample.collections[sample.collections.length - 1].month;
  const rangeStart = toDate(`${firstMonth}-01`);
  const lastMonthDate = toDate(`${lastMonth}-01`);
  const rangeEnd = addDays(new Date(Date.UTC(lastMonthDate.getUTCFullYear(), lastMonthDate.getUTCMonth() + 1, 1)), -1);
  const yearLabel = `${firstMonth.slice(0, 4)}/${lastMonth.slice(2, 4)}`;
  const calendarName = `Gedling Borough Council Bin Day ${yearLabel} ${dayName} ${code}`;

  // Group the collection dates by event title.
  const datesBySummary = new Map(binTypes.map(type => [type.summary, []]));
  sample.collections.flatMap(month => month.dates).forEach(entry => {
    summariesForServices(entry.collections).forEach(summary => datesBySummary.get(summary).push(toDate(entry.date)));
  });

  const singleEvents = [];
  const recurringEvents = [];
  const report = [];

  binTypes.forEach(({ summary, intervalWeeks }) => {
    const dates = datesBySummary.get(summary).sort((a, b) => a - b);

    if (dates.length === 0) {
      return;
    }

    // A glass only collection has no regular schedule of its own, so keep each as a single event.
    if (summary === 'Glass Box Day') {
      dates.forEach(date => singleEvents.push({ date, summary }));
      return;
    }

    const { series, changed, unmatchedChanges = [] } = buildSeries(dates, weekday, intervalWeeks, rangeStart, rangeEnd);

    changed.forEach(date => singleEvents.push({ date, summary: `${summary} (Changed Collection)` }));

    if (series) {
      const lines = [
        `UID:${uid(id, yearLabel, summary)}`,
        `SUMMARY:${summary}`,
        `RRULE:FREQ=WEEKLY;INTERVAL=${intervalWeeks};BYDAY=${byDay[weekday]};UNTIL=${icalDate(series.until)}`,
        ...series.exdates.map(date => `EXDATE;VALUE=DATE:${icalDate(date)}`),
        `DTSTART;VALUE=DATE:${icalDate(series.start)}`,
        `DTEND;VALUE=DATE:${icalDate(addDays(series.start, 1))}`,
      ];
      recurringEvents.push(lines);
    }

    report.push(`${summary}: ${dates.length} dates, ${changed.length} changed, ${series?.exdates.length ?? 0} exdates` +
      (unmatchedChanges.length ? ` [WARNING: ${unmatchedChanges.length} changed dates not near a regular date]` : ''));
  });

  const singles = singleEvents
    .sort((a, b) => a.date - b.date)
    .map(({ date, summary }) => vevent([
      `UID:${uid(id, yearLabel, summary, icalDate(date))}`,
      `SUMMARY:${summary}`,
      `DTSTART;VALUE=DATE:${icalDate(date)}`,
      `DTEND;VALUE=DATE:${icalDate(addDays(date, 1))}`,
    ]));

  const withStamps = event => [event[0], `CREATED:${stamp}`, `LAST-MODIFIED:${stamp}`, `DTSTAMP:${stamp}`, ...event.slice(1)];

  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//gbcbincalendars.co.uk//Gedling Borough Council Bin Calendars//EN',
    'VERSION:2.0',
    `NAME:${calendarName}`,
    `X-WR-CALNAME:${calendarName}`,
    ...singles.flatMap(withStamps),
    ...recurringEvents.map(vevent).flatMap(withStamps),
    'END:VCALENDAR',
  ];

  const icalPath = `${icalDir}/gedling_borough_council_${id}_bin_schedule.ics`;
  jetpack.write(icalPath, `${lines.join('\r\n')}\r\n`);

  console.log(`${calendarName} -> ${icalPath} (${sample.address})`);
  report.forEach(line => console.log(`  ${line}`));
}

const sampleFiles = jetpack.find(samplesDir, { matching: '*.json' }).sort();

if (sampleFiles.length === 0) {
  console.error(`No samples found in ${samplesDir}. Run scripts/fetch-samples.js first.`);
  process.exit(1);
}

sampleFiles.forEach(convert);

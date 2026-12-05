/**
 * Convert the address search JSON samples in samples/refuse/*.json and samples/garden/*.json
 * into the static iCal calendars in ical/, matching the existing structure:
 *
 * - Each bin type is a weekly RRULE (Black / Garden every 2 weeks, Green / Green + Glass every
 *   4 weeks) on the schedule weekday.
 * - A collection that does not fall on its regular date (e.g. moved for a bank holiday) is a
 *   single "(Changed Collection)" event, and the regular date it replaces is an EXDATE.
 *   Regular dates with no collection (e.g. no garden collections in winter) are also EXDATEs.
 *
 * Usage: node scripts/samples-to-ical.js
 */
import path from 'path';
import crypto from 'crypto';
import jetpack from 'fs-jetpack';

const refuseSamplesDir = 'samples/refuse';
const gardenSamplesDir = 'samples/garden';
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

/**
 * The calendar range and year label from the months a sample covers, e.g. 2026-12 to 2027-11 is 2026/27.
 */
function sampleRange(sample) {
  const firstMonth = sample.collections[0].month;
  const lastMonth = sample.collections[sample.collections.length - 1].month;
  const lastMonthDate = toDate(`${lastMonth}-01`);

  return {
    rangeStart: toDate(`${firstMonth}-01`),
    rangeEnd: addDays(new Date(Date.UTC(lastMonthDate.getUTCFullYear(), lastMonthDate.getUTCMonth() + 1, 1)), -1),
    yearLabel: `${firstMonth.slice(0, 4)}/${lastMonth.slice(2, 4)}`,
  };
}

/**
 * Write one calendar from the collection dates of each event type.
 * @param {object} options
 * @param {string} options.fileId e.g. "monday_g1" or "monday_a_garden"
 * @param {string} options.calendarName X-WR-CALNAME value
 * @param {number} options.weekday Regular collection weekday index (0 = Sunday)
 * @param {Array<{summary: string, intervalWeeks: number, dates: Date[], singlesOnly?: boolean}>} options.types
 */
function writeCalendar({ fileId, calendarName, yearLabel, weekday, rangeStart, rangeEnd, types, source }) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const singleEvents = [];
  const recurringEvents = [];
  const report = [];

  types.forEach(({ summary, intervalWeeks, dates, singlesOnly }) => {
    dates = [...dates].sort((a, b) => a - b);

    if (dates.length === 0) {
      return;
    }

    if (singlesOnly) {
      dates.forEach(date => singleEvents.push({ date, summary }));
      report.push(`${summary}: ${dates.length} single dates`);
      return;
    }

    const { series, changed, unmatchedChanges = [] } = buildSeries(dates, weekday, intervalWeeks, rangeStart, rangeEnd);

    changed.forEach(date => singleEvents.push({ date, summary: `${summary} (Changed Collection)` }));

    if (series) {
      recurringEvents.push([
        `UID:${uid(fileId, yearLabel, summary)}`,
        `SUMMARY:${summary}`,
        `RRULE:FREQ=WEEKLY;INTERVAL=${intervalWeeks};BYDAY=${byDay[weekday]};UNTIL=${icalDate(series.until)}`,
        ...series.exdates.map(date => `EXDATE;VALUE=DATE:${icalDate(date)}`),
        `DTSTART;VALUE=DATE:${icalDate(series.start)}`,
        `DTEND;VALUE=DATE:${icalDate(addDays(series.start, 1))}`,
      ]);
    }

    report.push(`${summary}: ${dates.length} dates, ${changed.length} changed, ${series?.exdates.length ?? 0} exdates` +
      (unmatchedChanges.length ? ` [WARNING: ${unmatchedChanges.length} changed dates not near a regular date]` : ''));
  });

  const singles = singleEvents
    .sort((a, b) => a.date - b.date)
    .map(({ date, summary }) => [
      `UID:${uid(fileId, yearLabel, summary, icalDate(date))}`,
      `SUMMARY:${summary}`,
      `DTSTART;VALUE=DATE:${icalDate(date)}`,
      `DTEND;VALUE=DATE:${icalDate(addDays(date, 1))}`,
    ]);

  const toVevent = lines => ['BEGIN:VEVENT', `CREATED:${stamp}`, `LAST-MODIFIED:${stamp}`, `DTSTAMP:${stamp}`, ...vevent(lines).slice(1)];

  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//gbcbincalendars.co.uk//Gedling Borough Council Bin Calendars//EN',
    'VERSION:2.0',
    `NAME:${calendarName}`,
    `X-WR-CALNAME:${calendarName}`,
    ...singles.flatMap(toVevent),
    ...recurringEvents.flatMap(toVevent),
    'END:VCALENDAR',
  ];

  const icalPath = `${icalDir}/gedling_borough_council_${fileId}_bin_schedule.ics`;
  const content = `${lines.join('\r\n')}\r\n`;

  // Only write when the calendar data changed, so re-running does not just update timestamps.
  const withoutTimestamps = ics => ics.replace(/^(CREATED|LAST-MODIFIED|DTSTAMP):.*\r?\n/gm, '');
  const existing = jetpack.read(icalPath);
  const changed = existing === undefined || withoutTimestamps(existing) !== withoutTimestamps(content);

  if (changed) {
    jetpack.write(icalPath, content);
  }

  console.log(`${calendarName} -> ${icalPath} (${changed ? 'updated' : 'unchanged'}, ${source})`);
  report.forEach(line => console.log(`  ${line}`));
}

/**
 * Refuse calendars: one per sample in samples/refuse, named by the README schedule.
 */
function convertRefuse(sampleFile) {
  const sample = jetpack.read(sampleFile, 'json');
  const [dayName, code] = sample.schedule.split(' ');
  const range = sampleRange(sample);

  // Group the collection dates by event title.
  const datesBySummary = new Map(binTypes.map(type => [type.summary, []]));
  sample.collections.flatMap(month => month.dates).forEach(entry => {
    summariesForServices(entry.collections).forEach(summary => datesBySummary.get(summary).push(toDate(entry.date)));
  });

  writeCalendar({
    ...range,
    fileId: path.parse(sampleFile).name,
    calendarName: `Gedling Borough Council Bin Day ${range.yearLabel} ${dayName} ${code}`,
    weekday: weekdays.indexOf(dayName),
    // A glass only collection has no regular schedule of its own, so each is a single event.
    types: binTypes.map(type => ({ ...type, dates: datesBySummary.get(type.summary), singlesOnly: type.summary === 'Glass Box Day' })),
    source: sample.address,
  });
}

/**
 * Garden waste schedules are a weekday plus a fortnight. The schedule letter is no longer shown
 * by the council, so it is derived from the collection week, continuing the 2025/26 calendars:
 * A-E (Monday-Friday) collect in the same fortnight as Monday A on 30 March 2026, and F-J
 * (Monday-Friday) in the other fortnight, e.g. Monday F on 23 March 2026.
 */
const gardenPhaseReference = Date.UTC(2026, 2, 30);

function gardenSchedule(date) {
  const weekday = date.getUTCDay();
  const monday = date.getTime() - ((weekday + 6) % 7) * DAY_MS;
  const sameFortnightAsA = Math.round((monday - gardenPhaseReference) / WEEK_MS) % 2 === 0;
  const letter = (sameFortnightAsA ? 'ABCDE' : 'FGHIJ')[weekday - 1];

  return { weekday, letter, name: `${weekdays[weekday]} ${letter}` };
}

/**
 * The garden waste season runs April to March, while the council calendar data runs December to
 * November, so it spans two seasons. Garden calendars cover the season the data starts in, e.g.
 * data from December 2026 gives the 2026/27 season, ending 31 March 2027: the single December
 * collection and the March collections (there are none in January and February).
 * Collections from April onwards belong to the next season and are left out.
 */
function gardenSeason(sample) {
  const [year, month] = sample.collections[0].month.split('-').map(Number);
  const startYear = month >= 4 ? year : year - 1;

  return {
    rangeStart: toDate(`${sample.collections[0].month}-01`),
    rangeEnd: toDate(`${startYear + 1}-03-31`),
    yearLabel: `${startYear}/${String(startYear + 1).slice(2)}`,
  };
}

/**
 * Garden calendars: garden collections from every sample (garden and refuse) are grouped by
 * schedule, and each schedule must have identical dates across its samples.
 */
function convertGarden(sampleFiles) {
  const schedules = new Map();

  sampleFiles.forEach(sampleFile => {
    const sample = jetpack.read(sampleFile, 'json');
    const dates = sample.collections
      .flatMap(month => month.dates)
      .filter(entry => entry.collections.some(service => /garden/i.test(service)))
      .map(entry => toDate(entry.date));

    if (dates.length === 0) {
      return;
    }

    // Changed collections move off the regular weekday, so identify the schedule from the most common one.
    const counts = new Map();
    dates.filter(date => date.getUTCDay() >= 1 && date.getUTCDay() <= 5).forEach(date => {
      const { name } = gardenSchedule(date);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    });
    const name = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const key = dates.map(icalDate).join(',');

    if (!schedules.has(name)) {
      schedules.set(name, { sample, dates, key, addresses: [] });
    }

    const schedule = schedules.get(name);
    if (schedule.key !== key) {
      throw new Error(`${sample.address} has different ${name} garden collection dates to ${schedule.addresses[0]}.`);
    }
    if (!schedule.addresses.includes(sample.address)) schedule.addresses.push(sample.address);
  });

  [...schedules.entries()].sort().forEach(([name, { sample, dates, addresses }]) => {
    const [dayName, letter] = name.split(' ');
    const season = gardenSeason(sample);

    writeCalendar({
      ...season,
      fileId: `${dayName}_${letter}_garden`.toLowerCase(),
      calendarName: `Gedling Borough Council Garden Waste Collection Service ${season.yearLabel} ${name}`,
      weekday: weekdays.indexOf(dayName),
      types: [{
        summary: 'Garden Waste Collection',
        intervalWeeks: 2,
        dates: dates.filter(date => date >= season.rangeStart && date <= season.rangeEnd),
      }],
      source: addresses.join('; '),
    });
  });

  const missing = weekdays.slice(1, 6).flatMap((day, index) => [`${day} ${'ABCDE'[index]}`, `${day} ${'FGHIJ'[index]}`])
    .filter(name => !schedules.has(name));
  if (missing.length) {
    console.warn(`No samples with garden collections for: ${missing.join(', ')}`);
  }
}

const refuseSamples = jetpack.find(refuseSamplesDir, { matching: '*.json' }).sort();
const gardenSamples = jetpack.find(gardenSamplesDir, { matching: '*.json' }).sort();

if (refuseSamples.length === 0) {
  console.error(`No samples found in ${refuseSamplesDir}. Run scripts/fetch-samples.js first.`);
  process.exit(1);
}

refuseSamples.forEach(convertRefuse);
convertGarden([...gardenSamples, ...refuseSamples]);

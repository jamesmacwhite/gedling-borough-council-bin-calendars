/**
 * Fetch a garden waste sample for each street in the README garden waste table using the
 * address search API, storing each response in samples/garden/[street].json.
 *
 * Garden waste is a paid service, so collections only appear for subscribed addresses:
 * house numbers are tried in turn until an address in the sample postcode has garden collections.
 *
 * Usage: node scripts/fetch-garden-samples.js [apiBaseUrl] [schedule filter...]
 *   apiBaseUrl defaults to the local worker (npx wrangler dev): http://localhost:8787
 *   e.g. node scripts/fetch-garden-samples.js http://localhost:8787 "Monday A"
 */
import jetpack from 'fs-jetpack';

const apiBaseUrl = process.argv[2] ?? 'http://localhost:8787';
const filters = process.argv.slice(3).map(value => value.toLowerCase());
const outputDir = 'samples/garden';
const concurrency = 3;
const maxHouseNumber = 40;

function readGardenSamples() {
  const readme = jetpack.read('README.md');
  const rowPattern = /^\|\s*(Monday|Tuesday|Wednesday|Thursday|Friday) ([A-J])\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/gm;

  return [...readme.matchAll(rowPattern)].map(([, day, letter, street, postcode]) => ({
    readmeSchedule: `${day} ${letter}`,
    id: street.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
    street,
    postcode,
  }));
}

async function search(address) {
  const url = `${apiBaseUrl}/get-bin-collection-calendar?address=${encodeURIComponent(address)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  return { status: response.status, body: await response.json() };
}

const hasGarden = body => body.collections.some(month =>
  month.dates.some(entry => entry.collections.some(service => /garden/i.test(service))));

async function fetchSample(sample) {
  for (let houseNumber = 1; houseNumber <= maxHouseNumber; houseNumber++) {
    const query = `${houseNumber} ${sample.street}`;
    let result;

    try {
      result = await search(query);
    }
    catch (err) {
      console.error(`${sample.street}: ${query} failed: ${err.message}`);
      continue;
    }

    // House numbers that do not exist, or match an address in another postcode, are skipped.
    if (result.status !== 200 || !result.body.address.toUpperCase().endsWith(sample.postcode.toUpperCase())) {
      continue;
    }

    if (!hasGarden(result.body)) {
      console.log(`${sample.street}: ${result.body.address} has no garden waste collections`);
      continue;
    }

    jetpack.write(`${outputDir}/${sample.id}.json`, {
      sampleStreet: sample.street,
      samplePostcode: sample.postcode,
      fetched: new Date().toJSON(),
      // The URL contains session tokens, so it is not stored.
      ...result.body,
      binCollectionUrl: undefined,
    });
    console.log(`${sample.readmeSchedule} (${sample.street}): saved ${result.body.address}`);
    return;
  }

  throw new Error(`No address with garden waste collections found for ${sample.street} ${sample.postcode}.`);
}

const samples = readGardenSamples()
  .filter(sample => filters.length === 0 || filters.includes(sample.readmeSchedule.toLowerCase()));

const queue = [...samples];
const failures = [];

await Promise.all(Array.from({ length: concurrency }, async () => {
  while (queue.length) {
    const sample = queue.shift();

    try {
      await fetchSample(sample);
    }
    catch (err) {
      console.error(err.message);
      failures.push(sample.readmeSchedule);
    }
  }
}));

if (failures.length) {
  console.error(`Failed: ${failures.join(', ')}`);
  process.exit(1);
}

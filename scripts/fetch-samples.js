/**
 * Fetch the full collection calendar for one sample address per refuse schedule
 * (the README "Refuse/recycling/glass" table) using the address search API, and
 * store each response in samples/refuse/[day]_[code].json.
 *
 * Usage: node scripts/fetch-samples.js [apiBaseUrl] [schedule filter...]
 *   apiBaseUrl defaults to the local worker (npx wrangler dev): http://localhost:8787
 *   e.g. node scripts/fetch-samples.js http://localhost:8787 "Monday G1" "Friday G4"
 */
import jetpack from 'fs-jetpack';

const apiBaseUrl = process.argv[2] ?? 'http://localhost:8787';
const filters = process.argv.slice(3).map(value => value.toLowerCase());
const outputDir = 'samples/refuse';
const concurrency = 3;

// Parse the refuse schedule sample table from the README so the samples stay in one place.
function readRefuseSamples() {
  const readme = jetpack.read('README.md');
  const rowPattern = /^\|\s*(Monday|Tuesday|Wednesday|Thursday|Friday) (G[1-4])\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/gm;

  return [...readme.matchAll(rowPattern)].map(([, day, code, street, postcode]) => ({
    schedule: `${day} ${code}`,
    id: `${day}_${code}`.toLowerCase(),
    street,
    postcode,
  }));
}

async function search(address) {
  const url = `${apiBaseUrl}/get-bin-collection-calendar?address=${encodeURIComponent(address)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  return { status: response.status, body: await response.json() };
}

async function fetchSample(sample) {
  // A street name search returns candidate addresses; choose the first one in the sample postcode.
  // A broad street search can time out while paging results, so fall back to the first house number.
  let streetSearch = await search(sample.street);
  if (streetSearch.status === 500) {
    streetSearch = await search(`1 ${sample.street}`);
  }
  let address;

  if (streetSearch.status === 200 && !streetSearch.body.address?.toUpperCase().endsWith(sample.postcode.toUpperCase())) {
    throw new Error(`Matched "${streetSearch.body.address}" which is not in ${sample.postcode}.`);
  }

  if (streetSearch.status === 200) {
    address = streetSearch.body.address;
  }
  else {
    const candidates = streetSearch.body.candidates ?? [];
    address = candidates.find(candidate => candidate.toUpperCase().endsWith(sample.postcode.toUpperCase()));

    if (!address) {
      throw new Error(`No candidate address in ${sample.postcode} for "${sample.street}" (${streetSearch.status}).`);
    }
  }

  const result = streetSearch.status === 200 ? streetSearch : await search(address);

  if (result.status !== 200) {
    throw new Error(`Calendar search failed for "${address}" (${result.status}): ${JSON.stringify(result.body)}`);
  }

  const data = {
    schedule: sample.schedule,
    sampleStreet: sample.street,
    samplePostcode: sample.postcode,
    fetched: new Date().toJSON(),
    // The URL contains session tokens, so it is not stored.
    ...result.body,
    binCollectionUrl: undefined,
  };

  jetpack.write(`${outputDir}/${sample.id}.json`, data);
  console.log(`${sample.schedule}: saved ${data.address}`);
}

const samples = readRefuseSamples()
  .filter(sample => filters.length === 0 || filters.includes(sample.schedule.toLowerCase()));

const queue = [...samples];
const failures = [];

await Promise.all(Array.from({ length: concurrency }, async () => {
  while (queue.length) {
    const sample = queue.shift();

    // The council site occasionally times out, so retry each sample a couple of times.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await fetchSample(sample);
        break;
      }
      catch (err) {
        console.error(`${sample.schedule}: attempt ${attempt} failed: ${err.message}`);
        if (attempt === 3) {
          failures.push(sample.schedule);
        }
      }
    }
  }
}));

if (failures.length) {
  console.error(`Failed: ${failures.join(', ')}`);
  process.exit(1);
}

import { Router, cors, error, json, text } from 'itty-router';
import puppeteer from "@cloudflare/puppeteer";
import { parse } from 'node-html-parser';

const { preflight, corsify } = cors({
  allowMethods: ['GET'],
});

const router = Router({
  before: [preflight],
  finally: [corsify],
});

router.get('/', () => {
  return text('API worker is running.');
});

/**
 * New bin collection calendar address lookup
 * https://waste.digital.gedling.gov.uk/w/webpage/bin-collections
 */
router.get('/get-bin-collection-calendar', async (request, env, ctx) => {

  const addressQuery = request.query.address ?? null;

  if (!addressQuery) {
    return error(400, 'No address search value was provided');
  }

  const browser = await puppeteer.launch(env.MYBROWSER);

  // Always release the Browser Rendering session, including on early error returns.
  try {
    return await scrapeBinCollectionCalendar(browser, addressQuery, env);
  }
  finally {
    await browser.close();
  }
});

/**
 * Normalise an address for comparison: case, commas/full stops and repeated whitespace are ignored.
 */
function normaliseAddress(value) {
  return normaliseAddressQuery(value).toLowerCase();
}

/**
 * Strip punctuation the council search does not handle (commas, full stops) and collapse whitespace.
 */
function normaliseAddressQuery(value) {
  return String(value ?? '')
    .replace(/[,.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pick the autocomplete result that matches the query, or null when no result is a safe match.
 * 1. An exact (normalised) match, e.g. a full address.
 * 2. A single result that starts with the query on a word boundary, e.g. "101 Arnold Lane".
 *    The boundary stops "2 Wymondham Close" matching "12 Wymondham Close" or "2A Wymondham Close".
 * 3. A single result whose first token (usually the house number) equals the query's.
 * With `exactOnly`, only rule 1 applies (used while the result list is incomplete).
 */
function findBestAddressMatch(query, results, { exactOnly = false } = {}) {
  const normalisedQuery = normaliseAddress(query);

  if (!normalisedQuery || results.length === 0) {
    return null;
  }

  const candidates = results.map(result => ({ ...result, normalised: normaliseAddress(result.label) }));

  const exactMatch = candidates.find(result => result.normalised === normalisedQuery);
  if (exactMatch || exactOnly) {
    return exactMatch ?? null;
  }

  const prefixMatches = candidates.filter(result => result.normalised.startsWith(`${normalisedQuery} `));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }

  if (candidates.length === 1) {
    const firstToken = value => value.split(' ')[0];
    if (firstToken(candidates[0].normalised) === firstToken(normalisedQuery)) {
      return candidates[0];
    }
  }

  return null;
}

/**
 * The autocomplete list re-renders as each character is typed, so wait until it stops changing
 * to avoid reading results for a partial query.
 */
async function waitForStableAddressResults(page, selector, timeout, interval = 750) {
  // `interaction` is "record" for an address and "load_more" for the council's pagination item.
  const readResults = () => page.$$eval(selector, items => items.map(item => ({
    id: item.getAttribute('data-id'),
    interaction: item.getAttribute('data-ts_interaction'),
    label: (item.getAttribute('aria-label') || item.textContent || '').trim(),
  })));

  const deadline = Date.now() + timeout;
  let previous = await readResults();

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, interval));
    const current = await readResults();

    // An empty list is valid once it is stable: the search showed its "No results" hint.
    if (JSON.stringify(current) === JSON.stringify(previous)) {
      return current.filter(result => result.id);
    }

    previous = current;
  }

  throw new Error('Address autocomplete results did not settle before the timeout.');
}

async function scrapeBinCollectionCalendar(browser, addressQuery, env) {
  const page = await browser.newPage();
  const timeout = env.PUPPETEER_BROWSER_TIMEOUT ?? 30000;
  const manualAddressCheckboxSelector = '.custom-control-input.input_boolean';
  const searchInputSelector = 'input.relation_path_type_ahead_search';

  page.setDefaultTimeout(timeout);

  try {
    await page.goto(env.GEDLING_BIN_COLLECTIONS_SEARCH_URL);
  }
  catch (err) {
    return error(500, `Failed to load Gedling Borough Council bin collections page: ${env.GEDLING_BIN_COLLECTIONS_SEARCH_URL}`);
  }

  const resultItemsSelector = '.relation_path_type_ahead_results_holder > ul > li';
  const loadMoreSelector = `${resultItemsSelector}[data-ts_interaction="load_more"]`;
  const noResultsSelector = '.relation_path_type_ahead_results_holder .type_ahead_hint';
  // The council returns 15 results per page; cap paging so a broad search stays quick.
  const maxResultPages = 5;
  let addressResults = [];
  let selectedAddress = null;

  try {
      const manualAddressCheckbox = await page.waitForSelector(manualAddressCheckboxSelector);
      await manualAddressCheckbox.click();
      await page.waitForSelector(searchInputSelector);
      // The council search returns no results when the query contains commas, so type a normalised value.
      await page.type(searchInputSelector, normaliseAddressQuery(addressQuery), { delay: 100 });
      await page.waitForSelector(`${resultItemsSelector}, ${noResultsSelector}`);

      let items = await waitForStableAddressResults(page, resultItemsSelector, timeout);

      for (let resultPage = 1; ; resultPage++) {
        addressResults = items.filter(item => item.interaction === 'record' && item.id);
        const hasMoreResults = items.some(item => item.interaction === 'load_more');

        // The autocomplete sorts results as text (e.g. "12 Wymondham Close" before "2 Wymondham Close"),
        // so the first result is often not the address searched for. While more pages exist, only an
        // exact match is safe: a later page could hold another address that also fits the search.
        selectedAddress = findBestAddressMatch(addressQuery, addressResults, { exactOnly: hasMoreResults });

        if (selectedAddress || !hasMoreResults || resultPage >= maxResultPages) {
          break;
        }

        const loadedCount = items.length;
        await page.click(loadMoreSelector);
        await page.waitForFunction(
          (selector, count) => document.querySelectorAll(selector).length > count,
          {},
          resultItemsSelector,
          loadedCount
        );
        items = await waitForStableAddressResults(page, resultItemsSelector, timeout);
      }
  }
  catch (err) {
    console.error('Address autocomplete error:', err);
    return error(500, 'Failed to get address autocomplete results.');
  }

  if (addressResults.length === 0) {
    return error(404, 'No addresses were found for the search. Please check the address is within the Gedling Borough Council area.');
  }

  if (!selectedAddress) {
    return error(404, {
      error: 'No address exactly matched the search. Try one of the candidate addresses as the search value.',
      // Natural sort so house numbers are in order (2 before 10), unlike the council's text sort.
      candidates: addressResults
        .map(result => result.label)
        .sort((a, b) => a.localeCompare(b, 'en-GB', { numeric: true, sensitivity: 'base' })),
    });
  }

  try {
    await page.click(`${resultItemsSelector}[data-id="${selectedAddress.id}"]`);
  }
  catch (err) {
    return error(500, 'Failed to select an address from autocomplete results.');
  }

  // Trigger navigation to initial summary page
  try {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load' }),
      page.click('input[value="View collection days"]')
    ]);
  }
  catch (err) {
    return error(500, 'Failed to get collection summary page');
  }

  // The button label includes the collection year (e.g. "View 2026/2027 collection days"),
  // so match on its shape rather than a hardcoded year that breaks every calendar year update.
  const yearlyCalendarButton = 'input[type="submit"][value^="View 20"][value$=" collection days"]';

  // Trigger navigation to yearly calendar view page
  try {
    await page.waitForSelector(yearlyCalendarButton);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load' }),
      page.click(yearlyCalendarButton)
    ]);
  }
  catch (err) {
    return error(500, 'Failed to get yearly calendar page');
  }

  // Helpers throw WidgetError so a failure surfaces as an error response,
  // rather than an error Response object being read as widget data.
  class WidgetError extends Error {}

  function parseWidget(raw, name) {
    if (!raw) {
      throw new WidgetError(`The data-params attribute could not be found for the ${name} widget.`);
    }

    try {
      return JSON.parse(raw);
    }
    catch {
      throw new WidgetError(`Invalid JSON was returned for the ${name} widget.`);
    }
  }

  async function extractWidget(page, selector, name) {
    let raw;

    try {
      await page.waitForSelector(selector);
      raw = await page.$eval(selector, el => el.getAttribute('data-params'));
    }
    catch {
      throw new WidgetError(`Failed to extract ${name} widget data from the page.`);
    }

    return parseWidget(raw, name);
  }

  const addressDataSelector = '#mats_content_wrapper > div > form > div > div:nth-child(2) > div > div.page_cell.contains_widget.col-12.col-lg-8 > div > div';
  const widgetSelector = '#mats_content_wrapper > div > form > div > div:nth-child(3) > div > div';

  let address;
  let collections;

  try {
    const addressWidgetData = await extractWidget(page, addressDataSelector, 'address');
    const collectionWidgetData = await extractWidget(page, widgetSelector, 'collections');

    address = addressWidgetData?.template_data?.address;
    collections = collectionWidgetData?.template_data?.collections;

    if (!address) {
      throw new WidgetError('The address widget did not contain an address.');
    }

    if (!Array.isArray(collections)) {
      throw new WidgetError('The collections widget did not contain a collections list.');
    }
  }
  catch (err) {
    if (err instanceof WidgetError) {
      return error(500, err.message);
    }

    throw err;
  }

  const collectionUrl = page.url();

  return json({
    addressQuery: addressQuery,
    address: address,
    binCollectionUrl: collectionUrl,
    collections: collections
  });
}

// Catch-all route for anything
router.all('*', () => error(404));

export default { 
  fetch(request, env, ctx) {
    return router.fetch(request, env, ctx) 
  }
}

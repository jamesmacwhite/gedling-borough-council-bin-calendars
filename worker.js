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

  try {
      const manualAddressCheckbox = await page.waitForSelector(manualAddressCheckboxSelector);
      await manualAddressCheckbox.click();
      await page.waitForSelector(searchInputSelector);
      await page.type(searchInputSelector, addressQuery, { delay: 100 });
      await page.waitForSelector('.relation_path_type_ahead_results_holder > ul');
      await page.click('.relation_path_type_ahead_results_holder > ul > li:first-child');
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

/**
 * Legacy street search endpoint
 * https://apps.gedling.gov.uk/refuse/search.aspx
 */
router.get('/street-search', async (request, env, ctx) => {
  const refuseCollectionJsonKeys = [
    'Location',
    'Area',
    'Calendar PDF URL',
    'Email Subscribe URL',
    'Schedule Identifier',
    'Schedule Name',
    'Calendar URL',
  ];

  const gardenWasteCollectionJsonKeys = [
    'Location',
    'Numbers',
    'Area',
    'Calendar PDF URL',
    'Email Subscribe URL',
    'Schedule Identifier',
    'Schedule Name',
    'Calendar URL',
  ];

  const gedlingRefuseSearchUrl = env.GEDLING_LEGACY_REFUSE_SEARCH_URL;
  const baseUrl = env.BASE_URL;

  if (!gedlingRefuseSearchUrl || !baseUrl) {
    return error(500, 'Worker configuration error: missing GEDLING_LEGACY_REFUSE_SEARCH_URL and/or BASE_URL.');
  }

  const appBaseUrl = new URL(gedlingRefuseSearchUrl).origin;

  function getAttributeValue(html, selector) {
    const root = parse(html);
    const el = root.querySelector(selector);
    return el?.getAttribute('value') ?? null;
  }

  function getCollectionIdentifier(url) {
    if (!url) {
      return null;
    }

    const parts = url.split('/');

    return parts.pop() || null;
  }

  function formatRefuseCalendarPDFUrl(path) {
    if (!path) {
      return null;
    }

    return new URL(`/refuse/${path}`, appBaseUrl).toString();
  }

  function formatGardenCalendarPDFUrl(path) {
    if (!path) {
      return null;
    }

    return new URL(path, appBaseUrl).toString();
  }

  function formatCollectionUrl(slug, isGardenBinType = false) {
    if (!slug) { 
      return null;
    }

    const pathName = isGardenBinType ? 'garden' : 'refuse';
    return new URL(`collections/${pathName}/${slug}`, baseUrl).toString();
  }

  function formatCollectionName(url) {
    if (!url) { 
      return null;
    }

    const lastSegment = url.split('/').pop();

    if (!lastSegment) { 
      return null;
    }

    const parts = lastSegment.split('-');
    if (parts.length < 2) { 
      return null; 
    }

    const weekDay = parts[0].replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
    const schedule = parts[1].toUpperCase();

    return `${weekDay} ${schedule}`;
  }

  const streetName = request.query.streetName ?? null;

  if (!streetName) {
    return error(400, 'Missing street name parameter.');
  }

  if (streetName.length < 5) {
    return error(400, 'Street name query should be 5 or more characters.');
  }

  if (/\d+/.test(streetName)) {
    return error(400, 'For more accurate results, please enter only street name values, no property numbers or other address information.');
  }

  let refuseCollectionData = [];
  let gardenWasteCollectionData = [];

  try {
    const searchPageResponse = await fetch(gedlingRefuseSearchUrl);

    if (!searchPageResponse.ok) {
      return error(502, `Failed to fetch ${gedlingRefuseSearchUrl}`);
    }

    const searchPageHtml = await searchPageResponse.text();

    const searchPageFormData = {
      __VIEWSTATE: getAttributeValue(searchPageHtml, 'input#__VIEWSTATE'),
      __VIEWSTATEGENERATOR: getAttributeValue(searchPageHtml, 'input#__VIEWSTATEGENERATOR'),
      __EVENTVALIDATION: getAttributeValue(searchPageHtml, 'input#__EVENTVALIDATION'),
    };

    if (!searchPageFormData.__VIEWSTATE || !searchPageFormData.__EVENTVALIDATION) {
      return error(502, `Unable to parse VIEWSTATE or EVENTVALIDATION from ${env.GEDLING_LEGACY_REFUSE_SEARCH_URL}`);
    }

    const formData = new FormData();

    for (const key in searchPageFormData) {
      if (searchPageFormData[key] != null) {
        formData.append(key, searchPageFormData[key]);
      }
    }

    formData.append('ctl00$MainContent$street', streetName);
    formData.append('ctl00$MainContent$mybutton', 'Search');

    const searchRequestResponse = await fetch(gedlingRefuseSearchUrl, {
      method: 'POST',
      body: formData,
    });

    if (!searchRequestResponse.ok) {
      return error(502, `POST request to ${gedlingRefuseSearchUrl} failed.`)
    }

    const searchRequestResults = await searchRequestResponse.text();
    const root = parse(searchRequestResults);

    const refuseRows = root.querySelectorAll(
      'table#ctl00_MainContent_streetgridview tbody tr'
    );
    const gardenRows = root.querySelectorAll(
      'table#ctl00_MainContent_gardenGridView tbody tr'
    );

    if (refuseRows.length > 0) {
      let refuseSubscribeUrl = null;

      refuseRows.forEach((row) => {
        const cells = row.removeWhitespace().querySelectorAll('td');
        const rowData = cells.map((cell) => {
          const text = cell.text?.trim() ?? '';

          if (text === 'Download Calendar' || text === 'Subscribe') {
            const link = cell.querySelector('a');
            const href = link?.getAttribute('href') ?? null;

            if (!href) {
              return null;
            }

            if (text === 'Download Calendar') {
              return formatRefuseCalendarPDFUrl(href);
            }

            if (text === 'Subscribe') {
              refuseSubscribeUrl = href;
              return href;
            }
          }

          return text ?? null;
        });

        const identifier = getCollectionIdentifier(refuseSubscribeUrl);
        rowData.push(identifier);
        rowData.push(formatCollectionName(refuseSubscribeUrl));
        rowData.push(formatCollectionUrl(identifier, false));

        const rowObject = {};
        for (const [index, key] of refuseCollectionJsonKeys.entries()) {
          rowObject[key] = rowData[index] ?? null;
        }

        refuseCollectionData.push(rowObject);
      });
    }

    if (gardenRows.length > 0) {
      let gardenSubscribeUrl = null;

      gardenRows.forEach((row) => {
        const cells = row.removeWhitespace().querySelectorAll('td');
        const rowData = cells.map((cell) => {
          const text = cell.text?.trim() ?? '';

          if (text === 'Download Calendar' || text === 'Subscribe') {
            const link = cell.querySelector('a');
            const href = link?.getAttribute('href') ?? null;

            if (!href) {
              return null;
            }

            if (text === 'Download Calendar') {
              return formatGardenCalendarPDFUrl(href);
            }

            if (text === 'Subscribe') {
              gardenSubscribeUrl = href;
              return href;
            }
          }

          return text ?? null;
        });

        const identifier = getCollectionIdentifier(gardenSubscribeUrl);
        rowData.push(identifier);
        rowData.push(formatCollectionName(gardenSubscribeUrl));
        rowData.push(formatCollectionUrl(identifier, true));

        const rowObject = {};
        for (const [index, key] of gardenWasteCollectionJsonKeys.entries()) {
          rowObject[key] = rowData[index] ?? null;
        }

        gardenWasteCollectionData.push(rowObject);
      });
    }

    if (refuseCollectionData.length === 0 && gardenWasteCollectionData.length === 0) {
      return error(404, 'The street name query did not return any bin collection data. Please check the street name entered is valid and within the Gedling Borough Council district and try again.');
    }

    const body = {
      streetNameQuery: streetName,
      refuseCollections: refuseCollectionData,
      gardenWasteCollections: gardenWasteCollectionData,
      viewState: searchPageFormData.__VIEWSTATE,
      viewStateGenerator: searchPageFormData.__VIEWSTATEGENERATOR ?? null,
      eventValidation: searchPageFormData.__EVENTVALIDATION ?? null,
    };

    return json(body);

  } 
  catch (err) {
    console.error('Street search handler error:', err);
    return error(500, 'Internal error occurred while processing street search.');
  }
});

// Catch-all route for anything
router.all('*', () => error(404));

export default { 
  fetch(request, env, ctx) {
    return router.fetch(request, env, ctx) 
  }
}

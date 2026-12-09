// Optional real-browser regression suite: see report/README.md.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const read = name => fs.readFileSync(path.join(__dirname, '../report', name), 'utf8');
const end = 29942400, stamp = m => new Date(m * 60000).toISOString();
function html(minutes) {
  const start = end - minutes + 1;
  const points = [start, end - 60, end].flatMap(t => [0, 1, 2].map(p => [t, p, 1, 1, 1, 3, 3, 40, 1]));
  const data = {collection_started_at: stamp(start), latest_sample_at: stamp(end), generated_at: stamp(end),
    history: {points, probes: ['Gateway', 'Google', 'Bodil', 'DNS', 'HTTPS'].map((name, i) => ({name, kind: i < 3 ? 'icmp' : i === 3 ? 'dns' : 'https', cadence_seconds: i < 3 ? 60 : 300}))},
    throughput: [[end - 410, 'down', 'ok', 8], [end - 350, 'down', 'ok', 12],
      [end - 230, 'down', 'ok', 16], [end - 170, 'down', 'timeout', null],
      [end - 110, 'down', 'ok', 32], [end - 110, 'up', 'timeout', null]],
    internet_usage: [[Math.floor(end / 1440) - 2, 2e9, 1e9, 45]],
    internet_usage_through: stamp(end - 1),
    boots: {known_times: [stamp(start - 1440)], unknown_time_count: 0}, analysis_notes: [],
    diagnostics: {invalid_rows: 0, unresolved_rows: 0, estimated_rows: 0, duplicates: 0}};
  const values = {payload: JSON.stringify(data), css: read('dashboard.css'), script: read('dashboard.js'), generated: stamp(end), latest: stamp(end)};
  return read('template.html').replace(/\{\{(\w+)\}\}/g, (_, key) => values[key]);
}
async function dashboard(t, minutes = 45 * 1440, width = 1280) {
  const browser = await chromium.launch({headless: true, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {}), args: ['--no-sandbox']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width, height: 900}, timezoneId: 'America/New_York'});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, [], 'no browser exceptions'));
  await page.route('http://dashboard.test/**', route => route.fulfill({contentType: 'text/html', body: html(minutes)}));
  await page.goto('http://dashboard.test/');
  return page;
}
const selected = page => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.slice(1))));
test('presets update all views immediately, preserve other controls, and support keyboard', async t => {
  const page = await dashboard(t);
  await page.locator('#metric').selectOption('loss');
  for (const [label, duration] of [['7d', 7 * 1440], ['30d', 30 * 1440], ['24h', 1440], ['All', 46 * 1440]]) {
    await page.getByRole('button', {name: label, exact: true}).click();
    const range = await selected(page);
    assert.equal(+range.to - +range.from + 1, duration);
    assert.equal(range.metric, 'loss');
    assert.equal(await page.locator('.presets [aria-pressed="true"]').textContent(), label);
    assert.equal(await page.locator('#from').inputValue(), stamp(+range.from).slice(0, 16));
    assert.equal(await page.locator('#history-start').textContent(), (await page.locator('#range-label').textContent()).split(' → ')[0]);
    assert.match(await page.locator('#coverage-detail').textContent(), /eligible minutes/);
    assert.ok(await page.locator('#plot path').count());
  }
  await page.getByRole('button', {name: '7d', exact: true}).focus();
  await page.keyboard.press('Enter');
  assert.equal(+(await selected(page)).to - +(await selected(page)).from + 1, 7 * 1440);
});
test('date input and picker change auto-apply in UTC; invalid edits retain last valid range', async t => {
  const page = await dashboard(t);
  const previous = await selected(page);
  await page.locator('#from').fill(stamp(end - 120).slice(0, 16));
  assert.equal(+(await selected(page)).from, end - 120);
  assert.equal(await page.locator('.presets [aria-pressed="true"]').count(), 0);
  await page.locator('#to').evaluate((el, value) => { el.value = value; el.dispatchEvent(new Event('change', {bubbles: true})); }, stamp(end - 30).slice(0, 16));
  assert.equal(+(await selected(page)).to, end - 30);
  const valid = await selected(page);
  await page.locator('#from').fill(stamp(end - 10).slice(0, 16));
  assert.deepEqual(await selected(page), valid);
  assert.match(await page.locator('#range-error').textContent(), /before/);
  await page.locator('#from').fill('');
  assert.deepEqual(await selected(page), valid);
  await page.locator('#from').fill(stamp(end - 60).slice(0, 16));
  assert.equal(await page.locator('#range-error').textContent(), '');
  await page.locator('#back').click();
  assert.deepEqual(await selected(page), valid);
  await page.locator('#back').click();
  assert.equal(+(await selected(page)).to, +previous.to);
  await page.reload();
  assert.equal(+(await selected(page)).from, end - 120);
});
test('short-history presets explain identical ranges, including on mobile', async t => {
  const page = await dashboard(t, 600, 390);
  for (const label of ['24h', '7d', '30d']) {
    await page.getByRole('button', {name: label, exact: true}).click();
    assert.equal(+(await selected(page)).from, end - 599);
    assert.match(await page.locator('#range-context').textContent(), /shorter than this range/);
    assert.equal(await page.locator('.presets [aria-pressed="true"]').textContent(), label);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('#to').fill(stamp(end - 30).slice(0, 16));
  assert.equal(+(await selected(page)).to, end - 30);
  await page.getByRole('button', {name: 'All', exact: true}).click();
  assert.equal(await page.locator('#range-context').textContent(), 'All available history');
});

test('throughput shades successful hours without painting over gaps or timeouts', async t => {
  const page = await dashboard(t, 600, 390);
  const plots = page.locator('#throughput-plots');
  assert.match(await plots.locator('circle title').last().textContent(), /32\.00 Mbps/);
  assert.match(await plots.getByRole('img', {name: /Upload/}).getAttribute('aria-label'), /1 timed out/);
  const download = plots.getByRole('img', {name: /Download/});
  const painted = await download.evaluate(svg => {
    const points = [...svg.querySelectorAll('circle')].map(mark => mark.cx.baseVal.value);
    const shapes = [...svg.querySelectorAll('path, rect')];
    const filled = x => shapes.some(shape => shape.isPointInFill(new DOMPoint(x, 68)));
    return [filled((points[0] + points[1]) / 2), filled((points[1] + points[2]) / 2),
      filled((points[2] + points[3]) / 2), filled(points[3])];
  });
  assert.deepEqual(painted, [true, false, false, true]);
  await page.locator('#from').fill(stamp(end - 60).slice(0, 16));
  assert.equal(await plots.locator('svg').count(), 0);
  assert.equal(await page.locator('#throughput-note').textContent(), 'No throughput results in this range.');
});

test('internet usage shows directional totals and coverage for selected dates', async t => {
  const page = await dashboard(t);
  const row = page.locator('#usage-body tr');
  assert.equal(await row.count(), 0);
  await page.getByRole('button', {name: '7d', exact: true}).click();
  assert.deepEqual((await row.getByRole('cell').allTextContents()).slice(1),
    ['2.00 GB', '1.00 GB', '3.00 GB', '45 / 1,440 min']);
  assert.match(await page.locator('#usage-through').textContent(),
    new RegExp(`Published through .*${stamp(end - 1).slice(11, 16)} UTC`));
});

// Optional real-browser regression suite: see report/README.md.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const read = name => fs.readFileSync(path.join(__dirname, '../report', name), 'utf8');
const end = 29942400, stamp = m => new Date(m * 60000).toISOString();
function html(minutes, serviceWindows) {
  const start = end - minutes + 1;
  const points = [start, end - 60, end].flatMap(t => [0, 1, 2].map(p => [t, p, 1, 1, 1, 3, 3, 40, 1]));
  if (start < end - 110) points.push([end - 110, 2, 1, 1, 1, 3, 3, 83, 1]);
  for (let t = end - 290; t <= end - 288 && t >= start; t++) {
    points.push([t, 0, 1, 1, 1, 3, 3, 40, 1], ...[1, 2].map(p => [t, p, 1, 1, 0, 3, 0, null, 3]));
  }
  const data = {collection_started_at: stamp(start), latest_sample_at: stamp(end), generated_at: stamp(end),
    history: {points, probes: ['Gateway', 'Google', 'Bodil', 'DNS', 'HTTPS'].map((name, i) => ({name, kind: i < 3 ? 'icmp' : i === 3 ? 'dns' : 'https', cadence_seconds: i < 3 ? 60 : 300}))},
    throughput: [[end - 410, 'down', 'ok', 8], [end - 350, 'down', 'ok', 12],
      [end - 230, 'down', 'ok', 16], [end - 170, 'down', 'timeout', null],
      [end - 110, 'down', 'ok', 32], [end - 109, 'up', 'timeout', null]],
    internet_usage: [[Math.floor(end / 1440) - 2, 2e9, 1e9, 45]],
    internet_usage_through: stamp(end - 1),
    device_hours: [[end - 60, 4e9, [[1, 1e9, 0], [2, 1e9, 1e9]]],
      [end - 1500, 5e9, [[1, 4e9, 0]]]],
    power_timeline: {service_windows: serviceWindows},
    boots: {known_times: [stamp(start - 1440)], unknown_time_count: 0}, analysis_notes: [],
    diagnostics: {invalid_rows: 0, unresolved_rows: 0, estimated_rows: 0, duplicates: 0}};
  const values = {payload: JSON.stringify(data), css: read('dashboard.css'), script: read('dashboard.js'), generated: stamp(end), latest: stamp(end)};
  return read('template.html').replace(/\{\{(\w+)\}\}/g, (_, key) => values[key]);
}
async function dashboard(t, minutes = 45 * 1440, width = 1280, serviceWindows) {
  const browser = await chromium.launch({headless: true, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {}), args: ['--no-sandbox']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width, height: 900}, timezoneId: 'America/New_York'});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, [], 'no browser exceptions'));
  await page.route('http://dashboard.test/**', route => route.fulfill({contentType: 'text/html', body: html(minutes, serviceWindows)}));
  await page.goto('http://dashboard.test/');
  return page;
}
const selected = page => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.slice(1))));
test('device ranking changes with the UTC day', async t => {
  const page = await dashboard(t);
  await page.getByRole('button', {name: '7d', exact: true}).click();
  const first = page.locator('#device-body tr').first();
  assert.match(await first.innerText(), /Device 01.*5.00 GB/);
  await page.locator('#device-day').selectOption({index: 1});
  assert.match(await first.innerText(), /Device 02.*2.00 GB.*66.7%/);
  assert.match(await page.locator('#device-summary').textContent(), /Devices 3.00 GB · Uplink 4.00 GB/);
});
test('planned service shows in the timeline and event filter without claiming mains loss', async t => {
  const page = await dashboard(t, 600, 1280, [
    {start_utc: stamp(end - 30), end_utc: stamp(end - 20), label: 'Electrical work <main>'}
  ]);
  const track = page.getByRole('button', {name: /^Service window: Electrical work/});
  assert.equal(await track.isVisible(), true);
  assert.match(await page.locator('#power-timeline').textContent(), /Not measured — no mains monitor/);
  await page.locator('#event-filter').selectOption('planned');
  const types = page.locator('#event-body .tag-pill');
  assert.deepEqual(await types.allTextContents(), ['Planned service gap', 'Service window']);
  await page.locator('#event-search').fill('Electrical work <main>');
  assert.deepEqual(await types.allTextContents(), ['Service window']);
  assert.match(await page.locator('#event-body').textContent(), /Electrical work <main>/);
  await track.focus();
  await page.keyboard.press('Enter');
  const range = await selected(page);
  assert.equal(+range.from, end - 30);
  assert.equal(+range.to, end - 21);
});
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
  const download = page.locator('#download'), upload = page.locator('#upload');
  assert.match(await download.locator('circle title').last().textContent(), /32\.00 Mbps/);
  assert.match(await upload.getAttribute('aria-label'), /1 timed out/);
  const height = (await page.locator('#plot').boundingBox()).height;
  assert.equal((await download.boundingBox()).height, height * .75);
  assert.equal((await upload.boundingBox()).height, height * .75);
  const painted = await download.evaluate(svg => {
    const points = [...svg.querySelectorAll('circle')].map(mark => mark.cx.baseVal.value);
    const shapes = [...svg.querySelectorAll('g path, g rect')];
    const y = Math.max(...shapes.map(shape => shape.getBBox().y + shape.getBBox().height)) - 2;
    const filled = x => shapes.some(shape => shape.isPointInFill(new DOMPoint(x, y)));
    return [filled((points[0] + points[1]) / 2), filled((points[1] + points[2]) / 2),
      filled((points[2] + points[3]) / 2), filled(points[3])];
  });
  assert.deepEqual(painted, [true, false, false, true]);
  const bandMinutes = await download.evaluate(svg => {
    const toOffset = x => (x - 48) * 600 / (svg.viewBox.baseVal.width - 60);
    const at = (selector, minute) => [...svg.querySelectorAll(selector)].some(r => {
      const from = toOffset(r.x.baseVal.value);
      return from <= minute && minute < from + toOffset(r.width.baseVal.value + 48);
    });
    return [at('.outage-band', 310), at('.outage-band', 429), at('.missing-band', 310), at('.missing-band', 429)];
  });
  assert.deepEqual(bandMinutes, [true, false, true, false], 'unanswered probes, missing tests, and failed tests are distinct');
  const gapX = await download.evaluate(svg => {
    const band = svg.querySelector('.outage-band').getBoundingClientRect();
    return Math.round(band.left + band.width / 2 - svg.getBoundingClientRect().left);
  });
  await download.hover({position: {x: gapX, y: 50}});
  assert.match(await page.locator('#tooltip').textContent(), /Bodil pingNo reply/);
  await page.locator('#from').fill(stamp(end - 60).slice(0, 16));
  assert.match(await download.getAttribute('aria-label'), /0 complete/);
  assert.equal(await download.locator('circle').count(), 0);
  const box = await download.boundingBox();
  await download.hover({position: {x: box.width / 2, y: 50}});
  const tip = await page.locator('#tooltip').textContent();
  assert.match(tip, /DownloadNo test result this hour/);
  assert.match(tip, /UploadNo test result this hour/);
  assert.match(tip, /Bodil pingNo ping result/);
});

test('chart cursors share one minute, pin across scrolling, and show local details', async t => {
  const page = await dashboard(t, 600);
  const download = page.locator('#download'), plot = page.locator('#plot'), upload = page.locator('#upload');
  const tip = page.locator('#tooltip'), title = tip.locator('.tooltip-title');
  const visibleLines = page.locator('.crosshair[visibility="visible"]');
  const x = locator => locator.locator('.crosshair').getAttribute('x1');
  const sampleX = await download.locator('circle').last().getAttribute('cx');
  const hit = {x: Math.round(+sampleX), y: 100};
  await download.hover({position: hit});
  const rows = tip.locator('.tooltip-row');
  const details = ['Download · 06:1032.00 Mbps', 'Upload · 06:11Timed out', 'Bodil ping83 ms'];
  assert.deepEqual(await rows.allTextContents(), details);
  assert.equal(await visibleLines.count(), 5);
  assert.equal(await x(download), await x(plot));
  const minute = await title.textContent(), position = await x(plot);
  await download.click({position: hit});
  assert.equal(await title.textContent(), `${minute} · pinned`);
  await page.getByRole('heading', {name: 'Internet data usage'}).hover();
  assert.equal(await tip.isVisible(), false);
  assert.equal(await visibleLines.count(), 5);
  await upload.hover({position: {x: 100, y: 100}});
  assert.equal(await title.textContent(), `${minute} · pinned`);
  assert.deepEqual(await rows.allTextContents(), details);
  assert.equal(await x(upload), position);
  await page.locator('#power-timeline').hover({position: {x: 100, y: 40}});
  assert.match(await tip.textContent(), /Mains powerNot measured/);
  assert.equal(await title.textContent(), `${minute} · pinned`);
  await plot.hover({position: {x: 100, y: 100}});
  assert.match(await tip.textContent(), /Google/);
  assert.equal(await title.textContent(), `${minute} · pinned`);
  await plot.click({position: {x: 100, y: 100}});
  assert.notEqual(await title.textContent(), `${minute} · pinned`);
  assert.notEqual(await x(plot), position);
  await page.getByRole('heading', {name: 'Latency'}).hover();
  assert.equal(await visibleLines.count(), 0);
  assert.equal(await tip.isVisible(), false);
  await plot.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.crosshair[data-pinned]').count(), 5);
  await page.keyboard.press('Escape');
  assert.equal(await visibleLines.count(), 0);
  await plot.scrollIntoViewIfNeeded();
  const box = await plot.boundingBox();
  await page.mouse.move(box.x + 150, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x + 400, box.y + 80);
  await page.mouse.up();
  const range = await selected(page);
  assert.ok(+range.to - +range.from < 599);
  assert.equal(await page.locator('.crosshair[data-pinned]').count(), 0);
  await plot.dblclick({position: {x: 150, y: 80}});
  assert.equal(+(await selected(page)).to, end);
  assert.equal(+(await selected(page)).from, end - 599 - 1440);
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

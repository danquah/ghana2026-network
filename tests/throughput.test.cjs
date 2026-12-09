const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {once} = require('node:events');
const path = require('node:path');

const token = 'a'.repeat(64);

test('endpoint bounds both transfers and requires authorization', {timeout: 5000}, async t => {
  const proc = spawn(process.execPath, [path.join(__dirname, '../server/throughput.mjs')], {
    env: {...process.env, THROUGHPUT_TOKEN: token, THROUGHPUT_PORT: '0'},
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => proc.kill());
  const lines = createInterface({input: proc.stdout});
  const [line] = await once(lines, 'line');
  const base = `http://${line.split(' ').at(-1)}/network-throughput`;
  const headers = {Authorization: `Bearer ${token}`};
  const denied = await fetch(`${base}/download`);
  assert.equal(denied.status, 401);
  const download = await fetch(`${base}/download`, {headers});
  assert.equal(download.status, 200);
  assert.equal((await download.arrayBuffer()).byteLength, 2_000_000);

  const upload = size => fetch(`${base}/upload`, {method: 'PUT', headers, body: Buffer.alloc(size)});
  assert.equal((await upload(2_000_001)).status, 413);
  assert.equal((await upload(10)).status, 413);
  assert.equal((await upload(2_000_000)).status, 204);
});

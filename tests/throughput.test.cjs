const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {once} = require('node:events');
const {request} = require('node:http');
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

  // Invalid lengths must be rejected before the body is sent. Writing it can
  // race the server closing the connection and produce EPIPE instead of 413.
  for (const size of [2_000_001, 10]) {
    const req = request(`${base}/upload`, {
      method: 'PUT', headers: {...headers, 'Content-Length': size},
    });
    try {
      req.flushHeaders();
      const [response] = await once(req, 'response', {signal: t.signal});
      assert.equal(response.statusCode, 413);
    } finally {
      req.destroy();
    }
  }

  const upload = await fetch(`${base}/upload`, {method: 'PUT', headers, body: Buffer.alloc(2_000_000)});
  assert.equal(upload.status, 204);
});

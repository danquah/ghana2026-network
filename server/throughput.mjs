import {createServer} from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';

const token = process.env.THROUGHPUT_TOKEN;
if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Set THROUGHPUT_TOKEN to 32 hex-encoded random bytes');
const auth = Buffer.from(`Bearer ${token}`);
const bytes = 2_000_000;
const payload = randomBytes(bytes);
const prefix = '/network-throughput';

const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-transform');
  const reject = status => res.writeHead(status, {Connection: 'close'}).end();
  const supplied = Buffer.from(req.headers.authorization ?? '');
  if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth)) return reject(401);

  if (req.method === 'GET' && req.url === `${prefix}/download`) {
    return res.writeHead(200, {'Content-Length': bytes, 'Content-Type': 'application/octet-stream'}).end(payload);
  }
  if (req.method !== 'PUT' || req.url !== `${prefix}/upload`) return reject(404);
  if (req.headers['content-length'] !== String(bytes)) return reject(413);

  let received = 0;
  req.on('error', () => res.destroy());
  req.on('data', chunk => { received += chunk.length; });
  req.on('end', () => {
    if (received !== bytes) return reject(400);
    res.writeHead(204).end();
  });
});
const host = process.env.THROUGHPUT_HOST ?? '127.0.0.1';
server.listen(Number(process.env.THROUGHPUT_PORT ?? 9876), host, () => {
  console.log(`Throughput endpoint on ${host}:${server.address().port}`);
});

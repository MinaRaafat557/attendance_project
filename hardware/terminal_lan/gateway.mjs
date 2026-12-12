import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';

const [mode, host, directory] = process.argv.slice(2);
const clockPort = 8451;
const apiPort = 8450;
const routes = new Map([
  ['/api/device/v1/session/current', 'GET'],
  ['/api/device/v1/session/start', 'POST'],
  ['/api/device/v1/attendance', 'POST'],
  ['/api/device/v1/session/close', 'POST'],
]);

if (!['serve', 'check'].includes(mode) || !isIPv4(host) || host === '0.0.0.0' || !directory) {
  throw new Error('Usage: node gateway.mjs serve|check <laptop IPv4> <configuration directory>');
}

const read = (file) => readFileSync(join(directory, file));
const token = read('device-token.txt').toString('utf8').trim();
if (!/^[\x21-\x7e]{32,256}$/.test(token)) throw new Error('Invalid local device token');
const clockKey = createHmac('sha256', token).update('attendance-clock/key/v1').digest();

function sign(nonce, utc) {
  return createHmac('sha256', clockKey).update(`attendance-clock/response/v1\n${nonce}\n${utc}`).digest('hex');
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  }).end(body);
}

function serveClock(request, response) {
  const match = /^\/clock\/([a-f0-9]{32})$/.exec(request.url);
  if (request.method !== 'GET' || !match) {
    json(response, 404, { status: 'error', code: 'NOT_FOUND' });
    return;
  }
  const utc = Math.floor(Date.now() / 1000);
  json(response, 200, { utc, mac: sign(match[1], utc) });
}

function serveDevice(request, response) {
  if (routes.get(request.url) !== request.method) {
    json(response, 404, { status: 'error', code: 'NOT_FOUND' });
    return;
  }
  const headers = {};
  if (request.headers.authorization) headers.authorization = request.headers.authorization;
  if (request.method === 'POST') {
    const length = Number(request.headers['content-length']);
    if (!Number.isInteger(length) || length < 1 || length > 768 || request.headers['transfer-encoding']) {
      json(response, 400, { status: 'error', code: 'INVALID_REQUEST' });
      return;
    }
    headers['content-type'] = 'application/json';
    headers['content-length'] = length;
    if (request.headers['idempotency-key']) headers['idempotency-key'] = request.headers['idempotency-key'];
  }
  const backend = http.request({
    hostname: '127.0.0.1',
    port: 8090,
    path: request.url,
    method: request.method,
    headers,
    timeout: 6500,
  }, (result) => {
    const responseHeaders = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    if (result.headers['content-length']) responseHeaders['Content-Length'] = result.headers['content-length'];
    response.writeHead(result.statusCode, responseHeaders);
    result.on('error', () => response.destroy());
    result.pipe(response);
  });
  backend.on('timeout', () => backend.destroy());
  backend.on('error', () => {
    if (!response.headersSent) json(response, 502, { status: 'error', code: 'ATTENDANCE_UNAVAILABLE' });
    else response.destroy();
  });
  response.on('close', () => backend.destroy());
  request.pipe(backend);
}

function getJson(client, port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const request = client.get({ host, port, path, timeout: 2200, ...options }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`port ${port} returned HTTP ${response.statusCode}`));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4096) request.destroy(new Error(`oversized response on port ${port}`));
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error(`timeout on port ${port}`)));
    request.on('error', reject);
  });
}

async function check() {
  const nonce = randomBytes(16).toString('hex');
  const value = await getJson(http, clockPort, `/clock/${nonce}`);
  if (!Number.isInteger(value.utc) || Math.abs(Date.now() / 1000 - value.utc) > 10 ||
      typeof value.mac !== 'string' || !/^[a-f0-9]{64}$/.test(value.mac) ||
      !timingSafeEqual(Buffer.from(value.mac, 'hex'), Buffer.from(sign(nonce, value.utc), 'hex'))) {
    throw new Error('Clock response does not match the saved terminal credential');
  }
  const current = await getJson(https, apiPort, '/api/device/v1/session/current', {
    ca: read('ca.pem'),
    headers: { Authorization: `Bearer ${token}` },
  });
  if (current.status !== 'ok') throw new Error('The saved terminal credential could not read room state');
  console.log(`Signed clock and authenticated HTTPS room state verified on ${host}.`);
}

try {
  if (mode === 'check') {
    await check();
  } else {
    const limits = { requestTimeout: 10000, headersTimeout: 5000 };
    const services = [
      [http.createServer(limits, serveClock), clockPort],
      [https.createServer({ ...limits, key: read('server-key.pem'), cert: read('server.pem') }, serveDevice), apiPort],
    ];
    await Promise.all(services.map(([server, port]) => new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(port, host, resolve);
    })));
    console.log(`Attendance HTTPS on ${host}:${apiPort} and signed clock on ${host}:${clockPort}.`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

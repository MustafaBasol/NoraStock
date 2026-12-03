// One HTTPS request to the private proxy: node tls-probe.mjs --ca F [--cert F --key F] [--path /x] [--method GET] [--body JSON] [--port 18443]
// SNI + hostname verification use stock.noramedi.internal while connecting to 127.0.0.1 (same effect as curl --resolve).
// Prints exactly one line: "status=<code> body=<first 80 chars>" or "error=<code>". Never prints key material.
import https from 'node:https';
import { readFileSync } from 'node:fs';

const a = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith('--') ? [...acc, [v.slice(2), all[i + 1]]] : acc), []));
const host = 'stock.noramedi.internal';
const req = https.request(
  {
    host: '127.0.0.1', port: Number(a.port ?? 18443), servername: host, path: a.path ?? '/', method: a.method ?? 'GET',
    headers: { Host: host, ...(a.method === 'POST' ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(a.body ?? '{}') } : {}) },
    ca: readFileSync(a.ca), ...(a.cert ? { cert: readFileSync(a.cert), key: readFileSync(a.key) } : {}),
    timeout: 8000, agent: false,
  },
  (res) => {
    let b = '';
    res.on('data', (c) => { b += c; });
    res.on('end', () => console.log(`status=${res.statusCode} body=${b.replace(/\s+/g, ' ').slice(0, 80)}`));
  },
);
req.on('error', (e) => console.log(`error=${e.code ?? e.message}`));
req.on('timeout', () => { console.log('error=TIMEOUT'); req.destroy(); });
if (a.method === 'POST') req.write(a.body ?? '{}');
req.end();

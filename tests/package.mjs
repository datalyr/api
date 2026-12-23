// Checks the installed package the way a customer uses it: import and require, a real server
// and a real fetch. Plain JavaScript, so it runs on every Node version `engines` promises.
// CI copies it into a project that installed the packed package (see ci.yml).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import Default, { Datalyr } from '@datalyr/api';

const required = createRequire(import.meta.url)('@datalyr/api');
assert.equal(Default, Datalyr, 'import: the default export is the class');
assert.equal(required.default, required.Datalyr, 'require: the default export is the class');

// What npm ships: the build, its types, the README and the licence. Nothing else.
const root = new URL('./node_modules/@datalyr/api/', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
assert.deepEqual(readdirSync(root).sort(), ['LICENSE', 'README.md', 'dist', 'package.json']);
assert.deepEqual(readdirSync(new URL('dist/', root)).sort(), ['index.d.mts', 'index.d.ts', 'index.js', 'index.mjs']);
assert.equal(pkg.license, 'MIT');
assert.deepEqual(pkg.dependencies ?? {}, {}, 'no runtime dependencies');
const size = readFileSync(new URL('dist/index.mjs', root)).length;
assert.ok(size < 60_000, `dist/index.mjs is ${size} bytes; look at what made it grow before raising this limit`);

const received = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    received.push({ key: req.headers['x-api-key'], ...JSON.parse(body) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"success":true}');
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const host = `http://127.0.0.1:${server.address().port}/track`;

for (const [how, Client] of [['import', Datalyr], ['require', required.Datalyr]]) {
  received.length = 0;
  const client = new Client({ apiKey: 'dk_test', host });
  await client.track({ event: 'signup', userId: 'user_1' });
  await client.trackPurchase('user_1', { value: 49, currency: 'usd' }, { eventId: 'order_1', ip: '8.8.8.8', userAgent: 'test' });
  assert.deepEqual(await client.close(), { unsent: 0 }, `${how}: close() sent everything`);
  assert.deepEqual(received.map((e) => e.event).sort(), ['purchase', 'signup'], `${how}: both events arrived`);
  const purchase = received.find((e) => e.event === 'purchase');
  assert.equal(purchase.key, 'dk_test');
  assert.equal(purchase.eventId, 'order_1');
  assert.equal(purchase.properties.value, 49);
  assert.equal(purchase.properties.currency, 'USD');
}
server.close();
console.log(`PASS  @datalyr/api works with import and require on Node ${process.version}`);

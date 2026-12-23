// Checks the installed package the way a customer uses it: import and require, a real server
// and a real fetch. Plain JavaScript, so it runs on every Node version `engines` promises.
// CI copies it into a project that installed the packed package (see ci.yml).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import Default, { Datalyr } from '@datalyr/api';

const required = createRequire(import.meta.url)('@datalyr/api');
assert.equal(Default, Datalyr, 'import: the default export is the class');
assert.equal(required.default, required.Datalyr, 'require: the default export is the class');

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
  await client.trackPurchase('user_1', { value: 49, currency: 'usd' }, { eventId: 'order_1' });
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

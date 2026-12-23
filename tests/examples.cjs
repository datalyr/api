// Runs examples/stripe-webhook.js against stand-ins for express, stripe and fetch, and checks
// what it would send: money only for a payment that went through, in the right unit.
// Needs the built SDK. Run with: npm run build && node tests/examples.cjs
const Module = require('node:module');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log('PASS  ' + msg);
  else { failures++; console.error('FAIL  ' + msg); }
}

let handler;
const express = () => ({ use() {}, get() {}, post(_path, ...fns) { handler = fns.at(-1); }, listen: () => ({ close() {} }) });
express.raw = express.json = () => () => {};
const stripe = () => ({ webhooks: { constructEvent: (body) => body } });
const load = Module._load;
Module._load = function (name, ...rest) {
  if (name === 'express') return express;
  if (name === 'stripe') return stripe;
  return load.call(this, name, ...rest);
};

const sent = [];
globalThis.fetch = async (_url, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true, status: 200 }; };
process.env.DATALYR_API_KEY = 'dk_test_not_a_real_key';
require('../examples/stripe-webhook.js');

// What the server reads as money.
const money = (e) => e.properties.value ?? e.properties.revenue ?? e.properties.amount;

async function main() {
  const checkout = { id: 'cs_1', metadata: { userId: 'user_1' }, payment_status: 'paid', amount_total: 1099, currency: 'usd', payment_intent: 'pi_1' };
  const price = { nickname: 'Pro', unit_amount: 4900, currency: 'usd', recurring: { interval: 'month' } };
  // The example has one client and beforeExit sends a client's queue once, so every case is
  // tracked first and the queue is sent at the end.
  const cases = {
    usd: ['checkout.session.completed', checkout],
    jpy: ['checkout.session.completed', { ...checkout, amount_total: 500, currency: 'jpy' }],
    unpaid: ['checkout.session.completed', { ...checkout, payment_status: 'unpaid' }],
    later: ['checkout.session.async_payment_succeeded', { ...checkout, amount_total: 2000 }],
    visitor: ['checkout.session.completed', { ...checkout, amount_total: 300, metadata: {}, client_reference_id: 'anon_web' }],
    failed: ['invoice.payment_failed', { id: 'in_1', amount_due: 4900, currency: 'usd', attempt_count: 1, parent: { subscription_details: { metadata: { userId: 'user_1' } } } }],
    started: ['customer.subscription.created', { id: 'sub_1', status: 'active', items: { data: [{ price }] } }],
  };
  for (const [name, [type, object]] of Object.entries(cases)) {
    await handler({ headers: {}, body: { id: 'evt_' + name, created: 1765000000, type, data: { object } } }, { json() {}, status: () => ({ send() {} }) });
  }
  process.emit('beforeExit', 0);
  await new Promise((r) => setTimeout(r, 100));
  const by = (name) => sent.find((e) => e.eventId === 'evt_' + name);

  assert(money(by('usd')) === 10.99 && by('usd').userId === 'user_1', 'STRIPE: 1099 usd is 10.99, for the signed-in user');
  assert(money(by('jpy')) === 500, `STRIPE: 500 jpy is 500, not 5 (got ${money(by('jpy'))})`);
  assert(!by('unpaid'), 'STRIPE: a checkout that is not paid yet sends no purchase');
  assert(!!by('later') && money(by('later')) === 20, 'STRIPE: the purchase is sent when the late payment arrives');
  assert(by('visitor').anonymousId === 'anon_web' && !by('visitor').userId, `STRIPE: a DATALYR visitor id is not sent as a userId (got ${by('visitor').userId})`);
  assert(money(by('failed')) === undefined, `STRIPE: a failed payment carries no money (got ${money(by('failed'))})`);
  assert(by('failed').userId === 'user_1', 'STRIPE: a failed payment belongs to the user of the subscription');
  assert(money(by('started')) === undefined, `STRIPE: a new subscription's price is not a payment (got ${money(by('started'))})`);

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('test harness threw:', e); process.exit(1); });

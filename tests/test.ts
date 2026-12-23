// Functional tests for the Node SDK. Mocks global fetch (no real network) and asserts
// the 1.2.4 fixes. Run with: node tests/test.ts  (Node 23+ strips types).
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Datalyr } from '../src/index.ts';

const realFetch = globalThis.fetch; // before any test replaces it

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { console.log('PASS  ' + msg); }
  else { failures++; console.error('FAIL  ' + msg); }
}

function mockFetch(into: any[]) {
  (globalThis as any).fetch = async (_url: string, opts: any) => {
    into.push(JSON.parse(opts.body));
    return { ok: true, status: 200, statusText: 'OK', text: async () => '', json: async () => ({}) };
  };
}

async function main() {
  // ---- W12a: ONE shared beforeExit listener, not one per instance; removed on close() ----
  // Runs first, before any other test creates a client, so the counts start clean.
  {
    const before = process.listenerCount('beforeExit');
    const clients = Array.from({ length: 20 }, () => new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 }));
    const during = process.listenerCount('beforeExit');
    assert(during - before <= 1, `W12a: 20 clients add at most ONE beforeExit listener (added ${during - before})`);
    for (const c of clients) await c.close();
    assert(process.listenerCount('beforeExit') === before,
      `W12a: the listener is removed once the last client closes (have ${process.listenerCount('beforeExit')}, started with ${before})`);

    // the shared listener still flushes every live client's queue on beforeExit
    const sentX: any[] = [];
    mockFetch(sentX);
    const x1 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
    const x2 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
    await x1.track({ userId: 'u', event: 'exit_1' });
    await x2.track({ userId: 'u', event: 'exit_2' });
    process.emit('beforeExit', 0);
    await new Promise((r) => setTimeout(r, 50));
    assert(sentX.some((e) => e.event === 'exit_1') && sentX.some((e) => e.event === 'exit_2'),
      'W12a: beforeExit flushes the queue of every live client');
    assert(process.listenerCount('beforeExit') === before,
      'W12a: after the exit flush the shared listener is gone (each client flushes once, like process.once)');
    await x1.close(); await x2.close();
  }

  // ---- W12b: the key-prefix warning accepts sk_ (server key) as well as dk_ ----
  {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: any[]) => { warns.push(args.map(String).join(' ')); };
    try {
      const k1 = new Datalyr({ apiKey: 'sk_test', flushAt: 100, flushInterval: 3_600_000 });
      const k2 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
      assert(!warns.some((w) => w.includes('should start with')), 'W12b: sk_ and dk_ keys do not trigger the key-prefix warning');
      const k3 = new Datalyr({ apiKey: 'xx_test', flushAt: 100, flushInterval: 3_600_000 });
      assert(warns.some((w) => w.includes('should start with')), 'W12b: any other prefix still warns');
      await k1.close(); await k2.close(); await k3.close();
    } finally {
      console.warn = origWarn;
    }
  }

  // ---- NODE-6: distinct users get DISTINCT anonymous ids (no shared/merged identity) ----
  const sent: any[] = [];
  mockFetch(sent);
  const dl = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });

  await dl.track({ userId: 'userA', event: 'a' });
  await dl.track({ userId: 'userB', event: 'b' });
  await dl.track({ anonymousId: 'anon_provided_xyz', event: 'c' });
  await dl.track({ event: 'anon_only_1' });   // no userId, no anonymousId → fresh anon (+ one-time warn)
  await dl.track({ event: 'anon_only_2' });
  await dl.identify('userX', { email: 'x@y.com' }, 'anon_for_x');
  await dl.flush();

  const byEvent = (n: string) => sent.find((e) => e.event === n);
  assert(sent.length === 6, 'all 6 events sent on flush()');
  assert(!('anonymousId' in byEvent('a')) && !('anonymousId' in byEvent('b')) &&
    byEvent('a').userId === 'userA' && byEvent('b').userId === 'userB',
    'NODE-6: two identified users share no id: each event carries only its own userId');
  assert(byEvent('c').anonymousId === 'anon_provided_xyz',
    'NODE-6: a caller-provided anonymousId is honored on track()');
  assert(byEvent('anon_only_1').anonymousId !== byEvent('anon_only_2').anonymousId,
    'NODE-6: two id-less anonymous calls get DISTINCT fresh anonymousIds (no cross-link)');
  assert(byEvent('$identify').anonymousId === 'anon_for_x',
    'NODE-6: identify() honors a caller-provided anonymousId');
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(byEvent('a').eventId),
    'NODE-13: eventId is a crypto.randomUUID (not the weak Math.random fallback)');
  await dl.close();

  // ---- NODE-1/2/3: close() actually DRAINS the queue ----
  const sent2: any[] = [];
  mockFetch(sent2);
  const dl2 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
  for (let i = 0; i < 5; i++) await dl2.track({ userId: 'u' + i, event: 'evt' + i });
  assert(sent2.length === 0, 'events sit queued (flushAt not reached), nothing sent yet');
  await dl2.close();
  assert(sent2.length === 5, 'NODE-1/2: close() drained all 5 queued events');

  // ---- NODE-1/4: close() drains even when the FIRST attempts fail (re-queue + retry) ----
  let calls = 0;
  const sent3: any[] = [];
  (globalThis as any).fetch = async (_url: string, opts: any) => {
    calls++;
    if (calls <= 2) return { ok: false, status: 503, statusText: 'Server Error', text: async () => 'down' };
    sent3.push(JSON.parse(opts.body));
    return { ok: true, status: 200, statusText: 'OK', text: async () => '' };
  };
  const dl3 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 1, closeTimeout: 10_000 });
  await dl3.track({ userId: 'u', event: 'survives' });
  await dl3.close();
  assert(sent3.some((e) => e.event === 'survives'),
    'NODE-1/4: close() keeps draining until the event lands despite early 503s');

  // ---- review H1: close() is bounded by closeTimeout even with a slow + failing endpoint ----
  (globalThis as any).fetch = async () => {
    await new Promise((r) => setTimeout(r, 300));
    return { ok: false, status: 503, statusText: 'down', text: async () => '' };
  };
  const dl4 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 3, closeTimeout: 1000 });
  await dl4.track({ userId: 'u', event: 'never_lands' });
  const t0 = Date.now();
  await dl4.close();
  const elapsed = Date.now() - t0;
  assert(elapsed < 2500,
    `review H1: close() bounded by closeTimeout (~1s) despite slow+failing endpoint — took ${elapsed}ms (was 5–12s+ before)`);

  // ---- alias() emits the camelCase keys the ingest $alias link builder actually reads ----
  const sentA: any[] = [];
  mockFetch(sentA);
  const dla = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
  await dla.alias('new_user', 'prev_anon');
  await dla.flush();
  const aliasEvt = sentA.find((e) => e.event === '$alias');
  assert(!!aliasEvt && aliasEvt.properties.previousId === 'prev_anon' && aliasEvt.properties.userId === 'new_user',
    'alias(): emits camelCase previousId/userId (the keys ingest reads to write the link)');
  await dla.close();

  // ---- review M3: retryLimit:0 is honored (not coerced to 3 by `|| 3`) ----
  let calls0 = 0;
  (globalThis as any).fetch = async () => { calls0++; return { ok: false, status: 503, statusText: 'x', text: async () => '' }; };
  const dl0 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 0, closeTimeout: 1000 });
  await dl0.track({ userId: 'u', event: 'e' });
  await dl0.flush();
  assert(calls0 === 1, `review M3: retryLimit:0 honored — 1 attempt, no retries (got ${calls0}; would be 4 if coerced to 3)`);
  await dl0.close();

  // ---- caller-supplied eventId is the wire event id (webhook idempotency) ----
  const sentE: any[] = [];
  mockFetch(sentE);
  const dle = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
  await dle.track({ userId: 'u1', event: 'purchase', eventId: 'evt_stripe_123' });
  await dle.track({ userId: 'u1', event: 'purchase', eventId: 'evt_stripe_123' }); // redelivery
  await dle.track({ userId: 'u1', event: 'no_id_given' });
  await dle.track({ userId: 'u1', event: 'bad_id_number', eventId: 42 as any });
  await dle.track({ userId: 'u1', event: 'bad_id_empty', eventId: '' as any });
  await dle.flush();
  const byEvt = (n: string) => sentE.filter((e) => e.event === n);
  assert(byEvt('purchase').length === 2 &&
    byEvt('purchase')[0].eventId === 'evt_stripe_123' && byEvt('purchase')[1].eventId === 'evt_stripe_123',
    'caller eventId used VERBATIM — a redelivery carries the SAME wire event id (server dedups)');
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  assert(uuidRe.test(byEvt('no_id_given')[0].eventId),
    'omitted eventId still gets a random UUID (behavior unchanged)');
  assert(uuidRe.test(byEvt('bad_id_number')[0].eventId) && uuidRe.test(byEvt('bad_id_empty')[0].eventId),
    'non-string/empty eventId is IGNORED (uuid fallback, no throw)');

  // ---- caller-supplied timestamp is honored (delayed webhook replays) ----
  const iso = '2026-07-01T12:34:56.000Z';
  await dle.track({ userId: 'u1', event: 'ts_iso', timestamp: iso });
  await dle.track({ userId: 'u1', event: 'ts_date', timestamp: new Date(iso) });
  await dle.track({ userId: 'u1', event: 'ts_epoch_seconds', timestamp: 1751373296 }); // Stripe event.created style
  await dle.track({ userId: 'u1', event: 'ts_epoch_ms', timestamp: 1751373296000 });
  await dle.track({ userId: 'u1', event: 'ts_invalid', timestamp: 'not a date' as any });
  await dle.flush();
  const one = (n: string) => sentE.find((e) => e.event === n);
  assert(one('ts_iso').timestamp === iso, 'ISO-string timestamp honored');
  assert(one('ts_date').timestamp === iso, 'Date timestamp honored');
  assert(one('ts_epoch_seconds').timestamp === new Date(1751373296 * 1000).toISOString(),
    'epoch-seconds timestamp (e.g. Stripe event.created) interpreted as seconds');
  assert(one('ts_epoch_ms').timestamp === new Date(1751373296000).toISOString(),
    'epoch-milliseconds timestamp honored');
  assert(Math.abs(Date.parse(one('ts_invalid').timestamp) - Date.now()) < 60_000,
    'invalid timestamp ignored — falls back to now (no throw)');
  await dle.close();

  // ---- invalid args warn-and-drop, NEVER throw (was ERR_UNHANDLED_REJECTION exit 1) ----
  const sent94: any[] = []; mockFetch(sent94);
  const drops94: string[] = [];
  const dl94 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, onDrop: (_e, r) => drops94.push(r) });
  let threw94 = false;
  try {
    await dl94.track({ event: '' } as any);   // empty event name (options form)
    await dl94.track(null, '');               // empty event name (legacy form)
    await dl94.identify('' as any);           // missing userId
    await dl94.alias('' as any);              // missing newUserId
    await dl94.group('u', '' as any);         // missing groupId
  } catch { threw94 = true; }
  assert(!threw94, 'invalid track/identify/alias/group never throw (no unhandled rejection)');
  assert(sent94.length === 0, 'invalid calls send nothing');
  assert(drops94.filter((r) => r === 'validation_error').length === 5,
    `each of the 5 invalid calls fires onDrop('validation_error') (got ${drops94.filter((r) => r === 'validation_error').length})`);
  await dl94.close();

  // ---- post-close track() drops + onDrop('closed'); close() is idempotent ----
  const sent93: any[] = []; mockFetch(sent93);
  const drops93: string[] = [];
  const dl93 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, onDrop: (_e, r) => drops93.push(r) });
  await dl93.track({ userId: 'u', event: 'before_close' });
  await dl93.close();
  await dl93.close(); // idempotent — must not throw or restart the drain
  await dl93.track({ userId: 'u', event: 'after_close' });
  assert(sent93.some((e) => e.event === 'before_close') && !sent93.some((e) => e.event === 'after_close'),
    'pre-close event delivered; post-close event dropped (not sent)');
  assert(drops93.includes('closed'), "post-close track() fires onDrop('closed')");

  // ---- final 401 → sent ONCE, immediate drop (counted as auth_refused) ----
  let calls401 = 0; const drops401: string[] = [];
  // Count only THIS test's event — an earlier bounded-close test (dl4) may still be running a
  // best-effort background flush against the shared global fetch; filtering keeps the count clean.
  (globalThis as any).fetch = async (_u: string, opts: any) => {
    if (JSON.parse(opts.body).event === 'bad_key') calls401++;
    return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => 'bad key' };
  };
  const dl401 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 3, closeTimeout: 2000, onDrop: (_e, r) => drops401.push(r) });
  await dl401.track({ userId: 'u', event: 'bad_key' });
  await dl401.flush();
  assert(calls401 === 1, `final 401 sent exactly ONCE — no retry, no requeue (got ${calls401}; retry would be 4)`);
  assert(drops401.length === 1 && drops401[0] === 'auth_refused', `401 fires onDrop('auth_refused') (got ${JSON.stringify(drops401)})`);
  await dl401.close();
  assert(calls401 === 1, `401 event not re-queued across close() either — still ${calls401} POST`);

  // ---- 429 is TRANSIENT (retried like 5xx), NOT permanent ----
  let calls429 = 0;
  (globalThis as any).fetch = async (_u: string, opts: any) => {
    if (JSON.parse(opts.body).event === 'rate_limited') calls429++; // ignore stray background-flush calls
    return { ok: false, status: 429, statusText: 'Too Many', text: async () => '' };
  };
  const dl429 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 1, closeTimeout: 1000 });
  await dl429.track({ userId: 'u', event: 'rate_limited' });
  await dl429.flush();
  assert(calls429 === 2, `429 retried (retryLimit 1 → 2 attempts); permanent would stop at 1 (got ${calls429})`);
  await dl429.close();

  // ---- TR-25: await flush() drains events enqueued DURING an in-flight flush ----
  const sent25: any[] = [];
  let n25 = 0, releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>((res) => { releaseFirst = res; });
  (globalThis as any).fetch = async (_url: string, opts: any) => {
    n25++;
    if (n25 === 1) await firstGate; // hold the first send open so e2 enqueues mid-flush
    sent25.push(JSON.parse(opts.body));
    return { ok: true, status: 200, statusText: 'OK', text: async () => '', json: async () => ({}) };
  };
  const dl25 = new Datalyr({ apiKey: 'dk_test', flushAt: 1, flushInterval: 3_600_000 });
  void dl25.track({ userId: 'u', event: 'e1' }); // flushAt:1 → auto-flush; first send blocks on the gate
  void dl25.track({ userId: 'u', event: 'e2' }); // enqueued WHILE e1's flush is in flight
  const flush25 = dl25.flush();                   // must await the whole drain, not the e1-only snapshot
  releaseFirst();                                 // let e1 land; drain must then pick up e2
  await flush25;
  assert(sent25.some((e) => e.event === 'e1') && sent25.some((e) => e.event === 'e2'),
    'TR-25: await flush() delivers BOTH e1 and an event enqueued during the in-flight flush');
  await dl25.close();

  // ---- queue overflow fires onDrop('queue_overflow') ----
  const dropsOv: string[] = [];
  (globalThis as any).fetch = () => new Promise(() => {}); // hang: first auto-flush never completes → queue refills past cap
  const dlOv = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, maxQueueSize: 100, timeout: 1000, onDrop: (_e, r) => dropsOv.push(r) });
  for (let i = 0; i < 260; i++) void dlOv.track({ userId: 'u', event: 'e' + i });
  assert(dropsOv.filter((r) => r === 'queue_overflow').length > 0,
    `enqueuing past maxQueueSize while a flush is stuck fires onDrop('queue_overflow') (got ${dropsOv.filter((r) => r === 'queue_overflow').length})`);
  // (dlOv left un-closed on purpose — its sends hang; process.exit at suite end reaps it.)

  // ---- B-4: over-long eventId is hash-collapsed — deterministic, ≤256, still dedups ----
  const sentB4: any[] = []; mockFetch(sentB4);
  const dlB4 = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
  const longId = 'x'.repeat(5000);
  const longId2 = 'y'.repeat(5000);
  await dlB4.track({ userId: 'u', event: 'long_a', eventId: longId });
  await dlB4.track({ userId: 'u', event: 'long_a_again', eventId: longId }); // same long id (redelivery)
  await dlB4.track({ userId: 'u', event: 'long_b', eventId: longId2 });      // different long id
  await dlB4.flush();
  const wireA = sentB4.find((e) => e.event === 'long_a').eventId;
  const wireA2 = sentB4.find((e) => e.event === 'long_a_again').eventId;
  const wireB = sentB4.find((e) => e.event === 'long_b').eventId;
  assert(wireA.length <= 256, `B-4: over-long eventId clamped to ≤256 chars (got ${wireA.length})`);
  assert(wireA === wireA2, 'B-4: the SAME long eventId maps to the SAME wire id (redeliveries still dedup)');
  assert(wireA !== wireB, 'B-4: DIFFERENT long eventIds map to DIFFERENT wire ids (no collision)');
  await dlB4.close();

  // ---- trackPurchase validates a finite numeric value ----
  const sentTP: any[] = []; mockFetch(sentTP);
  const dropsTP: string[] = [];
  const dlTP = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, onDrop: (_e, r) => dropsTP.push(r) });
  await dlTP.trackPurchase('u', { value: 49.99, currency: 'usd' }, { eventId: 'order_1' });
  await dlTP.trackPurchase('u', { value: NaN as any });          // invalid → drop
  await dlTP.trackPurchase('u', { value: 'oops' as any });        // invalid → drop
  await dlTP.trackPurchase('u', {} as any);                       // missing value → drop
  await dlTP.flush();
  const purch = sentTP.filter((e) => e.event === 'purchase');
  assert(purch.length === 1 && purch[0].properties.value === 49.99 && purch[0].properties.currency === 'USD' && purch[0].eventId === 'order_1',
    'trackPurchase sends value+uppercased currency+eventId for a valid finite value');
  await dlTP.trackPurchase('u', { value: 10 }, { eventId: 'order_ext', externalIds: { stripe: 'cus_42' } });
  await dlTP.flush();
  const purchExt = sentTP.find((e) => e.eventId === 'order_ext');
  assert(!!purchExt && JSON.stringify(purchExt.externalIds) === JSON.stringify({ stripe: 'cus_42' }),
    `C8: trackPurchase() sends opts.externalIds on the envelope like track() (got ${JSON.stringify(purchExt && purchExt.externalIds)})`);
  assert(!('externalIds' in purch[0]), 'C8: trackPurchase() without externalIds sends no externalIds key');
  assert(dropsTP.filter((r) => r === 'validation_error').length === 3,
    `NaN/non-number/missing value each dropped (got ${dropsTP.filter((r) => r === 'validation_error').length})`);
  await dlTP.close();

  // ---- close() waits for a send an auto-flush already took (queue empty, POST in flight) ----
  (globalThis as any).fetch = async () => {
    await new Promise((r) => setTimeout(r, 500));
    return { ok: false, status: 400, statusText: 'Bad Request', text: async () => 'nope' };
  };
  const drops8: string[] = [];
  const dl8 = new Datalyr({ apiKey: 'dk_test', flushAt: 1, flushInterval: 3_600_000, onDrop: (_e, r) => drops8.push(r) });
  await dl8.track({ userId: 'u', event: 'in_flight' }); // flushAt:1 → auto-flush empties the queue
  const t8 = Date.now();
  await dl8.close();
  const el8 = Date.now() - t8;
  assert(el8 >= 400, `close() waits for the in-flight send (resolved after ${el8}ms, send takes 500ms)`);
  assert(drops8.length === 1 && drops8[0] === 'permanent_client_error',
    `onDrop('permanent_client_error') fires BEFORE close() resolves (got ${JSON.stringify(drops8)})`);

  // ---- flush() also waits for an in-flight auto-flush instead of returning on an empty queue ----
  const sent8b: any[] = [];
  (globalThis as any).fetch = async (_url: string, opts: any) => {
    await new Promise((r) => setTimeout(r, 300));
    sent8b.push(JSON.parse(opts.body));
    return { ok: true, status: 200, statusText: 'OK', text: async () => '', json: async () => ({}) };
  };
  const dl8b = new Datalyr({ apiKey: 'dk_test', flushAt: 1, flushInterval: 3_600_000 });
  await dl8b.track({ userId: 'u', event: 'flushed_in_flight' });
  await dl8b.flush();
  assert(sent8b.some((e) => e.event === 'flushed_in_flight'),
    'await flush() resolves only after the auto-flushed event has been delivered');
  await dl8b.close();

  // ---- a send that fails transiently AFTER close() gave up reaches onDrop ----
  (globalThis as any).fetch = async () => {
    await new Promise((r) => setTimeout(r, 1500));
    return { ok: false, status: 503, statusText: 'down', text: async () => '' };
  };
  const drops8c: string[] = [];
  const dl8c = new Datalyr({ apiKey: 'dk_test', flushAt: 1, flushInterval: 3_600_000, retryLimit: 0, closeTimeout: 1000, onDrop: (_e, r) => drops8c.push(r) });
  await dl8c.track({ userId: 'u', event: 'late_503' });
  await dl8c.close(); // budget (1s) expires while the 1.5s send is still running
  assert(drops8c.length === 0, `nothing dropped yet when close() gives up mid-send (got ${JSON.stringify(drops8c)})`);
  await new Promise((r) => setTimeout(r, 1000)); // let the late 503 land
  assert(drops8c.length === 1 && drops8c[0] === 'close_timeout',
    `a late transient failure after close() fires onDrop('close_timeout') instead of stranding (got ${JSON.stringify(drops8c)})`);

  // ---- page(), group(), externalIds, context shape, SDK version ----
  {
    const sentW: any[] = [];
    const headersW: any[] = [];
    (globalThis as any).fetch = async (_url: string, opts: any) => {
      sentW.push(JSON.parse(opts.body));
      headersW.push(opts.headers);
      return { ok: true, status: 200, statusText: 'OK', text: async () => '', json: async () => ({}) };
    };
    const dlW = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
    await dlW.page('u_page', 'Pricing', { url: 'https://example.com/pricing', plan: 'pro' }, 'anon_page');
    await dlW.group('u_group', 'org_1', { name: 'Org One', seats: 5 });
    await dlW.page('u_page2', 'Checkout');
    await dlW.track({ userId: 'u_ext', event: 'ext_on', externalIds: { stripe: 'cus_123', crm: 'acct_9' } });
    await dlW.track({ userId: 'u_ext', event: 'ext_off' });
    await dlW.flush();
    const w = (n: string) => sentW.find((e) => e.event === n);

    const pv = w('$pageview');
    assert(!!pv && pv.userId === 'u_page' && pv.anonymousId === 'anon_page' && pv.properties.name === 'Pricing' &&
      pv.properties.url === 'https://example.com/pricing' && pv.properties.plan === 'pro',
      'page() sends $pageview with userId, anonymousId, name, the given url and extra properties');
    const pvNoUrl = sentW.find((e) => e.event === '$pageview' && e.userId === 'u_page2');
    assert(!!pvNoUrl && pvNoUrl.properties.name === 'Checkout' && !('url' in pvNoUrl.properties),
      `C7: page() without a url sends name only; name is NOT copied into properties.url (got ${JSON.stringify(pvNoUrl && pvNoUrl.properties)})`);

    const grp = w('$group');
    assert(!!grp && grp.userId === 'u_group' && grp.properties.groupId === 'org_1' &&
      grp.properties.name === 'Org One' && grp.properties.seats === 5,
      'group() sends $group with userId, groupId and the traits');

    assert(JSON.stringify(w('ext_on').externalIds) === JSON.stringify({ stripe: 'cus_123', crm: 'acct_9' }),
      'track() externalIds ride the envelope top-level, unchanged');
    assert(!('externalIds' in w('ext_off')), 'no externalIds key when none passed');

    const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    assert(JSON.stringify(w('ext_off').context) === JSON.stringify({ library: '@datalyr/api', version: pkgVersion, source: 'api', schema_version: 1 }),
      `context is exactly { library, version, source: 'api', schema_version: 1 } (got ${JSON.stringify(w('ext_off').context)})`);
    assert(w('ext_off').context.version === pkgVersion,
      `SDK_VERSION (${w('ext_off').context.version}) equals package.json version (${pkgVersion})`);
    assert(headersW[0]['User-Agent'] === `@datalyr/api/${pkgVersion}`, 'User-Agent carries the package.json version');
    await dlW.close();
  }

  // ---- One visitor per user id; the shopper's ip and user agent ----
  {
    const out: any[] = [];
    mockFetch(out);
    const c = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
    // The visitor the server stores: the anonymous id, else the user id.
    const visitor = (e: any) => e.anonymousId || e.userId;
    const send = async (...calls: Array<() => Promise<void>>) => {
      out.length = 0;
      for (const call of calls) await call();
      await c.flush();
      return [...out];
    };

    const one = await send(
      () => c.track({ userId: 'user_1', event: 'signup' }),
      () => c.track('user_1', 'legacy_form'),
      () => c.identify('user_1', { email: 'a@b.co' }),
      () => c.page('user_1', 'Pricing'),
      () => c.group('user_1', 'org_1'),
      () => c.alias('user_1', 'old_id'),
      () => c.trackPurchase('user_1', { value: 100 }),
      () => c.track({ userId: 'user_1', event: 'refund', properties: { value: 100 } }),
    );
    assert(one.length === 8 && one.every((e) => visitor(e) === 'user_1'),
      `VISITOR: every method with one userId belongs to one visitor (got ${JSON.stringify(one.map(visitor))})`);
    assert(one.every((e) => !('anonymousId' in e) && !('anonymous_id' in e.properties)),
      'VISITOR: no made-up anonymous id is sent next to a userId');

    const numeric = await send(() => c.track({ userId: 42 as any, event: 'x' }), () => c.track(42 as any, 'x'));
    assert(numeric.length === 2 && numeric.every((e) => e.userId === '42' && !('anonymousId' in e)),
      'VISITOR: a numeric userId is sent as text');

    // What JavaScript callers can pass by mistake: no throw, and never an event without any id.
    const odd = await send(...[Object.create(null), { toString() { throw new Error('no text'); } }, Symbol('x'), () => 'x', {}, Promise.resolve('user_1')]
      .map((id) => () => c.track({ userId: id as any, event: 'x' })));
    assert(odd.length === 6 && odd.every((e) => !('userId' in e) && /^anon_/.test(e.anonymousId)),
      `VISITOR: an id that has no text form is left out, and the event is sent (got ${JSON.stringify(odd.map((e) => [e.userId, e.anonymousId]))})`);
    const dbId = await send(() => c.track({ userId: { toString: () => '65f0c1', toJSON: () => '65f0c1' } as any, event: 'x' }));
    assert(dbId[0].userId === '65f0c1' && !('anonymousId' in dbId[0]), 'VISITOR: a database id object is sent as its text');

    const wins = await send(
      () => c.track({ userId: 'user_1', anonymousId: 'anon_web', event: 'x' }),
      () => c.identify('user_1', {}, 'anon_web'),
      () => c.alias('user_1', 'old_id', 'anon_web'),
      () => c.trackPurchase('user_1', { value: 1 }, { anonymousId: 'anon_web' }),
    );
    assert(wins.length === 4 && wins.every((e) => e.anonymousId === 'anon_web' && e.properties.anonymous_id === 'anon_web' && e.userId === 'user_1'),
      'VISITOR: an explicit anonymousId always wins');

    for (const shared of ['0', '[object Object]', 'null', 'NULL', ' guest ', 'undefined', 'anonymous', '-1', '', '   ', null, 0]) {
      const pair = await send(
        () => c.track({ userId: shared as any, event: 'x' }),
        () => c.track({ userId: shared as any, event: 'x' }),
      );
      assert(pair.length === 2 && pair.every((e) => !('userId' in e) && /^anon_[0-9a-f-]{36}$/.test(e.anonymousId)) && pair[0].anonymousId !== pair[1].anonymousId,
        `VISITOR: the shared id ${JSON.stringify(shared)} is not sent, and never becomes one visitor`);
    }

    const guest = await send(
      () => c.track('guest', 'x'), () => c.track(0 as any, 'x'), () => c.track(NaN as any, 'x'),
      () => c.track({ userId: NaN as any, event: 'x' }), () => c.track({ userId: 0 as any, event: 'x' }),
      () => c.identify('guest', { email: 'a@b.co' }), () => c.page('guest', 'Home'), () => c.group('guest', 'org_1'),
      () => c.trackPurchase('guest', { value: 1 }), () => c.trackPurchase(0 as any, { value: 1 }),
      () => c.track({ userId: 'guest', anonymousId: 'null', event: 'x' }),
    );
    assert(guest.length === 11 && guest.every((e) => !('userId' in e)) && new Set(guest.map((e) => e.anonymousId)).size === 11,
      `VISITOR: no method sends 0, NaN or a placeholder as a user id, and none is lost (got ${JSON.stringify(guest.map((e) => [e.userId, e.anonymousId]))})`);
    assert(!/"(guest|NaN|0|null)"/.test(JSON.stringify(guest)), 'VISITOR: a placeholder is nowhere in the event');

    const kept = await send(() => c.track({ userId: 'guest', anonymousId: 'anon_web', event: 'x' }), () => c.track({ userId: 'user_1', anonymousId: 'null', event: 'x' }));
    assert(kept[0].anonymousId === 'anon_web' && !('userId' in kept[0]) && kept[1].userId === 'user_1' && !('anonymousId' in kept[1]),
      'VISITOR: a real id next to a placeholder is kept');

    const aliases = await send(() => c.alias('guest', 'old_id'), () => c.alias('user_1', 'guest'), () => c.alias('user_1', 'guest', 'anon_web'));
    assert(aliases.length === 1 && aliases[0].userId === 'user_1' && aliases[0].properties.previousId === 'anon_web',
      'VISITOR: alias() never joins a placeholder to a person');

    const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
    const seen = await send(
      () => c.track({ userId: 'u', event: 'x', ip: '203.0.113.9', userAgent: UA }),
      () => c.identify('u', {}, undefined, { ip: '203.0.113.9', userAgent: UA }),
      () => c.page('u', 'Home', {}, undefined, { ip: '203.0.113.9', userAgent: UA }),
      () => c.trackPurchase('u', { value: 1 }, { ip: '::ffff:203.0.113.9', userAgent: UA }),
    );
    assert(seen.length === 4 && seen.every((e) => e.ip === '203.0.113.9' && e.context.userAgent === UA && e.context.library === '@datalyr/api' && e.context.source === 'api'),
      `CLIENT: ip and userAgent reach the wire on every method that takes them (got ${JSON.stringify(seen.map((e) => [e.ip, e.context]))})`);

    const bad = await send(
      ...['0', 'unknown', '203.0.113.9, 10.0.0.1', '', 7].map((ip) => () => c.track({ userId: 'u', event: 'x', ip: ip as any, userAgent: ' ' })),
      () => c.track({ userId: 'u', event: 'x', ip: '2001:db8::1' }),
    );
    assert(bad.slice(0, 5).every((e) => !('ip' in e) && !('userAgent' in e.context)) && bad[5].ip === '2001:db8::1',
      'CLIENT: a value that is not one IP address, and a blank user agent, are left out; IPv6 is kept');

    const local = ['127.0.0.1', '::1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.4', '169.254.169.254', '100.64.0.1',
      '0.0.0.0', '255.255.255.255', '224.0.0.1', '::', 'fd00::1', 'fe80::1', 'fe80::1%en0', 'ff02::1', '::ffff:10.0.0.5', '::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:0a00:0005'];
    const priv = await send(...local.map((ip) => () => c.track({ userId: 'u', event: 'x', ip })));
    assert(priv.length === local.length && priv.every((e) => !('ip' in e)),
      `CLIENT: loopback, private and reserved addresses are left out (got ${JSON.stringify(priv.map((e) => e.ip))})`);
    const pub = ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111'];
    const ok = await send(...pub.map((ip) => () => c.track({ userId: 'u', event: 'x', ip })));
    assert(ok.every((e, i) => e.ip === pub[i]), 'CLIENT: public addresses next to those ranges are kept');
    await c.close();
  }

  // ---- a fetch that throws is transient (onError, re-queued, sent on the next flush) ----
  {
    let failNet = true;
    const sentN: any[] = [];
    (globalThis as any).fetch = async (_url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      if (body.event !== 'net_fail') return { ok: true, status: 200, statusText: 'OK', text: async () => '' };
      if (failNet) throw new TypeError('fetch failed');
      sentN.push(body);
      return { ok: true, status: 200, statusText: 'OK', text: async () => '', json: async () => ({}) };
    };
    const errsN: Error[] = []; const dropsN: string[] = [];
    const dlN = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 0,
      onError: (_e, err) => errsN.push(err), onDrop: (_e, r) => dropsN.push(r) });
    await dlN.track({ userId: 'u', event: 'net_fail' });
    await dlN.flush();
    assert(errsN.length === 1 && errsN[0].message === 'fetch failed', `a throwing fetch reaches onError with its error (got ${errsN.map((e) => e.message)})`);
    assert(dropsN.length === 0 && sentN.length === 0, 'a throwing fetch does not drop the event');
    failNet = false;
    await new Promise((r) => setTimeout(r, 1100)); // a failed event waits out its backoff (first one at most 1 s)
    await dlN.flush();
    assert(sentN.length === 1, 'the event is re-queued and sent once the network recovers');
    await dlN.close();
  }

  // ---- Bad input: dropped at once with a reason, never thrown, never retried ----
  {
    const out: any[] = [];
    mockFetch(out);
    const drops: Array<[string, string]> = [];
    const errs: string[] = [];
    const c = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, closeTimeout: 2000,
      onDrop: (e, r) => { drops.push([e[0].event, r]); lost.push(e[0]); }, onError: (_e, err) => errs.push(err.message) });
    const circular: any = {}; circular.self = circular;
    const lost: any[] = [];
    const threw: string[] = [];
    const calls: Array<() => Promise<void>> = [
      () => c.track({ userId: 'u', event: 'bigint', properties: { id: BigInt(10) } }),
      () => c.track({ userId: 'u', event: 'circular', properties: circular }),
      () => c.trackPurchase('u', { value: 99, currency: 840 as any }, { eventId: 'order_9' }),
      () => c.trackPurchase('u', { value: 1, currency: {} as any }),
    ];
    for (const call of calls) await call().catch((e) => threw.push(e.message));
    assert(threw.length === 0, `BAD INPUT: no call rejects (got ${JSON.stringify(threw)})`);
    assert(JSON.stringify(drops) === JSON.stringify([['bigint', 'validation_error'], ['circular', 'validation_error'], ['purchase', 'validation_error'], ['purchase', 'validation_error']]),
      `BAD INPUT: each is dropped at once as validation_error (got ${JSON.stringify(drops)})`);
    assert(lost[2].eventId === 'order_9' && lost[2].properties.value === 99, 'BAD INPUT: onDrop gets the amount and event id of a dropped purchase');
    await c.track({ userId: 'u', event: 'good' });
    const t0 = Date.now();
    const r = await c.close();
    assert(r.unsent === 0 && Date.now() - t0 < 1000 && errs.length === 0 && out.length === 1 && out[0].event === 'good',
      `BAD INPUT: nothing is retried and close() is not held up (${Date.now() - t0} ms, ${JSON.stringify(r)}, errors ${JSON.stringify(errs)})`);
  }

  // ---- The event holds what was passed, even if the caller changes the object before the send ----
  {
    const out: any[] = [];
    mockFetch(out);
    const c = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000 });
    const cart = { items: ['a'] };
    await c.track({ userId: 'u', anonymousId: 'anon_web', event: 'cart', properties: cart });
    cart.items.push('b');
    await c.trackPurchase('u', { value: 5, currency: 'eur' });
    await c.close();
    assert(JSON.stringify(out[0].properties.items) === '["a"]', `SNAPSHOT: a later change to the object is not sent (got ${JSON.stringify(out[0].properties.items)})`);
    assert(out[0].properties.anonymous_id === 'anon_web' && out[0].anonymousId === 'anon_web', 'SNAPSHOT: properties.anonymous_id still matches anonymousId');
    assert(out[1].properties.currency === 'EUR', 'SNAPSHOT: a text currency is still sent in capitals');
  }

  // ---- a fetch that never answers is aborted after `timeout` ms ----
  {
    (globalThis as any).fetch = (_url: string, opts: any) => new Promise((_res, rej) => {
      opts.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const errsT: Error[] = [];
    const dlT = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 0, timeout: 1000, closeTimeout: 1000,
      onError: (_e, err) => errsT.push(err) });
    await dlT.track({ userId: 'u', event: 'hangs' });
    const tT = Date.now();
    await dlT.flush();
    const elT = Date.now() - tT;
    assert(errsT.length === 1 && errsT[0].name === 'AbortError', `a hung request is aborted and reaches onError (got ${errsT.map((e) => e.name)})`);
    assert(elT >= 900 && elT < 3000, `the abort fires at the configured timeout (~1000ms, took ${elT}ms)`);
    await dlT.close();
  }

  // ---- An answer whose body never ends is bounded by `timeout` too (a real server and a real fetch) ----
  {
    const server = createServer((req, res) => {
      if (req.method === 'GET') { res.end('ok'); return; }
      res.writeHead(500); res.write('{'); // headers, then silence
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    (globalThis as any).fetch = realFetch;
    // The first fetch of a process can be slow on a busy machine: keep that out of the timing.
    await (await realFetch(`http://127.0.0.1:${(server.address() as any).port}/`)).text();
    const errsB: string[] = [];
    const dlB = new Datalyr({ apiKey: 'dk_test', host: `http://127.0.0.1:${(server.address() as any).port}/track`,
      flushAt: 100, flushInterval: 3_600_000, retryLimit: 0, timeout: 3000, flushTimeout: 7000, closeTimeout: 1000,
      onError: (_e, err) => errsB.push(err.message) });
    await dlB.track({ userId: 'u', event: 'stalled_body' });
    const tB = Date.now();
    await dlB.flush();
    const elB = Date.now() - tB;
    const st = dlB.getStats();
    assert(elB >= 2900 && elB < 6500 && st.inFlight === 0 && st.queued === 1,
      `BODY: a stalled answer body is given up after \`timeout\` and the event is kept (${elB} ms, queued ${st.queued}, in flight ${st.inFlight})`);
    assert(errsB.length === 1 && errsB[0].startsWith('Server error: 500'), `BODY: the status still decides what happens (got ${JSON.stringify(errsB)})`);
    server.closeAllConnections();
    server.close();
    await dlB.close();
  }

  // ---- per-event warnings log once per instance (then only with debug); hooks still fire ----
  // Send-side drops (here a final 400) are reported by the flush summary: ONE line per flush
  // cycle, never one per event. Validation drops use warnOnce: one line per kind.
  {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: any[]) => { warns.push(args.map(String).join(' ')); };
    try {
      (globalThis as any).fetch = async () => ({ ok: false, status: 400, statusText: 'bad request', text: async () => '' });
      const drops3: string[] = [];
      const dl3w = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, retryLimit: 0, closeTimeout: 1000, onDrop: (_e, r) => drops3.push(r) });
      await dl3w.track({ userId: 'u', event: 'w3_a' });
      await dl3w.track({ userId: 'u', event: 'w3_b' });
      await dl3w.flush();
      const dropLines = warns.filter((w) => w.includes('dropped since the last report'));
      assert(drops3.filter((r) => r === 'permanent_client_error').length === 2,
        `both events still reach onDrop('permanent_client_error') (got ${drops3.filter((r) => r === 'permanent_client_error').length})`);
      assert(dropLines.length === 1 && dropLines[0].includes('permanent_client_error=2'),
        `two final-4xx drops in one flush log ONE summary line, not one per event (got ${JSON.stringify(dropLines)})`);

      warns.length = 0;
      await dl3w.identify('' as any); await dl3w.identify('' as any); await dl3w.identify('' as any);
      await dl3w.alias('' as any); await dl3w.alias('' as any);
      await dl3w.group('u', '' as any); await dl3w.group('u', '' as any);
      await dl3w.track({ event: '' } as any); await dl3w.track(null, '');
      await dl3w.trackPurchase('u', { value: NaN }); await dl3w.trackPurchase('u', { value: NaN });
      assert(warns.length === 5, `11 invalid calls of 5 kinds log 5 warnings, one per kind (got ${warns.length})`);
      assert(drops3.filter((r) => r === 'validation_error').length === 11,
        `every invalid call still reaches onDrop('validation_error') (got ${drops3.filter((r) => r === 'validation_error').length})`);
      await dl3w.close();

      warns.length = 0;
      const dl3d = new Datalyr({ apiKey: 'dk_test', flushAt: 100, flushInterval: 3_600_000, debug: true });
      await dl3d.identify('' as any); await dl3d.identify('' as any);
      assert(warns.filter((w) => w.includes('identify() requires')).length === 2,
        'with debug: true every occurrence is still logged');
      await dl3d.close();
    } finally {
      console.warn = origWarn;
    }
  }

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('test harness threw:', e); process.exit(1); });

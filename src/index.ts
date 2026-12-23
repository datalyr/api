import { randomUUID, createHash } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

/** Why an event was dropped, passed to the onDrop hook. */
export type DropReason =
  | 'validation_error'   // track/identify/alias/group called with invalid args
  | 'queue_overflow'     // queued + in flight reached maxQueueSize; oldest queued evicted
  | 'permanent_client_error' // a final 4xx other than 401/403 (400, 413, ...), dropped at once
  | 'auth_refused'       // 401/403: the key was refused (final; counted apart from other 4xx)
  | 'max_flush_attempts' // temporary failures lasted longer than maxRetryDuration (the name is kept for compatibility)
  | 'close_timeout'      // still queued when close()'s closeTimeout budget expired
  | 'closed';            // track() called after close()

export interface DatalyrConfig {
  apiKey: string;
  host?: string;
  flushAt?: number;
  flushInterval?: number;
  debug?: boolean;
  timeout?: number;
  retryLimit?: number;
  maxQueueSize?: number;
  /** How many requests may be open at once, one event each. Default 10; 1 to 100. Raise it,
   *  with maxQueueSize, for a server that tracks more than about 100 events a second. */
  maxConcurrentRequests?: number;
  /** Max ms close() will spend draining the queue before giving up. Default 30000.
   *  Must be >= worst-case retry time (the quick retries take up to ~7s for 3 retries),
   *  or close() drops events still mid-retry. */
  closeTimeout?: number;
  /** max ms an explicit `await flush()` waits for sends and their retries. Default
   *  30000. Events not delivered by then stay queued and are retried later; flush() resolves
   *  with `{ unsent }`. */
  flushTimeout?: number;
  /** how long (ms) an event that keeps failing with a temporary error (5xx, 503,
   *  429, 408, timeout, network error) is kept and retried before it is dropped with reason
   *  `max_flush_attempts`. Default 3600000 (1 hour); at most 24 hours. */
  maxRetryDuration?: number;
  /** called for every send failure (before any retry/requeue/drop decision), so you
   *  can log/alert on delivery problems. Never throws into the SDK — exceptions are swallowed. */
  onError?: (event: TrackEvent, error: Error) => void;
  /** called whenever event(s) are permanently dropped, with the reason. Covers ALL
   *  drop paths (overflow, permanent 4xx, max-attempts, post-close, validation). Never
   *  throws into the SDK — exceptions are swallowed. Use this to persist to your own DLQ. */
  onDrop?: (events: TrackEvent[], reason: DropReason) => void;
}

export interface TrackEvent {
  userId?: string;
  anonymousId?: string;
  eventId?: string;
  event: string;
  properties?: Record<string, any>;
  context?: Record<string, any>;
  timestamp?: string;
  externalIds?: Record<string, string>;
  ip?: string;
}

/** The shopper's own connection details, taken from the request your server received. */
export interface ClientInfo {
  /** The shopper's IP address (IPv4 or IPv6), never your server's or your proxy's. Anything
   *  that is not one public IP address is ignored. */
  ip?: string;
  /** The shopper's browser user agent: the `User-Agent` header of their request. */
  userAgent?: string;
}

export interface TrackOptions extends ClientInfo {
  /** Your own user id, the same one your site or app passes to `identify()`. With no
   *  `anonymousId`, every call with the same `userId` belongs to one visitor. A placeholder
   *  many people share ("guest", "0", "null") is not sent. */
  userId?: string;
  /** The visitor id from the browser or app. Always used when given. */
  anonymousId?: string;
  event: string;
  properties?: Record<string, any>;
  /** Idempotency key for this event. The ingest server de-duplicates on it (7-day window),
   *  so pass a stable id from your source system — e.g. the Stripe webhook `event.id` —
   *  and at-least-once webhook redeliveries won't double-count. Must be a non-empty
   *  string; anything else is ignored (a random UUID is generated, as when omitted). */
  eventId?: string;
  /** When the event actually happened. Accepts an ISO-8601 string, a Date, or a numeric
   *  epoch (milliseconds; values < 1e12 are interpreted as epoch SECONDS, e.g. Stripe's
   *  `event.created`). Defaults to now. Invalid values are ignored (defaults to now) —
   *  pass this on delayed webhook replays so the event lands on the right day. */
  timestamp?: string | Date | number;
  /** Identifiers from other systems: `{ namespace: id }`, e.g. `{ firebase: 'uid_42' }`.
   *  Never put another system's id in `userId` or `anonymousId`.
   *  From this SDK, `firebase` joins a user when the same value is bound to that user,
   *  and `klaviyo` joins after DATALYR's Klaviyo checks. Provider namespaces (`stripe`,
   *  `shopify`, `whop`, `revenuecat`, `superwall` and the other connected sources) and
   *  any other namespace are stored on the event but join no one: only the provider's
   *  own connection in DATALYR links its ids. */
  externalIds?: Record<string, string>;
}

/** what flush() and close() report. `unsent` = events queued or still in flight
 *  when the call returned (for close(), these are the events it gave up on). */
export interface FlushResult {
  unsent: number;
}

/** delivery counters, read with `getStats()`. Counts are since construction. */
export interface DatalyrStats {
  /** Events waiting in memory, including those waiting out a backoff. */
  queued: number;
  /** Events taken by a send that has not settled yet. */
  inFlight: number;
  /** Every event dropped so far, all reasons. */
  dropped: number;
  droppedByReason: Record<DropReason, number>;
}

/** the revenue payload for trackPurchase(). `value` is required and must be a finite
 *  number (the server reads value ?? revenue ?? amount — value is the canonical field). */
export interface PurchaseProperties {
  value: number;
  currency?: string;
  [key: string]: any;
}

// Values that leak out of apps and templates in place of a real user id. Many people share
// them, so none is sent as a user id or visitor id: DATALYR would file every such person
// under one profile. The call is still sent, with a fresh anonymous id.
// The server ignores the same values. Compared trimmed and in lower case.
const SHARED_USER_IDS = new Set([
  '', 'null', 'undefined', 'nan', 'none', 'nil', '(null)', '(nil)',
  'unknown', 'anonymous', 'n/a', 'na', 'false', 'true', '0', '-1',
  'test', 'guest', 'user', 'email', 'admin', 'string',
  '{{user_id}}', '${user_id}',
  'default', 'anon', 'placeholder', 'user_id', 'userid', 'customer',
  'anonymous_user', 'unknown_user', 'default_user', 'demo', '{{userid}}', '<user_id>',
]);

/** True for a value on the list above, and for one that cannot be sent as an id at all: an
 *  object that has no text form (a promise without its `await`), a function or a symbol. An
 *  absent value is not one. */
function isSharedId(id: unknown): boolean {
  if (id == null) return false;
  if (typeof id === 'function' || typeof id === 'symbol') return true;
  try {
    const text = String(id).trim().toLowerCase();
    return SHARED_USER_IDS.has(text) || text.startsWith('[object ');
  } catch {
    return true;
  }
}

/** The id if it can stand for one person, else undefined. Database ids passed as numbers
 *  become text; 0 and NaN are no id, and are dropped before that conversion. */
function personalId(id: unknown): string | undefined {
  if (!id || isSharedId(id)) return undefined;
  return typeof id === 'number' || typeof id === 'bigint' ? String(id) : id as string;
}

// Addresses that are never a shopper's: this machine, private networks, carrier NAT,
// link-local, multicast and 240.0.0.0/4. Behind a proxy that is what a server sees.
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) NOT_PUBLIC.addSubnet(net, bits, 'ipv6');

/** One public IP address, or undefined. Node reports IPv4 clients of a dual-stack server as
 *  `::ffff:203.0.113.9`; that prefix is removed. */
function cleanIp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const ip = value.trim().replace(/^::ffff:(?=\d+\.)/i, '');
  const family = isIP(ip);
  // An IPv4 address still in IPv6 form (`::ffff:7f00:1`) is checked against the IPv4 list
  // too. An address with a zone (`fe80::1%en0`) only means something on one machine.
  if (!family || ip.includes('%') || NOT_PUBLIC.check(ip, family === 6 ? 'ipv6' : 'ipv4')) return undefined;
  return ip;
}

function cleanUserAgent(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// use node:crypto randomUUID unconditionally (GA since Node 14.17). The old
// global-`crypto` guard fell back to a weak Math.random id on Node <19, and eventId is
// the SERVER dedup key — a collision there is silent data loss.
function generateEventId(): string {
  return randomUUID();
}

// A FRESH anonymous id, generated PER CALL — never a shared instance value. This is the
// fix for a single long-lived server process tracking many distinct end-users
// must not stamp them all with one anonymous_id (which the ingest identity-resolution
// then cross-links into one merged identity, leaking traits across users).
function generateAnonymousId(): string {
  return 'anon_' + randomUUID();
}

const SDK_VERSION = '1.4.0'; // keep in sync with package.json

// Hard cap on drain passes per flush (a producer that keeps enqueuing during a drain must
// not keep one flush running forever).
const MAX_DRAIN_PASSES = 12;

// This many temporary failures in a row, with no answer that settles an event between them,
// and the server is down: from then on one request starts every DOWN_INTERVAL_MS until one
// gets through. Clients must not all press on a server that is trying to come back.
const DOWN_AFTER_FAILURES = 10;
const DOWN_INTERVAL_MS = 500;

// What the server's answers mean. 2xx = stored (or a duplicate of an id it already has).
// 400, 405, 413, 415 = this exact request can never succeed: final. 401/403 = a key a healthy lookup refused:
// final too, because the server answers 503 (not 401) when its own key check fails.
// 408, 429, every 5xx (503 + Retry-After is the server's "my own
// fault, send it again"), a timeout or a network error = temporary: keep the event and retry.
// Backoff between failed cycles for one event: 1s, 2s, 4s ... capped at 60s, jittered.
const MAX_CYCLE_BACKOFF_MS = 60_000;
// A Retry-After longer than this is not waited out inside one send's quick retries; the event
// goes back to the queue and is not sent again before the time the server named.
const MAX_INLINE_WAIT_MS = 10_000;
// Never wait longer than this for one Retry-After, whatever the server says.
const MAX_RETRY_AFTER_MS = 5 * 60_000;

const ALL_DROP_REASONS: DropReason[] = [
  'validation_error', 'queue_overflow', 'permanent_client_error', 'auth_refused', 'max_flush_attempts', 'close_timeout', 'closed',
];
// Reasons the periodic summary line reports. The others already log at the call
// (validation_error, closed) or in close()'s own line (close_timeout).
const SUMMARY_REASONS: DropReason[] = ['queue_overflow', 'permanent_client_error', 'auth_refused', 'max_flush_attempts'];

// Spread retries that a Retry-After would otherwise line up on the same instant.
function jitterUp(ms: number): number {
  return ms * (1 + Math.random() * 0.2);
}

/** Retry-After as milliseconds: delta-seconds or an HTTP date; undefined when absent or unreadable. */
function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  let ms: number;
  if (/^\d+$/.test(v)) {
    ms = Number(v) * 1000;
  } else {
    const at = Date.parse(v);
    if (!Number.isFinite(at)) return undefined;
    ms = at - Date.now();
  }
  return Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS);
}

/** A 4xx the server means as final (everything except 408 and 429). */
function isFinalStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

interface RetryState {
  firstFailedAt: number;
  failures: number;
  notBefore: number;
}

// cap the caller-supplied eventId. A longer one is hash-collapsed (deterministic, so
// redeliveries still dedup) below.
const MAX_EVENT_ID_LENGTH = 256;

export class Datalyr {
  private apiKey: string;
  private host: string;
  private debug: boolean;
  private queue: TrackEvent[] = [];
  private flushAt: number;
  private flushInterval: number;
  private timeout: number;
  private retryLimit: number;
  private maxQueueSize: number;
  private maxConcurrentRequests: number;
  // An event is in exactly one place: `queue`, `ready`, `retrying`, or in an open request.
  private ready: TrackEvent[] = [];      // taken by a drain, waiting for a free request
  private retrying = new Map<TrackEvent, { timer: NodeJS.Timeout; error: Error }>(); // waiting out a quick retry
  private openRequests = 0;
  private quickRetries = new WeakMap<TrackEvent, number>(); // quick retries used in this cycle
  private onSettled = new Map<TrackEvent, (progress: boolean) => void>(); // how a drain hears that its event is done for now
  private failuresInARow = 0;            // temporary failures since the server last settled an event
  private downSince = 0;                 // when failuresInARow reached DOWN_AFTER_FAILURES
  private nextRequestAt = 0;             // while the server is down: when the next request may start
  private downTimer?: NodeJS.Timeout;
  private closeTimeout: number;
  private flushTimeout: number;
  private maxRetryDuration: number;
  private timer?: NodeJS.Timeout;
  private isClosing: boolean = false;
  private closeFinished = false;         // close() has given up; a late transient failure is dropped, not re-queued
  private drains = new Set<Promise<void>>(); // running drains; flush() and close() wait for them
  private newSinceDrain = 0;             // events tracked since the last drain took the queue
  private closePromise?: Promise<FlushResult>;  // memoized so close() is idempotent under repeat/concurrent calls
  private warnedNoId = false;            // one-time warn for calls with neither userId nor anonymousId
  private warnedClosed = false;          // one-time loud error for track() after close()
  private warnedAuthFailure = false;     // one-time loud error for 401/403
  private warnedKinds = new Set<string>(); // warnings already logged once on this instance (see warnOnce)
  private retryState = new WeakMap<TrackEvent, RetryState>(); // per-event retry clock; WeakMap → no payload pollution
  private bodyOf = new WeakMap<TrackEvent, string>(); // the JSON to send, written once when the event is tracked
  private nextSeq = 0;                   // arrival order, so the cap always evicts the oldest
  private seqOf = new WeakMap<TrackEvent, number>();
  private droppedByReason: Record<DropReason, number> = Object.fromEntries(ALL_DROP_REASONS.map((r) => [r, 0])) as Record<DropReason, number>;
  private reportedByReason: Record<DropReason, number> = Object.fromEntries(ALL_DROP_REASONS.map((r) => [r, 0])) as Record<DropReason, number>;
  private exitFlushed = false;           // the process-exit flush already ran for this client (once, like the old process.once)
  // ONE process-level beforeExit listener shared by every live client. One listener per
  // instance made apps that build a client per request hit MaxListenersExceededWarning and
  // pinned every instance. A plain Set is enough: an unclosed client is already held by its
  // flush timer, and close() removes it here (and the listener when the last client closes).
  private static liveClients = new Set<Datalyr>();
  private static exitListener?: () => void;
  private onError?: (event: TrackEvent, error: Error) => void;
  private onDrop?: (events: TrackEvent[], reason: DropReason) => void;

  constructor(config: DatalyrConfig | string) {
    if (typeof config === 'string') config = { apiKey: config };
    this.apiKey = config.apiKey;
    this.host = config.host || 'https://ingest.datalyr.com/track';
    this.debug = config.debug || false;
    this.flushAt = config.flushAt || 20;
    this.flushInterval = config.flushInterval || 10000;
    this.timeout = config.timeout || 10000;
    this.retryLimit = config.retryLimit ?? 3;
    this.maxQueueSize = config.maxQueueSize || 1000;
    this.maxConcurrentRequests = config.maxConcurrentRequests || 10;
    this.closeTimeout = config.closeTimeout ?? 30000;
    this.flushTimeout = config.flushTimeout ?? 30000;
    this.maxRetryDuration = config.maxRetryDuration ?? 3_600_000;
    this.onError = typeof config.onError === 'function' ? config.onError : undefined;
    this.onDrop = typeof config.onDrop === 'function' ? config.onDrop : undefined;

    if (!this.apiKey) {
      throw new Error('Datalyr API key is required');
    }

    if (!this.apiKey.startsWith('dk_') && !this.apiKey.startsWith('sk_')) {
      console.warn('[Datalyr] API key should start with "dk_" or "sk_"');
    }

    // Validate config values
    if (this.flushAt < 1) this.flushAt = 1;
    if (this.flushAt > 100) this.flushAt = 100;
    if (this.timeout < 1000) this.timeout = 1000;
    if (this.timeout > 60000) this.timeout = 60000;
    if (this.maxQueueSize < 100) this.maxQueueSize = 100;
    if (this.maxQueueSize > 10000) this.maxQueueSize = 10000;
    if (!(this.maxConcurrentRequests >= 1)) this.maxConcurrentRequests = 1;
    if (this.maxConcurrentRequests > 100) this.maxConcurrentRequests = 100;
    // flushInterval was never validated — 0/negative/NaN makes setInterval
    // busy-loop. (The `|| 10000` above only catches 0/undefined, not negatives.)
    if (!(this.flushInterval >= 1000)) this.flushInterval = 10000;
    if (this.flushInterval > 3_600_000) this.flushInterval = 3_600_000;
    if (!(this.closeTimeout >= 1000)) this.closeTimeout = 30000;
    if (this.closeTimeout > 120_000) this.closeTimeout = 120_000;
    if (!(this.flushTimeout >= 1000)) this.flushTimeout = 30000;
    if (this.flushTimeout > 120_000) this.flushTimeout = 120_000;
    if (!(this.maxRetryDuration >= 60_000)) this.maxRetryDuration = this.maxRetryDuration < 60_000 ? 60_000 : 3_600_000;
    // At most 24 h, well inside the server's dedup window (7 days): a retry
    // after it could store twice an event whose earlier attempt the server did accept.
    if (this.maxRetryDuration > 86_400_000) this.maxRetryDuration = 86_400_000;
    // retryLimit: `?? 3` above preserves an explicit 0 (no retries); clamp negatives/NaN.
    if (!(this.retryLimit >= 0)) this.retryLimit = 3;
    if (this.retryLimit > 10) this.retryLimit = 10;

    // best-effort drain on process exit (short scripts/cron/serverless that
    // finish before flushAt would otherwise lose buffered events — the timer is unref'd
    // and track() doesn't await the network). Does NOT replace `await close()`.
    this.registerExitHook();

    // Start flush timer
    this.startFlushTimer();
  }

  private registerExitHook(): void {
    if (typeof process === 'undefined' || typeof process.on !== 'function') return;
    Datalyr.liveClients.add(this);
    if (!Datalyr.exitListener) {
      Datalyr.exitListener = () => Datalyr.flushAllOnExit();
      process.on('beforeExit', Datalyr.exitListener);
    }
  }

  // beforeExit lets the loop run async work; best-effort (use close() for guarantees). Each
  // client is flushed at most once here, as with the old per-instance process.once, so a
  // down endpoint cannot keep re-triggering beforeExit and hold the process open.
  private static flushAllOnExit(): void {
    for (const client of [...Datalyr.liveClients]) {
      if (client.exitFlushed) continue;
      client.exitFlushed = true;
      Datalyr.liveClients.delete(client);
      if (client.isClosing || client.queue.length === 0) continue;
      void client.drainAll(Date.now() + client.closeTimeout);
    }
    if (Datalyr.liveClients.size === 0) Datalyr.removeExitListener();
  }

  private unregisterExitHook(): void {
    Datalyr.liveClients.delete(this);
    if (Datalyr.liveClients.size === 0) Datalyr.removeExitListener();
  }

  private static removeExitListener(): void {
    if (!Datalyr.exitListener) return;
    try { process.removeListener('beforeExit', Datalyr.exitListener); } catch { /* noop */ }
    Datalyr.exitListener = undefined;
  }

  // fan a drop/error out to the caller's observability hook. A hook that throws must
  // never crash the SDK (the whole point is defensive delivery), so swallow its exceptions.
  private notifyDrop(events: TrackEvent[], reason: DropReason): void {
    this.droppedByReason[reason] += events.length; // every drop is counted, hook or not
    if (!this.onDrop) return;
    try { this.onDrop(events, reason); } catch { /* a hook must never break the SDK */ }
  }

  // Log a warning the first time each kind happens on this instance; repeats are logged
  // only with `debug: true`. Per-event warnings used to print on EVERY dropped event and
  // ignore `debug`, flooding logs under a bad integration or an outage. onDrop/onError
  // still fire for every event, so nothing is lost to callers who need the full count.
  private warnOnce(kind: string, message: string): void {
    if (this.warnedKinds.has(kind)) {
      if (this.debug) console.warn(message);
      return;
    }
    this.warnedKinds.add(kind);
    console.warn(message + ' (Logged once; set debug: true to log every occurrence.)');
  }

  private notifyError(event: TrackEvent, error: Error): void {
    if (!this.onError) return;
    try { this.onError(event, error); } catch { /* a hook must never break the SDK */ }
  }

  // Overloaded track method that accepts TrackOptions
  async track(options: TrackOptions): Promise<void>;
  async track(userId: string | null, event: string, properties?: any): Promise<void>;
  async track(userIdOrOptions: string | null | TrackOptions, event?: string, properties?: any): Promise<void> {
    // Handle both signatures
    let userId: string | undefined;
    let eventName: string;
    let eventProperties: any;
    let providedAnonymousId: string | undefined;
    let providedEventId: string | undefined;
    let providedTimestamp: string | Date | number | undefined;
    let providedExternalIds: Record<string, string> | undefined;
    let ip: string | undefined;
    let userAgent: string | undefined;

    if (typeof userIdOrOptions === 'object' && userIdOrOptions !== null) {
      // TrackOptions signature
      userId = userIdOrOptions.userId;
      eventName = userIdOrOptions.event;
      eventProperties = userIdOrOptions.properties || {};
      providedAnonymousId = userIdOrOptions.anonymousId;
      providedEventId = userIdOrOptions.eventId;
      providedTimestamp = userIdOrOptions.timestamp;
      providedExternalIds = userIdOrOptions.externalIds;
      ip = cleanIp(userIdOrOptions.ip);
      userAgent = cleanUserAgent(userIdOrOptions.userAgent);
    } else {
      // Legacy signature: (userId, event, properties)
      userId = userIdOrOptions || undefined;
      eventName = event!;
      eventProperties = properties || {};
    }

    // A placeholder names nobody: it is not sent, as a user id or as a visitor id.
    if ((userId && isSharedId(userId)) || (providedAnonymousId && isSharedId(providedAnonymousId))) {
      this.warnOnce('shared_id', '[Datalyr] a placeholder such as "guest" or "0" was passed as an id and was not sent. Leave userId out when the person is not signed in.');
    }
    userId = personalId(userId);
    providedAnonymousId = personalId(providedAnonymousId);

    // NEVER throw. An invalid event name from deep in caller business logic used to
    // throw out of this fire-and-forget promise → an ERR_UNHANDLED_REJECTION that crashed
    // the host process (exit 1). Warn, hand it to onDrop, and resolve.
    if (!eventName || typeof eventName !== 'string') {
      this.warnOnce('track_event_name', '[Datalyr] track() requires a non-empty string event name; event dropped.');
      this.notifyDrop([{ event: String(eventName ?? ''), userId } as TrackEvent], 'validation_error');
      return;
    }

    // close() is terminal. Post-close track() used to drop silently (debug-only). Emit
    // ONE loud, un-gated error so a mis-ordered shutdown (close() before the last track) is
    // visible in prod; every dropped event still reaches onDrop for programmatic handling.
    // For serverless, prefer `await flush()` per invocation and reserve close() for shutdown.
    if (this.isClosing) {
      if (!this.warnedClosed) {
        this.warnedClosed = true;
        console.error('[Datalyr] track() called after close() — event dropped. close() is terminal; use flush() per invocation (e.g. serverless) and close() only at shutdown.');
      }
      this.notifyDrop([{ event: eventName, userId } as TrackEvent], 'closed');
      return;
    }

    // The caller's anonymousId always wins. Without one, a call with a real userId carries
    // NO anonymous id: the server then uses the userId as the visitor, so the user's calls
    // stay together (a fresh id per call made every call a new visitor). Only a call that
    // names nobody gets a FRESH id — NEVER a shared instance value (that merged distinct
    // end-users tracked from one server process into a single identity). A call with
    // neither userId nor anonymousId can't be stitched to a user server-side; warn once so
    // the integrator passes an id.
    if (!userId && !providedAnonymousId && !this.warnedNoId) {
      this.warnedNoId = true;
      console.warn('[Datalyr] track() called with neither userId nor anonymousId. Pass one per end-user — anonymous server-side events can\'t be stitched across calls, and a shared id would merge users.');
    }
    const anonymousId = providedAnonymousId || (userId ? undefined : generateAnonymousId());

    // Include anonymous_id in properties for attribution
    const enrichedProperties = {
      ...eventProperties,
      ...(anonymousId ? { anonymous_id: anonymousId } : {})
    };

    const trackEvent: TrackEvent = {
      userId: userId || undefined,
      ...(anonymousId ? { anonymousId } : {}),
      ...(ip ? { ip } : {}),
      // Declared namespaces ride the envelope top-level; the server classifies them.
      ...(providedExternalIds && typeof providedExternalIds === 'object'
        ? { externalIds: providedExternalIds } : {}),
      // honor a caller-supplied eventId VERBATIM — it is the ingest server's dedup
      // key (7-day window), so webhook handlers can pass the source event id (e.g. Stripe
      // `event.id`) and at-least-once redeliveries no longer double-count revenue. A fresh
      // uuid per call (the old unconditional behavior) made every redelivery look new.
      eventId: this.resolveEventId(providedEventId),
      event: eventName,
      properties: enrichedProperties,
      context: {
        library: '@datalyr/api',
        version: SDK_VERSION,
        source: 'api',
        schema_version: 1, // versioned-envelope stamp
        ...(userAgent ? { userAgent } : {})
      },
      // honor a caller-supplied timestamp (ingest reads `event.timestamp || now`),
      // so delayed webhook replays land on the day the event happened, not the replay day.
      timestamp: this.resolveTimestamp(providedTimestamp)
    };

    // Write the JSON now, not at send time. A value JSON cannot hold (a BigInt, a circular
    // object) can never be sent: retrying it for maxRetryDuration kept
    // it in the queue and held close() for its whole budget. It also means the event holds
    // what the caller passed, even if they change the object afterwards.
    try {
      this.bodyOf.set(trackEvent, JSON.stringify(trackEvent));
    } catch (error: any) {
      this.warnOnce('track_not_json', `[Datalyr] track() got a value that cannot be sent as JSON; event dropped: ${error?.message}`);
      this.notifyDrop([trackEvent], 'validation_error');
      return;
    }

    this.enqueue(trackEvent);
  }

  async identify(userId: string, traits?: any, anonymousId?: string, client?: ClientInfo): Promise<void> {
    // warn-and-drop, never throw (see track()).
    if (!userId) {
      this.warnOnce('identify_user_id', '[Datalyr] identify() requires a userId; call dropped.');
      this.notifyDrop([{ event: '$identify' } as TrackEvent], 'validation_error');
      return;
    }
    // Route through the options form so a caller-provided anonymousId is honored.
    // Traits stay flat (not wrapped in $set) so the server reads them.
    return this.track({ userId, anonymousId, event: '$identify', properties: { ...traits }, ip: client?.ip, userAgent: client?.userAgent });
  }

  async alias(newUserId: string, previousId?: string, anonymousId?: string): Promise<void> {
    // warn-and-drop, never throw.
    // A placeholder on either side would join strangers to one person.
    if (!personalId(newUserId)) {
      this.warnOnce('alias_user_id', '[Datalyr] alias() requires a newUserId that names one person; call dropped.');
      this.notifyDrop([{ event: '$alias' } as TrackEvent], 'validation_error');
      return;
    }
    if (isSharedId(previousId) && !personalId(anonymousId)) {
      this.warnOnce('alias_previous_id', '[Datalyr] alias() got a placeholder such as "guest" as the previous id; call dropped.');
      this.notifyDrop([{ event: '$alias', userId: newUserId } as TrackEvent], 'validation_error');
      return;
    }
    newUserId = personalId(newUserId)!;
    const prev = personalId(previousId) || personalId(anonymousId) || generateAnonymousId();
    return this.track({
      userId: newUserId,
      anonymousId,
      event: '$alias',
      // Emit BOTH snake_case AND camelCase: the server links the two ids from
      // previousId / userId (camelCase); the snake_case keys are kept for older readers.
      properties: { new_user_id: newUserId, previous_id: prev, userId: newUserId, previousId: prev }
    });
  }

  async page(userId: string, name?: string, properties?: any, anonymousId?: string, client?: ClientInfo): Promise<void> {
    // `name` goes in properties.name only. It used to be copied into properties.url when no
    // url was passed, which recorded a page name (e.g. "Pricing") as the page URL. Pass
    // `properties.url` for the real URL.
    const props: Record<string, any> = { name, ...properties };
    return this.track({ userId: userId || undefined, anonymousId, event: '$pageview', properties: props, ip: client?.ip, userAgent: client?.userAgent });
  }

  /**
   * NOTE: `$group` currently has NO server-side semantics — the server does not
   * build account/group associations from it, so this records a plain event with the group
   * traits in properties and nothing more. Kept for API compatibility; don't rely on it for
   * B2B account rollups yet.
   */
  async group(userId: string, groupId: string, traits?: any, anonymousId?: string): Promise<void> {
    // warn-and-drop, never throw.
    if (!groupId) {
      this.warnOnce('group_id', '[Datalyr] group() requires a groupId; call dropped.');
      this.notifyDrop([{ event: '$group', userId } as TrackEvent], 'validation_error');
      return;
    }
    return this.track({ userId, anonymousId, event: '$group', properties: { groupId, ...traits } });
  }

  /**
   * purchase helper with a validated revenue amount. The server
   * reads `value ?? revenue ?? amount` (in that order) — `value` is the canonical field —
   * so this stamps `value` and (defensively) requires it to be a FINITE number. A NaN /
   * Infinity / non-number value would land as $0 or corrupt revenue rollups, so it is
   * warned-and-dropped rather than sent. `opts` forwards eventId (webhook idempotency),
   * timestamp (backdating), externalIds (see TrackEvent.externalIds), ip and userAgent
   * exactly like track(); each is sent only when passed.
   */
  async trackPurchase(
    userId: string | null,
    purchase: PurchaseProperties,
    opts?: {
      anonymousId?: string;
      eventId?: string;
      timestamp?: string | Date | number;
      /** Same as track()'s `externalIds` (see TrackEvent.externalIds for which namespaces join a user). */
      externalIds?: Record<string, string>;
    } & ClientInfo
  ): Promise<void> {
    const value = purchase?.value;
    // What onDrop gets, so the caller can still recover the sale.
    const dropped = (): TrackEvent => ({ event: 'purchase', userId: userId || undefined, anonymousId: opts?.anonymousId, eventId: opts?.eventId, properties: purchase });
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      this.warnOnce('purchase_value', '[Datalyr] trackPurchase() requires a finite numeric `value` (revenue amount); event dropped.');
      this.notifyDrop([dropped()], 'validation_error');
      return;
    }
    // A currency that is not text (840, an object) used to throw here, out of a call that is
    // often not awaited: an unhandled rejection, which ends the process.
    if (purchase.currency && typeof purchase.currency !== 'string') {
      this.warnOnce('purchase_currency', '[Datalyr] trackPurchase() requires `currency` to be text, such as "USD"; event dropped.');
      this.notifyDrop([dropped()], 'validation_error');
      return;
    }
    return this.track({
      userId: userId || undefined,
      anonymousId: opts?.anonymousId,
      event: 'purchase',
      eventId: opts?.eventId,
      timestamp: opts?.timestamp,
      externalIds: opts?.externalIds,
      ip: opts?.ip,
      userAgent: opts?.userAgent,
      properties: { ...purchase, value, currency: (purchase.currency || 'USD').toUpperCase() }
    });
  }

  // Caller-supplied idempotency key. Defensive by design — this SDK must never
  // crash the host — so anything that isn't a non-empty string is IGNORED (fresh uuid, same
  // as omitting it) with a debug warning, never a throw. An over-long id is
  // collapsed to a DETERMINISTIC sha256-based value so redeliveries of the same id still map
  // to the same key and dedup.
  private resolveEventId(provided: unknown): string {
    if (typeof provided === 'string' && provided.trim().length > 0) {
      if (provided.length > MAX_EVENT_ID_LENGTH) {
        // Keep a readable prefix for debugging, append a full sha256 (64 hex) so the result
        // is deterministic and unique per input, total 191 + 1 + 64 = 256 chars.
        const digest = createHash('sha256').update(provided).digest('hex');
        return provided.slice(0, MAX_EVENT_ID_LENGTH - 65) + '-' + digest;
      }
      return provided; // verbatim — must match exactly across redeliveries to dedup
    }
    if (provided !== undefined && provided !== null && this.debug) {
      console.warn('[Datalyr] Ignoring invalid eventId (must be a non-empty string); using a random UUID — redeliveries of this event will NOT be deduplicated.');
    }
    return generateEventId();
  }

  // caller-supplied event time, normalized to ISO-8601. Accepts ISO string, Date,
  // or numeric epoch. Numbers < 1e12 are treated as epoch SECONDS (webhook payloads like
  // Stripe's `event.created` are seconds; 1e12 ms is Sep 2001, so real ms timestamps are
  // always above it). Invalid input → now, with a debug warning — never a throw.
  private resolveTimestamp(provided: unknown): string {
    if (provided !== undefined && provided !== null) {
      let date: Date | undefined;
      if (provided instanceof Date) {
        date = provided;
      } else if (typeof provided === 'number' && Number.isFinite(provided)) {
        date = new Date(provided < 1e12 ? provided * 1000 : provided);
      } else if (typeof provided === 'string' && provided.trim().length > 0) {
        date = new Date(provided);
      }
      if (date && Number.isFinite(date.getTime())) {
        return date.toISOString();
      }
      if (this.debug) {
        console.warn('[Datalyr] Ignoring invalid timestamp (expected ISO string, Date, or epoch number); using current time.');
      }
    }
    return new Date().toISOString();
  }

  private enqueue(event: TrackEvent): void {
    // Memory cap: the events held never exceed maxQueueSize. The oldest one that has not been
    // tried in this cycle is evicted; when there is none, the new one is dropped.
    // Every eviction is counted (getStats()) and reported as ONE summary line per flush
    // cycle, never per event. each also reaches onDrop.
    this.seqOf.set(event, this.nextSeq++);
    if (this.pendingCount() >= this.maxQueueSize) {
      const dropped = this.takeOldest() ?? event;
      this.retryState.delete(dropped);
      this.notifyDrop([dropped], 'queue_overflow');
      this.settle(dropped, false);
      if (dropped === event) return;
    }

    this.queue.push(event);
    this.newSinceDrain++;

    if (this.debug) {
      console.log('[Datalyr] Event queued:', event.event);
    }

    // While a drain runs, count only new events: the queue then also holds events that wait
    // for a retry, and every track() would look through all of them.
    if ((this.drains.size > 0 ? this.newSinceDrain : this.queue.length) >= this.flushAt) {
      this.startDrain(); // not awaited: track() never waits for the network
    }
  }

  /**
   * Send what is queued and wait, up to `flushTimeout` (default 30 s), for those sends and
   * their quick retries. Resolves with `{ unsent }`: events still queued (for example waiting
   * out a backoff or a Retry-After) or still in flight. Those are kept and retried later; they
   * are not dropped. When anything is left unsent, one line says how many.
   */
  async flush(): Promise<FlushResult> {
    // Also waits for drains already running (an auto-flush may have taken the events), and a
    // drain loops, so events tracked meanwhile are sent too.
    await this.drainWithin(this.flushTimeout);
    this.reportDrops();
    const unsent = this.pendingCount();
    if (unsent > 0) {
      console.warn(`[Datalyr] flush(): ${unsent} event(s) not delivered yet; kept in memory and retried later.`);
    }
    return { unsent };
  }

  /** delivery counters. `dropped` and `droppedByReason` count since construction. */
  getStats(): DatalyrStats {
    const droppedByReason = { ...this.droppedByReason };
    const dropped = ALL_DROP_REASONS.reduce((n, r) => n + droppedByReason[r], 0);
    return { queued: this.queue.length, inFlight: this.inFlight(), dropped, droppedByReason };
  }

  private pendingCount(): number {
    return this.queue.length + this.inFlight();
  }

  private inFlight(): number {
    return this.ready.length + this.retrying.size + this.openRequests;
  }

  private takeOldest(): TrackEvent | undefined {
    if (this.queue.length === 0) return this.ready.shift();
    if (this.ready.length === 0) return this.queue.shift();
    return this.seqOf.get(this.queue[0])! < this.seqOf.get(this.ready[0])! ? this.queue.shift() : this.ready.shift();
  }

  private notBefore(event: TrackEvent): number {
    return this.retryState.get(event)?.notBefore ?? 0;
  }

  private hasReady(): boolean {
    const now = Date.now();
    return this.queue.some((e) => this.notBefore(e) <= now);
  }

  private earliestReadyAt(): number {
    let earliest = Infinity;
    for (const e of this.queue) earliest = Math.min(earliest, this.notBefore(e));
    return earliest;
  }

  // Start a drain for the events that may be sent now, next to any that still run: an event
  // waiting for its retry must not hold up the ones tracked after it. Each drain takes its
  // events out of the queue at once, so no event is in two.
  private startDrain(): void {
    if (this.closeFinished || !this.hasReady()) return;
    const drain: Promise<void> = this._drain().finally(() => { this.drains.delete(drain); });
    this.drains.add(drain);
  }

  // Start what is ready and wait for every running drain, but never longer than `ms`. A drain
  // still running when the bound expires keeps going in the background.
  private async drainWithin(ms: number): Promise<void> {
    this.startDrain();
    if (this.drains.size === 0) return;
    const budget = this.delay(ms);
    try {
      await Promise.race([this.drainsDone(), budget.promise]);
    } finally {
      budget.cancel();
    }
  }

  // One by one: Promise.all for each of a thousand flush() calls over a thousand drains would
  // take a million promises.
  private async drainsDone(): Promise<void> {
    for (const drain of [...this.drains]) if (this.drains.has(drain)) await drain;
  }

  // Until every event was tried, or the deadline. Events in backoff are not waited for.
  private async drainAll(deadline: number): Promise<void> {
    while (this.hasReady() && Date.now() < deadline) await this.drainWithin(deadline - Date.now());
  }

  // one line for the drops since the last report, never one per event.
  private reportDrops(): void {
    const parts: string[] = [];
    let total = 0;
    for (const r of SUMMARY_REASONS) {
      const n = this.droppedByReason[r] - this.reportedByReason[r];
      if (n > 0) { parts.push(`${r}=${n}`); total += n; }
      this.reportedByReason[r] = this.droppedByReason[r];
    }
    if (total === 0) return;
    const hint = this.droppedByReason.queue_overflow > 0
      ? ` Queue cap is ${this.maxQueueSize}: increase maxQueueSize, or flush() more often.`
      : '';
    console.warn(`[Datalyr] ${total} event(s) dropped since the last report (${parts.join(', ')}); getStats() has the totals.${hint}`);
  }

  // a single _flush pass snapshots the ready events, so events enqueued during the
  // pass would strand on `await flush()`. Loop passes until nothing is ready or a pass
  // SETTLES NOTHING (every event failed for now: a down endpoint). Progress is measured by
  // events delivered or refused for good, not queue length. A failed event waits out its backoff before it is
  // ready again, so this never hot-spins; the hard cap guarantees termination when a
  // producer keeps enqueuing during the drain.
  private async _drain(): Promise<void> {
    for (let pass = 0; this.hasReady() && pass < MAX_DRAIN_PASSES; pass++) {
      const settled = await this._flush();
      if (settled === 0) break;
    }
  }

  // Returns the number of events settled this pass (sent, or refused for good by the
  // server), so _drain can tell real progress from a fully-failing endpoint. A refused event
  // counts: the server is up, and the events queued behind it still have to go. A refused
  // KEY (401/403) does not: the same answer awaits every event behind it.
  private async _flush(): Promise<number> {
    // Take the events that are ready; leave those waiting out a backoff in the queue.
    const now = Date.now();
    const waiting: TrackEvent[] = [];
    const sends: Array<Promise<boolean>> = [];
    for (const e of this.queue) {
      if (this.notBefore(e) > now) { waiting.push(e); continue; }
      this.ready.push(e);
      sends.push(new Promise((resolve) => this.onSettled.set(e, resolve)));
    }
    this.queue = waiting;
    this.newSinceDrain = 0;

    if (this.debug) {
      console.log(`[Datalyr] Flushing ${sends.length} events`);
    }

    this.pump();
    const settled = await Promise.all(sends);
    return settled.filter(Boolean).length;
  }

  // Open a request for each ready event, one POST per event, up to maxConcurrentRequests at
  // once. Events used to go in groups of ten that waited for their slowest member, so one
  // event waiting for a retry held up all behind it.
  private pump(): void {
    while (this.ready.length > 0 && this.openRequests < this.maxConcurrentRequests) {
      if (this.isDown()) {
        const now = performance.now(); // not Date.now(): a clock that is set back must not stop the sends
        if (now < this.nextRequestAt) {
          this.downTimer ??= setTimeout(() => { this.downTimer = undefined; this.pump(); }, this.nextRequestAt - now);
          return;
        }
        this.nextRequestAt = now + DOWN_INTERVAL_MS;
      }
      this.openRequests++;
      void this.send(this.ready.shift()!);
    }
  }

  private isDown(): boolean {
    return this.failuresInARow >= DOWN_AFTER_FAILURES;
  }

  // The server has been down for as long as one event's quick retries take. A drain (and so
  // flush()) then stops waiting for it, and events go back to the queue.
  private isDownForLong(): boolean {
    return this.isDown() && performance.now() - this.downSince >= (Math.pow(2, this.retryLimit) - 1) * 1000;
  }

  private settle(event: TrackEvent, progress: boolean): void {
    this.quickRetries.delete(event);
    this.onSettled.get(event)?.(progress);
    this.onSettled.delete(event);
  }

  // One request for one event, and what its answer means. Never rejects.
  private async send(event: TrackEvent): Promise<void> {
    let error: any;
    try {
      await this.post(event);
    } catch (e: any) {
      error = e instanceof Error ? e : new Error(String(e));
    }
    this.openRequests--;

    if (!error) {
      this.failuresInARow = 0;
      this.retryState.delete(event);
      this.settle(event, true);
    } else if (error.permanent) {
      // A refused event is progress: the server is up. A refused key is not.
      this.failuresInARow = 0;
      this.handleFailure(event, error);
      this.settle(event, !error.auth);
    } else {
      if (++this.failuresInARow === DOWN_AFTER_FAILURES) this.downSince = performance.now();
      this.retryOrGiveUp(event, error);
      if (this.isDownForLong()) this.giveBack();
    }
    this.pump();
  }

  // Temporary failure (5xx / 408 / 429 / timeout / network): a few quick retries with backoff,
  // then back to the queue. A Retry-After too long to wait out here goes there at once.
  private retryOrGiveUp(event: TrackEvent, error: any): void {
    const used = this.quickRetries.get(event) ?? 0;
    const retryAfterMs: number | undefined = error.retryAfterMs;
    if (this.closeFinished || used >= this.retryLimit || this.isDownForLong() || (retryAfterMs !== undefined && retryAfterMs > MAX_INLINE_WAIT_MS)) {
      this.handleFailure(event, error);
      this.settle(event, false);
      return;
    }
    this.quickRetries.set(event, used + 1);
    if (this.debug) {
      console.log(`[Datalyr] Retrying event (attempt ${used + 1}/${this.retryLimit})`);
    }
    // full jitter so many SDK instances don't retry in lockstep against a
    // recovering server; never sooner than the server's Retry-After.
    const backoffMs = Math.min(Math.pow(2, used) * 1000, 10000) * (0.5 + Math.random() * 0.5); // Max 10s
    const timer = setTimeout(() => {
      this.retrying.delete(event);
      this.ready.push(event); // behind events not tried yet
      this.pump();
    }, Math.max(backoffMs, retryAfterMs === undefined ? 0 : jitterUp(retryAfterMs)));
    this.retrying.set(event, { timer, error });
  }

  // Everything that waits for a request goes back to the queue: those that failed with their
  // backoff, those not tried yet as they were.
  private giveBack(): void {
    const untried = this.ready;
    this.ready = [];
    for (const [event, { timer, error }] of this.retrying) {
      clearTimeout(timer);
      this.handleFailure(event, error);
      this.settle(event, false);
    }
    this.retrying.clear();
    if (untried.length === 0) return;
    this.queue = [...untried, ...this.queue].sort((a, b) => this.seqOf.get(a)! - this.seqOf.get(b)!);
    for (const event of untried) this.settle(event, false);
  }

  // keep or drop one event whose send (with its quick retries) failed. The event
  // object itself goes back to the queue, so every later attempt sends the SAME eventId.
  private handleFailure(event: TrackEvent, err: any): void {
    // every send failure reaches onError before any drop/requeue decision.
    this.notifyError(event, err instanceof Error ? err : new Error(String(err)));

    // A final 4xx (malformed, too large, wrong method, refused key) can never succeed: drop at once.
    if (err && err.permanent) {
      this.retryState.delete(event);
      if (err.auth) {
        // a wrong key black-holes everything; say so loudly, once.
        if (!this.warnedAuthFailure) {
          this.warnedAuthFailure = true;
          console.error(`[Datalyr] Authentication failing (HTTP ${err.status}) — check your API key ("dk_..."). Events are being dropped.`);
        }
        this.notifyDrop([event], 'auth_refused');
      } else {
        this.notifyDrop([event], 'permanent_client_error');
      }
      return;
    }

    // a send still running when close()'s budget expired is not in the queue, so
    // close() could not report it. Re-queueing would strand it on a closed client.
    if (this.closeFinished) {
      this.retryState.delete(event);
      this.notifyDrop([event], 'close_timeout');
      return;
    }

    const now = Date.now();
    const state = this.retryState.get(event) ?? { firstFailedAt: now, failures: 0, notBefore: 0 };
    state.failures++;

    if (now - state.firstFailedAt >= this.maxRetryDuration) {
      this.retryState.delete(event);
      this.notifyDrop([event], 'max_flush_attempts');
      return;
    }

    // Back off before this event is sent again: 1s, 2s, 4s ... 60s with jitter, and never
    // before the time a Retry-After named.
    const backoff = Math.min(1000 * Math.pow(2, state.failures - 1), MAX_CYCLE_BACKOFF_MS) * (0.5 + Math.random() * 0.5);
    const retryAfter = typeof err?.retryAfterMs === 'number' ? jitterUp(err.retryAfterMs) : 0;
    state.notBefore = now + Math.max(backoff, retryAfter);
    this.retryState.set(event, state);
    // Back in arrival order, so the oldest go first and the cap evicts the oldest. Its place
    // under the cap was never given away.
    const seq = this.seqOf.get(event) ?? -1;
    let at = this.queue.length;
    while (at > 0 && (this.seqOf.get(this.queue[at - 1]) ?? -1) > seq) at--;
    this.queue.splice(at, 0, event);
  }

  // Send one event. Rejects with what the answer means: `permanent` (never send it again),
  // `auth` (refused key), `retryAfterMs`.
  private async post(event: TrackEvent): Promise<void> {
    // The abort timer runs until the answer's body is read, not only until its headers
    // arrive: a server that sends headers and then stalls used to hold the send, and every
    // event behind it, for minutes. It is cleared however the send ends, so it never delays
    // process exit.
    let timeoutId: NodeJS.Timeout | undefined;
    try {
      const controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), this.timeout);

      const response = await fetch(this.host, {
        method: 'POST',
        headers: {
          'X-API-Key': this.apiKey,
          'Content-Type': 'application/json',
          'User-Agent': `@datalyr/api/${SDK_VERSION}`
        },
        body: this.bodyOf.get(event) ?? JSON.stringify(event),
        signal: controller.signal
      });

      if (!response.ok) {
        let errorText = '';
        try {
          errorText = await response.text();
        } catch {
          // Ignore body read errors
        }
        const status = response.status;
        let retryAfter: string | null | undefined;
        try { retryAfter = response.headers?.get?.('Retry-After'); } catch { retryAfter = undefined; }

        // A final 4xx: never retried.
        if (isFinalStatus(status)) {
          const err: any = new Error(`Client error: ${status} ${response.statusText} - ${errorText}`);
          err.status = status;
          err.permanent = true;
          err.auth = status === 401 || status === 403; // dropped as auth_refused
          throw err;
        }
        // 408 / 429 / 5xx: temporary.
        const err: any = new Error(`Server error: ${status} ${response.statusText} - ${errorText}`);
        err.status = status;
        err.retryAfterMs = parseRetryAfterMs(retryAfter);
        throw err;
      }

      if (this.debug) {
        // Only read response in debug mode
        try {
          const result = await response.json();
          console.log('[Datalyr] Event sent successfully:', result);
        } catch {
          console.log('[Datalyr] Event sent successfully');
        }
      }
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private startFlushTimer(): void {
    this.timer = setInterval(() => {
      if (!this.isClosing) {
        this.reportDrops();
        this.startDrain();
      }
    }, this.flushInterval);

    // Prevent timer from keeping process alive
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Generate a NEW anonymous id. there is no longer a shared process-wide anon
   * (that merged distinct users). Each call returns a fresh id — persist it in YOUR
   * per-user/session store and pass it back as `anonymousId` to stitch that user's
   * events. (Behavior change from <=1.2.3, which returned one shared id.)
   */
  getAnonymousId(): string {
    return generateAnonymousId();
  }

  // A cancelable delay. Returns the promise AND a cancel() that clears the underlying
  // timer, so a Promise.race that settles via the OTHER arm doesn't leave a live (non-unref'd)
  // timer holding the event loop open until it fires — the exact hang the 1.3.0 unref work
  // fixed and the close() race timer had reintroduced.
  private delay(ms: number): { promise: Promise<void>; cancel: () => void } {
    let timer: NodeJS.Timeout | undefined;
    const promise = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
    return { promise, cancel: () => { if (timer) clearTimeout(timer); } };
  }

  /**
   * Stop the timer and drain, waiting for sends, their retries and any backoff, up to
   * `closeTimeout`. Terminal and idempotent. Resolves with `{ unsent }`: the events it gave
   * up on (queued ones go to onDrop('close_timeout') now; ones still in flight are delivered
   * or reach onDrop when their send settles).
   */
  async close(): Promise<FlushResult> {
    // idempotent — repeat or concurrent close() calls share ONE drain and never
    // restart it (a second close() must not re-run the loop or double-remove the exit hook).
    if (this.closePromise) return this.closePromise;
    this.closePromise = this._close();
    return this.closePromise;
  }

  private async _close(): Promise<FlushResult> {
    this.isClosing = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    // Actually DRAIN the queue. The old close() flushed ONCE and raced a hard
    // 5s timeout — one flush isn't enough (it re-queues failures), a no-op flush won if one
    // was in flight, and 5s < worst-case retry (~7s) dropped mid-retry events. Loop flush()
    // (which now drains until the queue empties instead of no-op'ing) until the queue drains
    // or the configurable closeTimeout budget expires.
    //
    // Each flush() runs the FULL per-event retry chain (retryLimit × timeout
    // + backoff) before returning, which would overshoot closeTimeout by multiples and hang
    // on a slow/unresponsive endpoint. So race each flush against the REMAINING budget — a
    // real wall-clock bound. An in-flight flush whose budget expires keeps running in the
    // background (best-effort delivery; it has its own .catch), so close() never blocks past
    // its budget.
    //
    // the budget + pause timers are CANCELED when their race settles (this.delay), so
    // a won race never leaves a live timer pinning the event loop for up to closeTimeout ms
    // after close() resolved.
    //
    // also loop while a drain is in flight with an EMPTY queue (an auto-flush already
    // took the events), so close() waits for its sends — and
    // their onDrop/onError — instead of resolving at ~0ms.
    const start = Date.now();
    const deadline = start + this.closeTimeout;
    while ((this.queue.length > 0 || this.drains.size > 0) && Date.now() < deadline) {
      await this.drainWithin(deadline - Date.now());
      // events remain but none is ready (each is waiting out its backoff or a
      // Retry-After) and nothing is in flight: wait until the first is ready, bounded by the
      // deadline, instead of hot-looping or sending early.
      if (this.queue.length > 0 && this.drains.size === 0 && Date.now() < deadline) {
        const until = Math.max(this.earliestReadyAt(), Date.now() + 10);
        const pause = this.delay(Math.max(0, Math.min(until, deadline) - Date.now()));
        try {
          await pause.promise;
        } finally {
          pause.cancel();
        }
      }
    }

    // From here on nothing new is sent, not even when a hook calls flush(). Everything that has
    // no open request goes to onDrop, now.
    this.closeFinished = true;
    const unsent = this.pendingCount();
    const inFlight = this.inFlight();
    this.giveBack();

    // Stop pinning this client (+ its queue) from the shared beforeExit
    // listener; the listener itself goes when the last live client closes.
    this.unregisterExitHook();

    this.reportDrops();
    if (unsent > 0) {
      console.warn(`[Datalyr] close(): ${unsent} event(s) undelivered after ~${Date.now() - start}ms (budget ${this.closeTimeout}ms): ${unsent - inFlight} queued, ${inFlight} in flight.`);
    }
    if (this.queue.length > 0) {
      const undelivered = [...this.queue];
      this.queue = [];
      // hand the survivors to onDrop so callers can persist them (their durability is
      // now the caller's — close() has given up on them).
      this.notifyDrop(undelivered, 'close_timeout');
    }
    return { unsent };
  }
}

export default Datalyr;

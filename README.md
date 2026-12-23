<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png">
  <img alt="DATALYR Node SDK" src=".github/assets/banner-light.png">
</picture>

<p align="center">
  <a href="https://www.npmjs.com/package/@datalyr/api"><img alt="npm" src="https://img.shields.io/npm/v/@datalyr/api?color=EA580C&label=npm"></a>
  <a href="https://github.com/datalyr/api/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/datalyr/api/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-111111"></a>
  <a href="https://docs.datalyr.com/sdk-reference/node"><img alt="Docs" src="https://img.shields.io/badge/docs-docs.datalyr.com-666666"></a>
</p>

# DATALYR Node SDK

Send events and revenue from your server to DATALYR and see which channel, campaign and ad drove every conversion.

- **Server-side truth.** Signups, purchases and webhooks are recorded where they happen, so ad blockers cannot hide them.
- **One customer, every touch.** Server events join the same person your website and app track.
- **No double counting.** Pass a webhook's own event ID and redeliveries count once.
- **Safe in production.** The SDK never throws on a bad event, retries failed sends and drains its queue on shutdown.

## Install

The SDK needs Node 18 or later.

```bash
npm install @datalyr/api
```

Find your API key in DATALYR under **Settings → API**. On a server, use a secret key (`sk_`). The write key (`dk_`) works too.

## Quick start

```javascript
import { Datalyr } from '@datalyr/api';

const datalyr = new Datalyr({ apiKey: process.env.DATALYR_API_KEY });

// Track an action
await datalyr.track({
  event: 'signup_completed',
  userId: 'user_123',
  properties: { plan: 'pro' },
});

// Attach traits to your user
await datalyr.identify('user_123', { email: 'user@example.com' });

// Record a conversion with its value
await datalyr.trackPurchase('user_123', { value: 49.0, currency: 'USD' });

// Before the process exits, send all queued events
await datalyr.close();
```

Use the same `userId` your website or app passes to `identify()`. Calls with the same `userId` belong to one visitor. When the person is not signed in, leave `userId` out: placeholders such as `guest` or `0` are not sent. Never use one fixed `userId` for several people: DATALYR treats them as one person.

When a shopper's request triggers the event, pass their IP address and browser too. Ad platforms use them to match the sale:

```javascript
await datalyr.trackPurchase('user_123', { value: 49.0, currency: 'USD' }, {
  ip: req.ip,
  userAgent: req.headers['user-agent'],
});
```

Behind a proxy or load balancer, `req.ip` is the proxy's address until you tell your framework which proxy to trust. In Express, set `trust proxy` to match your setup:

```javascript
app.set('trust proxy', 1); // one proxy in front of your app
```

Do not use `true` unless your proxy overwrites `X-Forwarded-For`: a visitor could then send any address they like. Loopback and private addresses are left out of the event.

Do not pass them from a webhook: that request comes from the payment provider, not the shopper.

Keep the API key on your server. Do not put it in browser or app code.

## Check it works

1. Run the quick start with your API key.
2. In DATALYR, open **Events**.
3. Confirm that a `signup_completed` event arrives within 30 seconds.

If no event arrives, add `debug: true` to the constructor. Then read the process logs.

## Serverless functions

A serverless function can be paused as soon as it returns. Send the queue first, and keep the client open for the next call:

```javascript
export async function handler(request) {
  await datalyr.track({ event: 'report_created', userId: request.userId });
  await datalyr.flush();
}
```

## Set up with an AI agent

Your AI agent can install the SDK for you. Connect the agent to the DATALYR MCP server at `https://mcp.datalyr.com/mcp`. Then ask it to install server-side tracking. See [DATALYR MCP](https://docs.datalyr.com/datalyr-mcp).

## Documentation

- [Node SDK reference](https://docs.datalyr.com/sdk-reference/node): every method, option and event
- [Examples](examples/): Express, Stripe webhooks and a basic script
- [Changelog](CHANGELOG.md)
- Other SDKs: [Web](https://github.com/datalyr/web) · [React Native](https://github.com/datalyr/react-native) · [iOS (Swift)](https://github.com/datalyr/swift)

## Support

- Bugs and feature requests: [open an issue](https://github.com/datalyr/api/issues/new/choose)
- Security reports: see [SECURITY.md](SECURITY.md)
- Other questions: [datalyr.com](https://datalyr.com)

## License

MIT. See [LICENSE](LICENSE).

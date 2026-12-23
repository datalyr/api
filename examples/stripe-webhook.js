// Stripe webhook integration example for the DATALYR Node SDK (@datalyr/api)
//
// If you connect Stripe in DATALYR, you do not need this file: the connection records
// payments, renewals and refunds itself, and sending them from here too can count them twice.
// This file records payments made through Stripe Checkout only. It does not record renewals,
// refunds, the first charge after a free trial, or payments taken without Checkout.
//
// MONEY: DATALYR reads `value`, `revenue` or `amount` in the properties of any event from
// your server as money received. Use those names only for a payment that went through, or on
// a `refund` event, where the value is subtracted. A failed payment or a plan price goes
// under another name (`amount_due`, `plan_price`).
//
// IDEMPOTENT REDELIVERY: Stripe delivers webhooks at-least-once — the same event can
// arrive multiple times (retries, replays from the dashboard). Always pass the Stripe
// event id as `eventId`: DATALYR de-duplicates on it (7-day window), so a
// redelivered purchase is counted once instead of double-counting revenue.
// Also pass `timestamp: event.created` (epoch seconds) so delayed replays land on the
// day the event actually happened, not the day the retry arrived.
// Do not resend a payment event older than 7 days: it would count again.
//
// IDENTITY: `userId` is YOUR app's user id (the one your client-side identify() uses). Put it
// in `metadata.userId` of the Checkout Session and, for a subscription, also in
// `subscription_data.metadata.userId`: Stripe does not copy one to the other.
// Never put the Stripe customer id there. DATALYR links Stripe customers to users through
// its own Stripe connection; a `stripe` id sent from this SDK is stored on the event but
// does not link anyone. Keep it in properties if you want to see it on the event.
const express = require('express');
const { Datalyr } = require('@datalyr/api');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

// Stripe sends amounts in the smallest unit of the currency: 1099 is 10.99 USD, but 500 is
// 500 JPY. List: https://docs.stripe.com/currencies#zero-decimal
const ZERO_DECIMAL = ['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'vnd', 'vuv', 'xaf', 'xof', 'xpf'];
const THREE_DECIMAL = ['bhd', 'jod', 'kwd', 'omr', 'tnd'];
function fromStripeAmount(amount, currency) {
  if (amount == null) return undefined; // no fixed amount, for example a tiered price
  const code = String(currency).toLowerCase();
  if (ZERO_DECIMAL.includes(code)) return amount;
  return amount / (THREE_DECIMAL.includes(code) ? 1000 : 100);
}

const app = express();
const datalyr = new Datalyr({
  apiKey: process.env.DATALYR_API_KEY,
  // Observability: never lose a revenue event silently. onDrop fires whenever an event is
  // permanently dropped (bad key, overflow, close-timeout, …) — persist it to your own DLQ.
  onDrop: (events, reason) => console.error(`[datalyr] dropped ${events.length} event(s): ${reason}`),
});

// Stripe webhook endpoint
app.post('/webhooks/stripe',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

    let event;

    try {
      event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } catch (err) {
      console.error('Webhook signature verification failed:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Handle different event types
    switch (event.type) {
      // A bank transfer completes the checkout before the money arrives; Stripe then sends
      // the second event once it is paid.
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object;
        if (session.payment_status !== 'paid' || !session.amount_total) break; // nothing was paid

        // client_reference_id can hold a DATALYR visitor id (`anon_...`): that is an
        // anonymousId, never a userId.
        const reference = session.client_reference_id;
        const visitorId = reference?.startsWith('anon_') ? reference : undefined;

        // trackPurchase() stamps the canonical `value` field (the server reads the amount as
        // value ?? revenue ?? amount) and validates it's a finite number, so a bad amount is
        // dropped rather than counted as $0. eventId makes redeliveries idempotent (no
        // double-counted revenue); timestamp backdates delayed replays.
        await datalyr.trackPurchase(
          session.metadata?.userId || null,
          {
            value: fromStripeAmount(session.amount_total, session.currency),
            currency: session.currency,
            payment_intent_id: session.payment_intent || undefined,
            paymentStatus: session.payment_status,
            stripeSessionId: session.id,
            customerEmail: session.customer_details?.email
          },
          {
            anonymousId: visitorId,
            eventId: event.id,
            timestamp: event.created
          }
        );
        break;
      }

      case 'customer.subscription.created': {
        const subscription = event.data.object;
        const price = subscription.items.data[0].price;

        // Track subscription start
        await datalyr.track({
          userId: subscription.metadata?.userId,
          event: 'subscription_started',
          eventId: event.id,
          timestamp: event.created,
          properties: {
            plan: price.nickname,
            plan_price: fromStripeAmount(price.unit_amount, price.currency), // a price, not a payment
            interval: price.recurring.interval,
            stripeSubscriptionId: subscription.id,
            status: subscription.status
          }
        });

        // Update user traits (only when you know your own user id)
        if (subscription.metadata?.userId) {
          await datalyr.identify(
            subscription.metadata.userId,
            {
              subscriptionStatus: subscription.status,
              subscriptionPlan: price.nickname,
              stripeCustomerId: subscription.customer
            }
          );
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const canceledSub = event.data.object;

        // Track cancellation
        await datalyr.track({
          userId: canceledSub.metadata?.userId,
          event: 'subscription_canceled',
          eventId: event.id,
          timestamp: event.created,
          properties: {
            plan: canceledSub.items.data[0].price.nickname,
            cancelReason: canceledSub.cancellation_details?.reason,
            stripeSubscriptionId: canceledSub.id
          }
        });

        // Update user traits (only when you know your own user id)
        if (canceledSub.metadata?.userId) {
          await datalyr.identify(
            canceledSub.metadata.userId,
            {
              subscriptionStatus: 'canceled',
              subscriptionEndDate: new Date(canceledSub.ended_at * 1000).toISOString()
            }
          );
        }
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;

        // Track failed payment
        await datalyr.track({
          // Stripe copies the subscription's metadata here; older API versions had it one level up.
          userId: (invoice.parent?.subscription_details ?? invoice.subscription_details)?.metadata?.userId,
          event: 'payment_failed',
          eventId: event.id,
          timestamp: event.created,
          properties: {
            amount_due: fromStripeAmount(invoice.amount_due, invoice.currency), // not paid, so not `amount`
            currency: invoice.currency,
            attemptCount: invoice.attempt_count,
            stripeInvoiceId: invoice.id
          }
        });
        break;
      }

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    res.json({ received: true });
  }
);

// Start server
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`Stripe webhook server running on port ${PORT}`);
});

// Graceful shutdown. Hosting platforms and Docker send SIGTERM; Ctrl+C sends SIGINT.
async function shutdown() {
  console.log('Shutting down...');
  await new Promise((resolve) => server.close(resolve)); // let open requests finish
  await datalyr.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Express integration example for the DATALYR Node SDK (@datalyr/api)
const express = require('express');
const { Datalyr } = require('@datalyr/api');

const app = express();
app.use(express.json());

// Initialize the DATALYR SDK
const datalyr = new Datalyr({
  apiKey: process.env.DATALYR_API_KEY || 'dk_your_api_key_here',
  debug: true
});

// Replace this with a lookup in your own database.
async function findOrder(orderId) {
  return { userId: 'user_123', paid: true, amount: 49.99, products: ['Product A'] };
}

// Middleware to track API requests
app.use(async (req, res, next) => {
  // Track API request
  await datalyr.track({
    event: 'api_request',
    userId: req.user?.id,
    properties: {
      method: req.method,
      path: req.path,
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }
  });
  next();
});

// Example route: User signup
app.post('/api/signup', async (req, res) => {
  const { email, name } = req.body;
  const userId = `user_${Date.now()}`;

  // Track signup event
  await datalyr.track({
    event: 'signup_completed',
    userId,
    properties: { email, source: 'api' }
  });

  // Identify the new user
  await datalyr.identify(userId, {
    email,
    name,
    signupDate: new Date().toISOString()
  });

  res.json({ success: true, userId });
});

// Example route: Purchase
app.post('/api/purchase', async (req, res) => {
  // Take the amount from your own order, never from the request: anyone can send a request.
  const { orderId } = req.body;
  const { userId, paid, amount, products } = await findOrder(orderId);
  if (!paid) return res.status(409).json({ error: 'This order is not paid.' });

  // Record the purchase with its value
  await datalyr.trackPurchase(userId, {
    value: amount,
    currency: 'USD',
    products
  }, {
    eventId: `order_${orderId}` // the same order sent twice counts once
  });

  res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

// Graceful shutdown. Hosting platforms and Docker send SIGTERM; Ctrl+C sends SIGINT.
async function shutdown() {
  console.log('Shutting down gracefully...');
  await new Promise((resolve) => server.close(resolve)); // let open requests finish
  await datalyr.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

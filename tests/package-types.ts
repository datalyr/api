// Type-checked by CI in a project that installed the packed package (see ci.yml).
import Default, { Datalyr } from '@datalyr/api';
import type { DatalyrConfig, DropReason, FlushResult, TrackOptions } from '@datalyr/api';

const config: DatalyrConfig = { apiKey: 'dk_test', onDrop: (_events, reason: DropReason) => void reason };
const event: TrackOptions = { event: 'signup', userId: 'user_1', timestamp: new Date() };

export async function run(): Promise<FlushResult> {
  const client: Datalyr = new Default(config);
  await client.track(event);
  await client.trackPurchase('user_1', { value: 1, currency: 'USD' });
  // @ts-expect-error `value` is required
  await client.trackPurchase('user_1', { currency: 'USD' });
  return client.close();
}

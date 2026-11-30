import { OpenFeature } from '@openfeature/server-sdk';
import { GFeatureProvider, loadConfigFromEnv } from '@cloudcare/gfeature-node';

try {
  await OpenFeature.setProviderAndWait(new GFeatureProvider(loadConfigFromEnv()));
  const context = { targetingKey: 'user-42', plan: 'pro' };
  const result = await OpenFeature.getClient().getBooleanDetails('demo.enabled', false, context);
  console.log(`${result.value} / ${result.variant} / ${result.reason}`);
} finally {
  await OpenFeature.close();
}

import { OpenFeature } from '@openfeature/server-sdk';
import { GFeatureProvider, loadConfigFromEnv } from '@cloudcare/gfeature-node';

try {
  const { FLAG_KEY: flagKey, TARGETING_KEY: targetingKey } = process.env;
  if (!flagKey?.trim()) throw new Error('Set FLAG_KEY to your published Boolean flag key');
  if (!targetingKey?.trim()) throw new Error("Set TARGETING_KEY to the subject's stable ID");
  const context = { targetingKey };
  await OpenFeature.setProviderAndWait(new GFeatureProvider(loadConfigFromEnv()));
  const windows = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1];
  for (const count of windows) {
    if (!Number.isSafeInteger(count) || count <= 0) throw new Error('expected a positive evaluation count');
    for (let index = 0; index < count; index++) {
      const result = await OpenFeature.getClient().getBooleanDetails(flagKey, false, context);
      if (result.errorCode) throw new Error(result.errorMessage ?? result.errorCode);
      console.log(`${result.value} / ${result.variant} / ${result.reason}`);
    }
    // Allow the configured one-second periodic reader to export this window.
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await OpenFeature.close();
}

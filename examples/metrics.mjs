// Application-owned startup. Beacon provides its own preload for the agent example.
import { NodeSDK } from '@opentelemetry/sdk-node';

const sdk = new NodeSDK();
sdk.start();
process.once('beforeExit', () => sdk.shutdown().catch(error => {
  console.error(error);
  process.exitCode = 1;
}));

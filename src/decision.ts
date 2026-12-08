import type { Client, EvaluationDetails, FlagEvaluationOptions, JsonValue, EvaluationContext } from '@openfeature/server-sdk';
import { decisionOptions } from './decision-observation.js';
import { localFallbackVariants } from './evaluation-metadata.js';

export interface DecisionDefault<T> {
  readonly value: T;
  readonly branch?: string;
}

export interface Decision<T extends JsonValue> extends EvaluationDetails<T> {
  branchKey?: string;
  branchSource: 'evaluation' | 'caller' | 'snapshot' | 'none';
}

function decision<T extends JsonValue>(details: EvaluationDetails<T>, value: T, branch: string | undefined): Decision<T> {
  if (!details.errorCode) {
    return details.variant === undefined
      ? { ...details, branchSource: 'none' }
      : { ...details, branchKey: details.variant, branchSource: 'evaluation' };
  }
  const { variant: _variant, ...rest } = details;
  const error = { ...rest, reason: 'ERROR', value };
  if (branch) return { ...error, branchKey: branch, branchSource: 'caller' };
  const key = localFallbackVariants.get(details.flagMetadata);
  return key === undefined ? { ...error, branchSource: 'none' } : { ...error, branchKey: key, branchSource: 'snapshot' };
}

export async function getBooleanDecision(
  client: Client, flagKey: Parameters<Client['getBooleanDetails']>[0], { value, branch }: DecisionDefault<boolean>,
  context?: EvaluationContext, options?: FlagEvaluationOptions,
): Promise<Decision<boolean>> {
  return decision(await client.getBooleanDetails(flagKey, value, context, decisionOptions(client, options)), value, branch);
}

export async function getStringDecision(
  client: Client, flagKey: Parameters<Client['getStringDetails']>[0], { value, branch }: DecisionDefault<string>,
  context?: EvaluationContext, options?: FlagEvaluationOptions,
): Promise<Decision<string>> {
  return decision(await client.getStringDetails(flagKey, value, context, decisionOptions(client, options)), value, branch);
}

export async function getNumberDecision(
  client: Client, flagKey: Parameters<Client['getNumberDetails']>[0], { value, branch }: DecisionDefault<number>,
  context?: EvaluationContext, options?: FlagEvaluationOptions,
): Promise<Decision<number>> {
  return decision(await client.getNumberDetails(flagKey, value, context, decisionOptions(client, options)), value, branch);
}

export async function getObjectDecision(
  client: Client, flagKey: Parameters<Client['getObjectDetails']>[0], { value, branch }: DecisionDefault<JsonValue>,
  context?: EvaluationContext, options?: FlagEvaluationOptions,
): Promise<Decision<JsonValue>> {
  return decision(await client.getObjectDetails(flagKey, value, context, decisionOptions(client, options)), value, branch);
}

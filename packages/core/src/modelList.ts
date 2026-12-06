import Anthropic from '@anthropic-ai/sdk';
import {
  type ListedModel,
  type ListModelsParams,
  type ListModelsResult,
  MAX_LISTED_MODELS,
} from '@icode/protocol';
import OpenAI from 'openai';
import { DEFAULT_ANTHROPIC_MODEL } from './anthropic.js';

/** Why the models of a provider could not be listed, in words a client may show. Never holds the key. */
export class ModelListError extends Error {}

export interface ListModelsOptions {
  /** In place of the network, for tests. */
  readonly fetch?: typeof fetch;
  /** How long the provider is given to answer. */
  readonly timeoutMs?: number;
}

const TIMEOUT_MS = 20_000;

/** What a failure of the provider's API means for the person. Nothing of its text is passed on. */
function refusal(error: unknown): ModelListError {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) {
    return new ModelListError('the provider rejected the API key');
  }
  if (status === 404) {
    return new ModelListError('this server does not list its models');
  }
  return new ModelListError('the models could not be listed');
}

/**
 * Asks a provider which models the key can use. The list is the
 * provider's own: nothing is added to it and no model is assumed.
 *
 * @throws ModelListError when the provider does not answer with a list.
 */
export async function listModels(
  params: ListModelsParams,
  options: ListModelsOptions = {},
): Promise<ListModelsResult> {
  const shared = {
    apiKey: params.apiKey,
    // The SDK's own logging would go to standard output, which carries the protocol.
    logLevel: 'off' as const,
    maxRetries: 1,
    timeout: options.timeoutMs ?? TIMEOUT_MS,
    ...(params.baseUrl === undefined ? {} : { baseURL: params.baseUrl }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  };
  const models: ListedModel[] = [];
  let more = false;
  try {
    if (params.provider === 'anthropic') {
      for await (const info of new Anthropic(shared).models.list({ limit: 100 })) {
        if (models.length === MAX_LISTED_MODELS) {
          more = true;
          break;
        }
        models.push({ id: info.id, name: info.display_name });
      }
    } else {
      const found: { id: string; created: number }[] = [];
      for await (const one of new OpenAI(shared).models.list()) {
        if (found.length === MAX_LISTED_MODELS) {
          more = true;
          break;
        }
        found.push({ id: one.id, created: typeof one.created === 'number' ? one.created : 0 });
      }
      // The newest first, as the other provider lists them.
      found.sort((a, b) => b.created - a.created || (a.id < b.id ? -1 : 1));
      models.push(...found.map(({ id }) => ({ id })));
    }
  } catch (error) {
    throw refusal(error);
  }
  const valid = models.filter(
    (one) => typeof one.id === 'string' && one.id !== '' && one.id.length <= 200,
  );
  return {
    models: valid.map((one) =>
      typeof one.name === 'string' && one.name !== '' && one.name.length <= 200
        ? { id: one.id, name: one.name }
        : { id: one.id },
    ),
    ...(params.provider === 'anthropic' ? { default: DEFAULT_ANTHROPIC_MODEL } : {}),
    ...(more ? { more: true as const } : {}),
  };
}

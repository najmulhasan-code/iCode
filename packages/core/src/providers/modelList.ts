import Anthropic from '@anthropic-ai/sdk';
import {
  type ListedModel,
  type ListModelsParams,
  type ListModelsResult,
  MAX_LISTED_MODELS,
  MAX_MODEL_TEXT,
  type ModelShelf,
  isModelDay,
} from '@icode/protocol';
import OpenAI from 'openai';
import { anthropicEndpoint } from './anthropic.js';
import { effortLevels } from './anthropicEffort.js';
import {
  type RefusedLevels,
  type Told,
  type ToldLevels,
  levelsTold,
  openaiLevels,
} from './effort.js';
import {
  OPENAI_ADDRESS,
  REQUEST_OPTIONS,
  apartFromEnvironment,
  requestAddress,
} from './endpoint.js';
import { type Effort, ModelConfigError } from './model.js';

/** Why the models of a provider could not be listed, in words a client may show. Never holds the key. */
export class ModelListError extends Error {}

export interface ListModelsOptions {
  /** In place of the network, for tests. */
  readonly fetch?: typeof fetch;
  /** How long the whole list may take, from the first byte sent to the last one read. */
  readonly timeoutMs?: number;
  /** The most bytes of one answer that are read. */
  readonly maxBytes?: number;
  /** The levels refused so far, which are not listed. */
  readonly refusedLevels?: RefusedLevels;
  /** Takes what a service of the OpenAI format says of the levels of its models. */
  readonly toldLevels?: ToldLevels;
  /** Ends the list when it is aborted. */
  readonly signal?: AbortSignal;
}

const TIMEOUT_MS = 30_000;
/** Some hundred models with all a provider says of each are well below this. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/** Why a list was ended from this side, when it was. */
type Ended = 'time' | 'size' | 'stopped';

/**
 * Characters that are not shown as themselves: control and format characters,
 * among them line breaks and the marks that turn the direction of text.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** Spaces of any kind, and halves of a character that stand alone. */
const ODD = /[\p{Zs}\p{Cs}]/u;
const UNSEEN_RUNS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** What a failure means for the person. Nothing of its text is passed on. */
function refusal(error: unknown, ended: Ended | undefined): ModelListError {
  if (ended === 'time') {
    return new ModelListError('the provider did not answer in time');
  }
  if (ended === 'size') {
    return new ModelListError('the answer of the provider was too large');
  }
  if (ended === 'stopped') {
    return new ModelListError('listing the models was stopped');
  }
  if (error instanceof ModelConfigError) {
    // Words about the address that never repeat it.
    return new ModelListError(error.message);
  }
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) {
    return new ModelListError('the provider rejected the API key');
  }
  if (status === 404) {
    return new ModelListError('this server does not list its models');
  }
  if (
    error instanceof Anthropic.APIConnectionTimeoutError ||
    error instanceof OpenAI.APIConnectionTimeoutError
  ) {
    return new ModelListError('the provider did not answer in time');
  }
  if (error instanceof Anthropic.APIConnectionError || error instanceof OpenAI.APIConnectionError) {
    return new ModelListError('the provider could not be reached');
  }
  return new ModelListError('the models could not be listed');
}

/** The entries of an answer, which is refused when it holds no list. */
function listed(data: unknown): unknown[] {
  if (!Array.isArray(data)) {
    throw new Error('no list');
  }
  return data as unknown[];
}

/** One entry of a provider's answer, of which nothing is taken for granted. */
function entry(value: unknown): Entry | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { id, display_name: name } = value as Record<string, unknown>;
  const said = value as Record<string, unknown>;
  const retires = day(said.shutdown_date) ?? day(said.retires_at);
  // An id is given back to the provider as it is, so one that would not be
  // shown as it is cannot be offered.
  if (typeof id !== 'string' || id === '' || id.length > MAX_MODEL_TEXT || UNSEEN.test(id)) {
    return undefined;
  }
  // Nor one with a space at an end, a space that is not the plain one, or half a character.
  if (id !== id.trim() || ODD.test(id.replaceAll(' ', ''))) {
    return undefined;
  }
  const shown =
    typeof name === 'string' ? name.replace(UNSEEN_RUNS, ' ').replace(/ {2,}/g, ' ').trim() : '';
  return {
    id,
    said,
    created: createdAt(said),
    ...(shown === '' || shown.length > MAX_MODEL_TEXT ? {} : { name: shown }),
    // OpenAI names the day a model is shut down. Anthropic says where a
    // model is in its life, and the day it retires.
    // Only words that are known to mean it: a word this code has not seen
    // may be said of a model that is new.
    retiring:
      retires !== undefined ||
      day(said.deprecated_at) !== undefined ||
      said.lifecycle === 'deprecated' ||
      said.lifecycle === 'retired',
    ...(retires === undefined ? {} : { retires }),
  };
}

/** One entry of a list, as far as it is used. */
interface Entry {
  readonly id: string;
  /** All the provider says of the model, unread. */
  readonly said: unknown;
  readonly name?: string;
  /** When the model was made, in seconds since 1970. Zero when the provider does not say. */
  readonly created: number;
  /** Whether the provider says that it takes the model away. */
  readonly retiring: boolean;
  readonly retires?: string | undefined;
}

/**
 * When a model was made. OpenAI and the servers of its format give `created`
 * in seconds, Anthropic gives `created_at` as a date in words.
 */
function createdAt({ created, created_at: written }: Record<string, unknown>): number {
  const seconds =
    typeof created === 'number'
      ? created
      : typeof written === 'string'
        ? Date.parse(written) / 1000
        : 0;
  return Number.isFinite(seconds) ? seconds : 0;
}

/** The day at the start of a date a provider wrote, when it is one. */
function day(value: unknown): string | undefined {
  const start = typeof value === 'string' ? value.slice(0, 10) : undefined;
  return isModelDay(start) ? start : undefined;
}

/**
 * Words in the id of a model of OpenAI that is not made for a conversation
 * in text: models for pictures, speech, live audio, search, embeddings and
 * moderation. OpenAI's list says nothing of what a model is for, so its
 * own naming is gone by. Such a model is still listed, and can be chosen.
 */
const NOT_FOR_CHAT =
  /(^|[-.])(image|tts|transcribe|whisper|realtime|live|audio|embedding|moderation|search|translate|dall|sora|instruct|davinci|babbage)([-.]|$)/;

/**
 * The part of an id that names the model itself. A model a person tuned is
 * named `ft:` and the model it was made from, then words of their own,
 * which say nothing of what the model is for.
 */
function baseOf(id: string): string {
  return id.startsWith('ft:') ? (id.split(':')[1] ?? '') : id;
}

/** A dated copy of a model: its id ends in a day. */
const DATED = /-(\d{4}-\d{2}-\d{2}|\d{8})$/;

/**
 * The name of a model of OpenAI for people, made from its id, since
 * OpenAI's list gives none: `gpt-6.2-astra` reads as GPT-6.2 Astra.
 */
function openaiName(id: string): string | undefined {
  const parts = /^gpt-(\d+(?:\.\d+)?)((?:-[a-z]+)*)$/.exec(id);
  if (parts === null) {
    return undefined;
  }
  const words = (parts[2] ?? '')
    .split('-')
    .filter((word) => word !== '')
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`);
  return [`GPT-${parts[1] ?? ''}`, ...words].join(' ');
}

/**
 * Asks a provider which models the key can use. The models are the
 * provider's own: none is added and none is assumed. Where a model stands
 * in the list, and a name for a model of OpenAI, are worked out here.
 *
 * One request is made and it is not repeated. It ends at the latest when the
 * time is up, when the answer is larger than it may be, or when the signal
 * is aborted.
 *
 * @throws ModelListError when the provider does not answer with a list.
 */
export async function listModels(
  params: ListModelsParams,
  options: ListModelsOptions = {},
): Promise<ListModelsResult> {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_ANSWER_BYTES;
  const network = options.fetch ?? fetch;
  const stop = new AbortController();
  let ended: Ended | undefined;
  const end = (why: Ended): void => {
    ended ??= why;
    stop.abort();
  };
  const stopped = new Promise<never>((_, reject) => {
    stop.signal.addEventListener(
      'abort',
      () => {
        reject(new Error('ended'));
      },
      { once: true },
    );
  });
  stopped.catch(() => undefined);
  const onAbort = (): void => {
    end('stopped');
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted === true) {
    end('stopped');
  }
  const timer = setTimeout(() => {
    end('time');
  }, timeoutMs);

  /**
   * The network, with the answer read here in full before the SDK sees it:
   * the SDK's own time limit ends when the headers have come, and it reads a
   * body of any size.
   */
  const bounded: typeof fetch = async (input, init) => {
    const asking = network(input, init);
    let response: Response;
    try {
      response = await Promise.race([asking, stopped]);
    } catch (error) {
      // An answer that comes after the end is closed unread.
      void asking.then((late) => late.body?.cancel()).catch(() => undefined);
      throw error;
    }
    // Only an answer that can be built again with a body is read here.
    if (
      response.body === null ||
      response.status < 200 ||
      response.status > 599 ||
      response.status === 204 ||
      response.status === 205 ||
      response.status === 304
    ) {
      return response;
    }
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await Promise.race([reader.read(), stopped]);
        if (part.done) {
          break;
        }
        size += part.value.byteLength;
        if (size > maxBytes) {
          end('size');
          throw new Error('ended');
        }
        parts.push(part.value);
      }
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      throw error;
    }
    const headers = new Headers(response.headers);
    // The bytes are as they were after decoding, and their count is known here.
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(Buffer.concat(parts), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  const ask = async (): Promise<{ found: unknown[]; more: boolean }> => {
    const shared = {
      apiKey: params.apiKey,
      // The SDK's own logging would go to standard output, which carries the protocol.
      logLevel: 'off' as const,
      // A provider can ask for a wait of days before a second try.
      maxRetries: 0,
      timeout: timeoutMs,
      fetch: bounded,
      fetchOptions: REQUEST_OPTIONS,
    };
    if (params.provider === 'anthropic') {
      // The same address, by the same rule, as the requests of a chat.
      const baseURL = anthropicEndpoint(params.baseUrl);
      const page = await apartFromEnvironment(
        () => new Anthropic({ ...shared, baseURL }),
      ).models.list({ limit: MAX_LISTED_MODELS }, { signal: stop.signal });
      return { found: listed(page.data), more: (page as { has_more?: unknown }).has_more === true };
    }
    const baseURL = requestAddress(params.baseUrl, OPENAI_ADDRESS);
    const page = await apartFromEnvironment(
      () => new OpenAI({ ...shared, organization: null, project: null, baseURL }),
    ).models.list({ signal: stop.signal });
    return { found: listed(page.data), more: false };
  };

  let answer: { found: unknown[]; more: boolean };
  try {
    answer = await Promise.race([ask(), stopped]);
  } catch (error) {
    throw refusal(error, ended);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    // Whatever is still open of the request is closed.
    stop.abort();
  }

  // Each id once, and only entries that can be offered, before any is counted.
  const seen = new Set<string>();
  const valid: Entry[] = [];
  for (const value of answer.found) {
    const one = entry(value);
    if (one !== undefined && !seen.has(one.id)) {
      seen.add(one.id);
      valid.push(one);
    }
  }
  // The newest first, whoever the provider is. Models without a date come
  // after, and those with the same date or none stay as the provider has them.
  valid.sort((a, b) => b.created - a.created);
  // The one written form of the address, under which refused levels are kept.
  const address =
    params.provider === 'anthropic'
      ? anthropicEndpoint(params.baseUrl)
      : requestAddress(params.baseUrl, OPENAI_ADDRESS);
  // OpenAI's own list says less of a model than its naming does.
  const ownOpenAI = params.provider !== 'anthropic' && address === OPENAI_ADDRESS;
  const offered = valid.slice(0, MAX_LISTED_MODELS);
  // Only what the service says itself. Of OpenAI's own models it is written down here.
  const told = new Map<string, Told>();
  if (params.provider !== 'anthropic' && !ownOpenAI) {
    for (const one of valid) {
      const said = levelsTold(one.said);
      if (said !== undefined) {
        told.set(one.id, said);
      }
    }
    // A server that is still starting can answer with an empty list, which says nothing.
    if (valid.length > 0) {
      options.toldLevels?.keep(address, params.apiKey, told);
    }
  }
  const levelsOf = (one: Entry): readonly Effort[] => {
    const levels =
      params.provider === 'anthropic'
        ? effortLevels(one.said)
        : ownOpenAI
          ? openaiLevels(one.id)
          : (told.get(one.id)?.levels ?? []);
    return options.refusedLevels?.without(address, one.id, levels) ?? levels;
  };
  // Only what is listed beside it makes a dated copy one that can be passed over.
  const listedIds = new Set(offered.map((one) => one.id));
  const models: ListedModel[] = offered.map((one) => {
    const shelf: ModelShelf | undefined =
      ownOpenAI && NOT_FOR_CHAT.test(baseOf(one.id))
        ? 'other'
        : one.retiring || (DATED.test(one.id) && listedIds.has(one.id.replace(DATED, '')))
          ? 'older'
          : undefined;
    const levels = levelsOf(one);
    const name = one.name ?? (ownOpenAI && shelf !== 'other' ? openaiName(one.id) : undefined);
    return {
      id: one.id,
      ...(name === undefined ? {} : { name }),
      ...(shelf === undefined ? {} : { shelf }),
      ...(one.retires === undefined ? {} : { retires: one.retires }),
      ...(levels.length === 0 ? {} : { levels }),
    };
  });
  return {
    models,
    ...(answer.more || valid.length > MAX_LISTED_MODELS ? { more: true as const } : {}),
  };
}

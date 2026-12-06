/** Request: choose the model the core uses for the chat requests that follow. */
export const SET_MODEL_METHOD = 'model/set';

export const MODEL_PROVIDERS = ['anthropic', 'openai-compatible'] as const;

/** The API format the model is reached through. */
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export interface SetModelParams {
  readonly provider: ModelProvider;
  /**
   * The credential for the provider. It travels only in this message and the
   * core keeps it in memory.
   */
  readonly apiKey: string;
  /** Model id as the provider names it. Required where the provider has no default. */
  readonly model?: string;
  /** Address of the API, for another host or a local server. */
  readonly baseUrl?: string;
}

function isOptionalText(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value !== '');
}

export function isSetModelParams(value: unknown): value is SetModelParams {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const params = value as Record<string, unknown>;
  return (
    typeof params.provider === 'string' &&
    (MODEL_PROVIDERS as readonly string[]).includes(params.provider) &&
    typeof params.apiKey === 'string' &&
    params.apiKey !== '' &&
    isOptionalText(params.model) &&
    isOptionalText(params.baseUrl)
  );
}

/** Request: ask a provider which models a key can use. Nothing is chosen by it. */
export const LIST_MODELS_METHOD = 'model/list';

/** As `SetModelParams`, without a model: the credential travels only in this message. */
export type ListModelsParams = Omit<SetModelParams, 'model'>;

/** The most models one answer names. */
export const MAX_LISTED_MODELS = 500;

/** The most characters an id or a name of a listed model has. */
export const MAX_MODEL_TEXT = 200;

export interface ListedModel {
  /** The id to give with `model/set`. */
  readonly id: string;
  /** The name the provider gives the model for people, when it gives one. */
  readonly name?: string;
}

export interface ListModelsResult {
  /** As the provider lists them, the newest first where it says when they were made. */
  readonly models: readonly ListedModel[];
  /** The model the core uses for this provider when none is set, when it has one. */
  readonly default?: string;
  /** Set when the provider has more models than are named here. */
  readonly more?: true;
}

export function isListModelsParams(value: unknown): value is ListModelsParams {
  return isSetModelParams(value) && (value as { model?: unknown }).model === undefined;
}

export function isListModelsResult(value: unknown): value is ListModelsResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const result = value as Record<string, unknown>;
  const text = (one: unknown): boolean =>
    typeof one === 'string' && one !== '' && one.length <= MAX_MODEL_TEXT;
  return (
    Array.isArray(result.models) &&
    result.models.length <= MAX_LISTED_MODELS &&
    result.models.every(
      (one: unknown) =>
        typeof one === 'object' &&
        one !== null &&
        text((one as { id?: unknown }).id) &&
        ((one as { name?: unknown }).name === undefined || text((one as { name?: unknown }).name)),
    ) &&
    (result.default === undefined || text(result.default)) &&
    (result.more === undefined || result.more === true)
  );
}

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
  /** The name of the model for people: the provider's, or one made from the id of a model of OpenAI. */
  readonly name?: string;
  /**
   * Where a model stands apart from the ones a person usually chooses:
   * `older` is one its provider is retiring, or a dated copy of a model
   * that is listed under its lasting name; `other` is one that is not made
   * for a conversation in text. Every listed model can still be chosen.
   */
  readonly shelf?: ModelShelf;
  /** The day the provider takes the model away, when it says: year, month, day. */
  readonly retires?: string;
}

export type ModelShelf = 'older' | 'other';

/** Whether a value is a day as `retires` gives it. */
export function isModelDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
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
        ((one as { name?: unknown }).name === undefined ||
          text((one as { name?: unknown }).name)) &&
        [undefined, 'older', 'other'].includes((one as { shelf?: unknown }).shelf as undefined) &&
        ((one as { retires?: unknown }).retires === undefined ||
          isModelDay((one as { retires?: unknown }).retires)),
    ) &&
    (result.default === undefined || text(result.default)) &&
    (result.more === undefined || result.more === true)
  );
}

/**
 * Request: the effort choices of the model in use. It changes nothing, and
 * its answer is about the model set when it was asked. Asked again after a
 * reply, since a model can refuse High during one.
 */
export const EFFORT_CHOICES_METHOD = 'model/effort';

/**
 * None; Medium and High; or the model's own default and High. A client
 * shows the choice only when there is one.
 */
export const EFFORT_CHOICES = ['none', 'medium-high', 'default-high'] as const;

export type EffortChoices = (typeof EFFORT_CHOICES)[number];

export interface EffortChoicesResult {
  readonly choices: EffortChoices;
}

export function isEffortChoicesResult(value: unknown): value is EffortChoicesResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const { choices } = value as Record<string, unknown>;
  return typeof choices === 'string' && (EFFORT_CHOICES as readonly string[]).includes(choices);
}

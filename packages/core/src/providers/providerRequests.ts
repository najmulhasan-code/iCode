import {
  CoreErrorCode,
  type EffortLevelsResult,
  ErrorCode,
  type RequestMessage,
  isListModelsParams,
  isSetModelParams,
} from '@icode/protocol';
import type { RequestDescription } from '../chats/sessionRecords.js';
import type { Connection } from '../connection.js';
import { type Who, whoFor } from '../context/switchNote.js';
import { type Model, ModelConfigError } from './model.js';
import { ModelListError } from './modelList.js';
import type { ServerOptions } from '../server.js';

/**
 * The model a connection uses, and the answers to requests that choose it, ask
 * for its levels of effort, or list what a key can use.
 */
export function providerRequests(
  { signal, running, reply, fail }: Connection,
  options: Pick<ServerOptions, 'model' | 'createModel' | 'listModels'>,
  log: (text: string) => void,
) {
  const { createModel } = options;
  let model = options.model;
  /** Who each model is. A model given by the options has no name. */
  const whoIs = new WeakMap<Model, Who>();
  if (options.model !== undefined) {
    whoIs.set(options.model, { key: JSON.stringify(['given']) });
  }
  /** How a request to each model is described in a saved chat. */
  const described = new WeakMap<Model, RequestDescription>();

  const setModel = (request: RequestMessage): void => {
    if (createModel === undefined) {
      void fail(request.id, ErrorCode.MethodNotFound, `unknown method ${request.method}`);
      return;
    }
    // The parameters hold a credential, so they are never logged or echoed.
    if (!isSetModelParams(request.params)) {
      void fail(request.id, ErrorCode.InvalidParams, 'model/set needs a known provider and a key');
      return;
    }
    try {
      const made = createModel(request.params);
      whoIs.set(made, whoFor(request.params));
      const named = whoFor(request.params).name;
      described.set(made, {
        adapter: request.params.provider,
        builder: 1,
        ...(named === undefined ? {} : { model: named }),
      });
      model = made;
    } catch (error) {
      if (error instanceof ModelConfigError) {
        void fail(request.id, ErrorCode.InvalidParams, error.message);
      } else {
        log('building the model failed');
        void fail(request.id, ErrorCode.InternalError, 'the model could not be set up');
      }
      return;
    }
    void reply(request.id, {});
  };

  /**
   * The levels of the model in use, as it was when asked: a model set
   * meanwhile does not change the answer, and the client knows which model
   * it asked about. Without a model there are none.
   */
  const effortLevels = async (request: RequestMessage): Promise<void> => {
    const asked = model;
    const levels =
      asked?.effortLevels === undefined ? [] : await asked.effortLevels().catch(() => undefined);
    const result: EffortLevelsResult = levels === undefined ? {} : { levels };
    await reply(request.id, result);
  };

  /** The list of models that is being asked for, when one is. */
  let listing: AbortController | undefined;
  const listModels = async (request: RequestMessage): Promise<void> => {
    if (options.listModels === undefined) {
      await fail(request.id, ErrorCode.MethodNotFound, `unknown method ${request.method}`);
      return;
    }
    // The parameters hold a credential, so they are never logged or echoed.
    if (!isListModelsParams(request.params)) {
      await fail(
        request.id,
        ErrorCode.InvalidParams,
        'model/list needs a known provider and a key',
      );
      return;
    }
    if (running.has(request.id)) {
      await fail(
        request.id,
        CoreErrorCode.RequestInProgress,
        'a request with this id is still running',
      );
      return;
    }
    // One list at a time: a new one ends the one before it.
    listing?.abort();
    const controller = new AbortController();
    listing = controller;
    // Entered here, the list ends with `$/cancel` and with the connection.
    running.set(request.id, controller);
    if (signal.aborted) {
      controller.abort();
    }
    try {
      await reply(request.id, await options.listModels(request.params, controller.signal));
    } catch (error) {
      if (error instanceof ModelListError) {
        await fail(request.id, CoreErrorCode.ModelsNotListed, error.message);
      } else {
        log('listing the models failed');
        await fail(request.id, ErrorCode.InternalError, 'the models could not be listed');
      }
    } finally {
      running.delete(request.id);
      if (listing === controller) {
        listing = undefined;
      }
    }
  };

  return {
    /** The model in use, when there is one. */
    get model() {
      return model;
    },
    whoIs,
    described,
    setModel,
    effortLevels,
    listModels,
  };
}

import type { SetModelParams } from '@icode/protocol';
import { createAnthropicModel } from './anthropic.js';
import { openBuiltinTools } from './builtinTools.js';
import { type Model, ModelConfigError } from './model.js';
import { OPENAI_ADDRESS, requestAddress } from './endpoint.js';
import { createOpenAICompatibleModel } from './openai.js';
import { createOpenAIResponsesModel } from './openaiResponses.js';
import { serve } from './server.js';
import { listModels } from './modelList.js';
import { ChatStore } from './chatStore.js';
import { openStore } from './storage.js';
import { diskFiles } from './storeFiles.js';

/** Writes to standard output and resolves once the text has been handed to the system. */
function writeToStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

/** Writes a line of diagnostics to standard error, which the client keeps in its log. */
function writeLog(text: string): void {
  process.stderr.write(`${text}
`);
}

/** Builds the adapter for the provider the client chose. */
function createModel(params: SetModelParams): Model {
  const shared = {
    apiKey: params.apiKey,
    ...(params.baseUrl === undefined ? {} : { baseURL: params.baseUrl }),
  };
  if (params.provider === 'anthropic') {
    return createAnthropicModel({
      ...shared,
      ...(params.model === undefined ? {} : { model: params.model }),
      log: writeLog,
    });
  }
  if (params.model === undefined) {
    throw new ModelConfigError('the openai-compatible provider needs a model name');
  }
  // OpenAI itself is asked through its Responses API, on which its models
  // may think and ask for tools in one reply. Any other server of this
  // format is asked through Chat Completions, which they all have.
  if (requestAddress(params.baseUrl, OPENAI_ADDRESS) === OPENAI_ADDRESS) {
    return createOpenAIResponsesModel({ ...shared, model: params.model, log: writeLog });
  }
  return createOpenAICompatibleModel({ ...shared, model: params.model });
}

/**
 * Entry point of the core process. The client talks to it over standard
 * input and output. Diagnostics go to standard error.
 */
async function main(): Promise<void> {
  // Standard output carries the protocol and nothing else. Anything a
  // dependency prints through the console goes to standard error.
  globalThis.console = new console.Console(process.stderr, process.stderr);
  process.stdin.setEncoding('utf8');
  // A closed reader is reported through the failed write. Without a listener
  // the same error would also crash the process as an unhandled event.
  process.stdout.on('error', () => undefined);
  await serve({
    input: process.stdin as AsyncIterable<string>,
    write: writeToStdout,
    createModel,
    listModels: (params, signal) => listModels(params, { signal }),
    openStore: (storage) => openStore({ files: diskFiles, ...storage, app: '0.0.0' }),
    openChats: (root) => ChatStore.open({ root }),
    openTools: (workspace, offer) => openBuiltinTools(workspace, writeLog, offer),
    info: { name: 'icode-core', version: '0.0.0' },
    log: (text) => {
      process.stderr.write(`${text}\n`);
    },
  });
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});

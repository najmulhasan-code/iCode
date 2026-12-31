import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type Message, PROTOCOL_VERSION, isResponse, parseMessage } from '@icode/protocol';

const MAIN = fileURLToPath(new URL('../../dist/main.js', import.meta.url));

/** A request as the test writes it. Only the id is needed to wait for its answer. */
export interface Request {
  readonly id: number;
  readonly [field: string]: unknown;
}

/** A request that is written once the answers before it are known. */
export type Step = Request | ((answers: readonly Message[]) => Request);

export interface Run {
  readonly messages: Message[];
  readonly exitCode: number | null;
  readonly stderr: string;
}

/**
 * Starts the built core as a separate process and sends the requests one
 * after another, each once the one before has been answered. The connection
 * is closed after the last answer, as a client would do.
 */
export function runCore(steps: readonly Step[], nodeOptions: readonly string[] = []): Promise<Run> {
  return new Promise((resolve, reject) => {
    // The SDKs print diagnostics when these are set. None of it may reach standard output.
    const env = { ...process.env, OPENAI_LOG: 'debug', ANTHROPIC_LOG: 'debug' };
    const child = spawn(process.execPath, [...nodeOptions, MAIN], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    let stdout = '';
    let stderr = '';
    let next = 0;
    let current: Request | undefined;
    const completeLines = (): string[] => stdout.split('\n').slice(0, -1);
    const sendNext = (): void => {
      const step = steps[next];
      if (step === undefined) {
        current = undefined;
        child.stdin.end();
        return;
      }
      current =
        typeof step === 'function' ? step(completeLines().map((line) => parseMessage(line))) : step;
      child.stdin.write(`${JSON.stringify(current)}\n`);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      const answer = `{"jsonrpc":"2.0","id":${String(current?.id)},`;
      if (current !== undefined && completeLines().some((line) => line.startsWith(answer))) {
        next += 1;
        sendNext();
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      try {
        // Every line on standard output must be a protocol message.
        const messages = stdout
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => parseMessage(line));
        resolve({ messages, exitCode, stderr });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    sendNext();
  });
}

export const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, client: { name: 'test', version: '0' } },
};
export const CREATE = { jsonrpc: '2.0', id: 90, method: 'conversation/create' };

/** A chat request in the conversation that `CREATE` was answered with. */
export const chat =
  (id: number, text = 'hello') =>
  (answers: readonly Message[]): Request => {
    const created = answers.find((message) => isResponse(message) && message.id === CREATE.id);
    const result = created !== undefined && 'result' in created ? created.result : undefined;
    const { conversationId } = result as { conversationId: string };
    return { jsonrpc: '2.0', id, method: 'chat/send', params: { conversationId, text } };
  };

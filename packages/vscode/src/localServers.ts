// Model servers that run on this computer: Ollama, LM Studio, and the
// servers of llama.cpp, vLLM and others, which speak OpenAI's format. They
// need no key. iCode asks each usual port for its list of models, on this
// computer only, with no key and without following a redirect, and offers
// a server only when it answers with such a list.

/** The ports such servers listen on unless told otherwise, with the name a port tells for sure. */
export const LOCAL_PORTS: readonly { readonly port: number; readonly name?: string }[] = [
  { port: 11434, name: 'Ollama' },
  { port: 1234, name: 'LM Studio' },
  // Used by vLLM, llama.cpp and many other programs, so not named.
  { port: 8000 },
  { port: 8080 },
];

/** What is sent in place of a key to a server that needs none. It is never sent off this computer. */
export const NO_KEY = 'no-key';

/** The longest answer that is read, and how long a port is waited for. */
const MOST_BYTES = 1024 * 1024;
const WAIT_MS = 1000;

/** A server found on this computer, or one that asks for a key. */
export interface LocalServer {
  readonly port: number;
  readonly address: string;
  /** The name a person reads. */
  readonly label: string;
  /** Set when the server answered that it needs a key. */
  readonly needsKey?: true;
}

/** The address of the server on a port of this computer. */
export function localAddress(port: number): string {
  return `http://127.0.0.1:${String(port)}/v1`;
}

/** The name of the server on a port. */
export function localLabel(port: number): string {
  return LOCAL_PORTS.find((one) => one.port === port)?.name ?? `Local server, port ${String(port)}`;
}

/** What asks a port: the fetch of the runtime, or one given by a test. */
export type Ask = (url: string, init: RequestInit) => Promise<Response>;

/** Whether a body is a list of models in OpenAI's format. */
function isModelList(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { data } = value as Record<string, unknown>;
  return (
    Array.isArray(data) &&
    data.every(
      (one: unknown) =>
        typeof one === 'object' &&
        one !== null &&
        typeof (one as Record<string, unknown>).id === 'string',
    )
  );
}

/** The body of an answer, read up to a limit. Nothing when it is longer. */
async function bodyOf(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return '';
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as
      { done: true; value?: undefined } | { done: false; value: Uint8Array };
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > MOST_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

/** Asks one port of this computer. Nothing when no model server answers there. */
export async function askPort(port: number, ask: Ask): Promise<LocalServer | undefined> {
  const address = localAddress(port);
  let response: Response;
  try {
    response = await ask(`${address}/models`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(WAIT_MS),
    });
  } catch {
    return undefined;
  }
  if (response.status === 401 || response.status === 403) {
    // Only a refusal in the words of a model server, not a login page of another program.
    try {
      const text = await bodyOf(response);
      const body: unknown = text === undefined ? undefined : JSON.parse(text);
      return typeof body === 'object' && body !== null && 'error' in body
        ? { port, address, label: localLabel(port), needsKey: true }
        : undefined;
    } catch {
      return undefined;
    }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  try {
    const text = await bodyOf(response);
    return text !== undefined && isModelList(JSON.parse(text))
      ? { port, address, label: localLabel(port) }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Asks every usual port at once. */
export async function findLocalServers(ask: Ask): Promise<LocalServer[]> {
  const found = await Promise.all(LOCAL_PORTS.map(({ port }) => askPort(port, ask)));
  return found.filter((one): one is LocalServer => one !== undefined);
}

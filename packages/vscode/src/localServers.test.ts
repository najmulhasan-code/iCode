import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type Ask, askPort, findLocalServers, localAddress, localLabel } from './localServers';

/** A server on this computer that answers every request as told, and what it was asked. */
async function serve(
  answer: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ port: number; asked: IncomingMessage[] }> {
  const asked: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    asked.push(request);
    answer(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, asked };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

const ask: Ask = (url, init) => fetch(url, init);

describe('a model server on this computer', () => {
  it('is found by its list of models, asked for without a key', async () => {
    const { port, asked } = await serve((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'llama3' }] }));
    });

    expect(await askPort(port, ask)).toEqual({
      port,
      address: `http://127.0.0.1:${String(port)}/v1`,
      label: `Local server, port ${String(port)}`,
    });
    expect(asked.map((one) => [one.method, one.url, one.headers.authorization])).toEqual([
      ['GET', '/v1/models', undefined],
    ]);
  });

  it('says so when it asks for a key in the words of a model server, and not for another program', async () => {
    const { port } = await serve((_request, response) => {
      response.statusCode = 401;
      response.end(JSON.stringify({ error: 'Unauthorized' }));
    });
    const login = await serve((_request, response) => {
      response.statusCode = 403;
      response.end('<html>Sign in</html>');
    });

    expect(await askPort(port, ask)).toMatchObject({ port, needsKey: true });
    expect(await askPort(login.port, ask)).toBeUndefined();
  });

  it('gives up on an answer that does not end', async () => {
    const { port } = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"data":[');
    });
    const start = Date.now();

    expect(await askPort(port, ask)).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it('is not taken from an answer that is no list of models, too long, or sends elsewhere', async () => {
    const answers: ((response: ServerResponse) => void)[] = [
      (response) => response.end('<html>a web page</html>'),
      (response) => response.end(JSON.stringify({ data: [{ name: 'x' }] })),
      (response) => {
        response.statusCode = 404;
        response.end();
      },
      (response) => {
        response.statusCode = 302;
        response.setHeader('location', 'http://example.com/v1/models');
        response.end();
      },
      (response) => response.end(`{"data":[${'{"id":"m"},'.repeat(200_000)}{"id":"m"}]}`),
    ];
    for (const answer of answers) {
      const { port } = await serve((_request, response) => {
        answer(response);
      });
      expect(await askPort(port, ask)).toBeUndefined();
    }
  });

  it('is nothing on a port where nothing listens, and every usual port is asked at once', async () => {
    const closed = await serve(() => undefined);
    await new Promise<void>((resolve) => {
      servers[0]?.close(() => {
        resolve();
      });
    });
    servers.splice(0);
    expect(await askPort(closed.port, ask)).toBeUndefined();

    const tried: string[] = [];
    const found = await findLocalServers((url) => {
      tried.push(url);
      return url.includes(':11434/')
        ? Promise.resolve(Response.json({ data: [] }))
        : Promise.reject(new Error('refused'));
    });
    expect(tried.sort()).toEqual(
      [11434, 1234, 8000, 8080].map((port) => `${localAddress(port)}/models`).sort(),
    );
    expect(found).toEqual([{ port: 11434, address: 'http://127.0.0.1:11434/v1', label: 'Ollama' }]);
    expect(localLabel(1234)).toBe('LM Studio');
  });
});

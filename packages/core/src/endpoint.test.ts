import { describe, expect, it } from 'vitest';
import { ANTHROPIC_ADDRESS, OPENAI_ADDRESS, endpointId, requestAddress } from './endpoint.js';
import { ModelConfigError } from './model.js';

/** The refusal of an address, or nothing when it was accepted. */
function refusal(address: string, what?: string): unknown {
  try {
    endpointId(address, what);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('endpointId', () => {
  it.each([
    ['https://api.example.com', 'https://api.example.com'],
    ['https://api.example.com/', 'https://api.example.com'],
    ['https://api.example.com/v1', 'https://api.example.com/v1'],
    ['https://api.example.com/v1/', 'https://api.example.com/v1'],
    ['https://api.example.com/v1///', 'https://api.example.com/v1'],
    ['https://api.example.com///', 'https://api.example.com'],
    ['HTTPS://API.Example.COM/v1', 'https://api.example.com/v1'],
    ['https://api.example.com:443/v1', 'https://api.example.com/v1'],
    ['http://api.example.com:80', 'http://api.example.com'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
    ['http://[::1]:8080/v1', 'http://[::1]:8080/v1'],
    ['http://[0:0:0:0:0:0:0:1]/v1', 'http://[::1]/v1'],
    ['  https://api.example.com/v1  ', 'https://api.example.com/v1'],
    ['https://api.example.com:/v1', 'https://api.example.com/v1'],
    ['https://api.example.com/a/../v1', 'https://api.example.com/v1'],
  ])('writes %s as %s', (address, written) => {
    expect(endpointId(address)).toBe(written);
  });

  it('leaves out a port only when it is the default of the scheme', () => {
    expect(endpointId('https://api.example.com:80/v1')).toBe('https://api.example.com:80/v1');
    expect(endpointId('http://api.example.com:443/v1')).toBe('http://api.example.com:443/v1');
  });

  it('keeps the case of the path, and slashes inside it, which a server may tell apart', () => {
    expect(endpointId('https://api.example.com/Team/V1')).toBe('https://api.example.com/Team/V1');
    expect(endpointId('https://api.example.com/a//b')).toBe('https://api.example.com/a//b');
  });

  it('writes a percent escape in capitals, so that its two spellings are one address', () => {
    expect(endpointId('https://api.example.com/a%2fb')).toBe('https://api.example.com/a%2Fb');
    expect(endpointId('https://api.example.com/a%2Fb')).toBe('https://api.example.com/a%2Fb');
    expect(endpointId('https://api.example.com/%c3%a9')).toBe('https://api.example.com/%C3%A9');
  });

  it('gives one form to every way of writing the same address', () => {
    const forms = [
      'https://api.example.com/v1',
      'https://api.example.com/v1/',
      'https://API.example.com:443/v1',
      ' https://api.example.com/v1//',
    ].map((address) => endpointId(address));
    expect(new Set(forms).size).toBe(1);
  });

  it('tells addresses apart that differ in scheme, host, port or path', () => {
    const forms = [
      'https://api.example.com/v1',
      'http://api.example.com/v1',
      'https://api.example.org/v1',
      'https://api.example.com:8443/v1',
      'https://api.example.com/v2',
      'https://api.example.com/V1',
      'https://api.example.com',
      'https://api.example.com./v1',
    ].map((address) => endpointId(address));
    expect(new Set(forms).size).toBe(forms.length);
  });

  it('is the same when applied to its own result', () => {
    for (const address of ['https://API.example.com:443/v1//', 'http://127.0.0.1:8080/a%2fb/']) {
      const once = endpointId(address);
      expect(endpointId(once)).toBe(once);
    }
  });

  const PARTS =
    'the address of the API must not hold a user name, a password, a query or a fragment';

  it.each([
    ['a user name and a password', 'https://someone:PRIVATE@api.example.com/v1'],
    ['a user name alone', 'https://PRIVATE@api.example.com/v1'],
    ['a password alone', 'https://:PRIVATE@api.example.com/v1'],
    ['a query', 'https://api.example.com/v1?key=PRIVATE'],
    ['an empty query', 'https://api.example.com/v1?'],
    ['a fragment', 'https://api.example.com/v1#PRIVATE'],
    ['an empty fragment', 'https://api.example.com/v1#'],
  ])('refuses an address with %s, without repeating it', (_name, address) => {
    const error = refusal(address);
    expect(error).toBeInstanceOf(ModelConfigError);
    expect((error as Error).message).toBe(PARTS);
  });

  it.each([
    ['nothing', '', 'the address of the API is not a valid URL'],
    ['words', 'not an address', 'the address of the API is not a valid URL'],
    [
      'an address without a scheme',
      'api.example.com/v1',
      'the address of the API is not a valid URL',
    ],
    [
      'a port that cannot be',
      'https://api.example.com:65536',
      'the address of the API is not a valid URL',
    ],
    [
      'another scheme',
      'ftp://api.example.com/v1',
      'the address of the API must begin with https:// or http://',
    ],
    [
      'a socket address',
      'wss://api.example.com/v1',
      'the address of the API must begin with https:// or http://',
    ],
    [
      'a file',
      'file:///C:/secret.txt',
      'the address of the API must begin with https:// or http://',
    ],
    [
      'an address that is far too long',
      `https://api.example.com/${'a'.repeat(2100)}`,
      'the address of the API is too long',
    ],
    [
      'an address whose written form is too long, though what was given is not',
      `https://api.example.com/${'é'.repeat(400)}`,
      'the address of the API is too long',
    ],
  ])('refuses %s in fixed words', (_name, address, message) => {
    const error = refusal(address);
    expect(error).toBeInstanceOf(ModelConfigError);
    expect((error as Error).message).toBe(message);
  });

  it('gives a written form that it takes again unchanged, up to the longest it gives', () => {
    for (const letters of [1, 100, 336, 337, 338, 400]) {
      let written: string | undefined;
      try {
        written = endpointId(`https://api.example.com/${'é'.repeat(letters)}`);
      } catch {
        written = undefined;
      }
      if (written !== undefined) {
        expect(endpointId(written)).toBe(written);
      }
    }
    expect(endpointId(`https://api.example.com/${'é'.repeat(100)}`)).toHaveLength(624);
  });

  it('names where the address came from when it is told', () => {
    const error = refusal('api.example.com', 'the address in SOME_VARIABLE');
    expect((error as Error).message).toBe('the address in SOME_VARIABLE is not a valid URL');
  });
});

describe('the address requests are sent to', () => {
  it("is the one given, in its written form, else the company's own", () => {
    expect(requestAddress('https://Models.Example/v1/', OPENAI_ADDRESS)).toBe(
      'https://models.example/v1',
    );
    expect(requestAddress(undefined, OPENAI_ADDRESS)).toBe('https://api.openai.com/v1');
    expect(requestAddress(undefined, ANTHROPIC_ADDRESS)).toBe('https://api.anthropic.com');
  });

  it.each([
    'http://localhost:11434/v1',
    'http://127.0.0.1:8080',
    'http://127.8.9.10/v1',
    'http://[::1]:8080/v1',
  ])('may be without https for a server on this computer: %s', (address) => {
    expect(requestAddress(address, OPENAI_ADDRESS)).toBe(address);
  });

  it.each([
    'http://models.example/v1',
    'http://192.168.1.20:11434/v1',
    'http://10.0.0.5/v1',
    'http://127.0.0.1.example/v1',
    'http://localhost.example/v1',
    'http://models.localhost/v1',
    'http://localhost./v1',
    'http://0.0.0.0:8080/v1',
  ])('begins with https for any other computer: %s', (address) => {
    let error: unknown;
    try {
      requestAddress(address, OPENAI_ADDRESS);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(ModelConfigError);
    expect((error as Error).message).toBe(
      'the address of the API must begin with https://, unless the server is on this computer',
    );
  });
});

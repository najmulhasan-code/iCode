import { describe, expect, it } from 'vitest';
import { endpointId } from './endpoint.js';
import { ModelConfigError } from './model.js';

describe('endpointId', () => {
  it.each([
    ['https://api.example.com', 'https://api.example.com'],
    ['https://api.example.com/', 'https://api.example.com'],
    ['https://api.example.com/v1', 'https://api.example.com/v1'],
    ['https://api.example.com/v1/', 'https://api.example.com/v1'],
    ['https://api.example.com/v1///', 'https://api.example.com/v1'],
    ['HTTPS://API.Example.COM/v1', 'https://api.example.com/v1'],
    ['https://api.example.com:443/v1', 'https://api.example.com/v1'],
    ['http://api.example.com:80', 'http://api.example.com'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
    ['http://[::1]:8080/v1', 'http://[::1]:8080/v1'],
  ])('writes %s as %s', (address, written) => {
    expect(endpointId(address)).toBe(written);
  });

  it('keeps the case of the path, which a server may tell apart', () => {
    expect(endpointId('https://api.example.com/Team/V1')).toBe('https://api.example.com/Team/V1');
  });

  it.each([
    ['a user name and a password', 'https://someone:PRIVATE_PASSWORD@api.example.com/v1'],
    ['a user name alone', 'https://PRIVATE_USER@api.example.com/v1'],
    ['a query', 'https://api.example.com/v1?key=PRIVATE_KEY'],
    ['a fragment', 'https://api.example.com/v1#PRIVATE_FRAGMENT'],
    ['all of them', 'https://u:PRIVATE_PASSWORD@api.example.com/v1/?key=PRIVATE_KEY#PRIVATE_X'],
  ])('leaves out %s', (_name, address) => {
    const written = endpointId(address);
    expect(written).toBe('https://api.example.com/v1');
    expect(written).not.toContain('PRIVATE');
  });

  it('gives one form to every way of writing the same address', () => {
    const forms = [
      'https://api.example.com/v1',
      'https://api.example.com/v1/',
      'https://API.example.com:443/v1',
      'https://user:secret@api.example.com/v1?x=1',
    ].map(endpointId);
    expect(new Set(forms).size).toBe(1);
  });

  it('tells addresses apart that differ in scheme, host, port or path', () => {
    const forms = [
      'https://api.example.com/v1',
      'http://api.example.com/v1',
      'https://api.example.org/v1',
      'https://api.example.com:8443/v1',
      'https://api.example.com/v2',
      'https://api.example.com',
    ].map(endpointId);
    expect(new Set(forms).size).toBe(forms.length);
  });

  it('is the same when applied to its own result', () => {
    for (const address of ['https://u:p@API.example.com:443/v1/?q=1', 'http://127.0.0.1:8080/']) {
      const once = endpointId(address);
      expect(endpointId(once)).toBe(once);
    }
  });

  it.each([
    ['nothing', ''],
    ['words', 'not an address'],
    ['an address without a scheme', 'api.example.com/v1'],
    ['another scheme', 'ftp://api.example.com/v1'],
    ['a file', 'file:///C:/secret.txt'],
  ])('refuses %s, in words that are safe to show', (_name, address) => {
    expect(() => endpointId(address)).toThrow(ModelConfigError);
    try {
      endpointId(address);
    } catch (error) {
      expect((error as Error).message).not.toContain(address === '' ? 'undefined' : address);
    }
  });
});

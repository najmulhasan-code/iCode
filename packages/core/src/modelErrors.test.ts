import { describe, expect, it } from 'vitest';
import { redact } from './modelErrors.js';

describe('removing credentials from outside text', () => {
  it('removes the key in use and anything that begins as a known key does', () => {
    const long = 'a'.repeat(20);
    const said = `bad key k-in-use, also sk-${long}, gsk_${long}, xai-${long}, fw_${long}, csk-${long}, AIza${long}`;

    expect(redact(said, 'k-in-use')).toBe(
      'bad key [redacted], also [redacted], [redacted], [redacted], [redacted], [redacted], [redacted]',
    );
    // Short words with such a beginning stay.
    expect(redact('see fw_docs', '')).toBe('see fw_docs');
  });
});

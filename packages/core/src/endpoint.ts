import { ModelConfigError } from './model.js';

/** Longer than any real address. A written form is kept with every block of a reply. */
const MAX_ADDRESS_LENGTH = 2048;

/**
 * The one written form of an API address: its scheme, host, port and path.
 *
 * A provider's blocks go back only to the address that wrote them, so the
 * address is compared and, later, saved with a conversation. The same address
 * must therefore always be written the same way, or a block would be withheld
 * from the address it came from.
 *
 * The scheme and the host are lower case, a default port is left out, the
 * path ends without a slash, and the letters of a percent escape are capital.
 * The path otherwise keeps its case, which a server may tell apart. Two ways
 * of writing one address that this does not bring together, such as a host
 * with and without a final dot, count as two addresses: a block is then sent
 * as text, which is the safe direction.
 *
 * An address with a user name, a password, a query or a fragment is refused.
 * They would be secrets or would not be part of the address at all, and a
 * request built on such an address does not reach the path it was meant for.
 * The host and the path are kept as they are: an address whose path holds a
 * token is written with it.
 *
 * @param what Names the address in a refusal, such as where it was set.
 * @throws ModelConfigError with words that are safe to show and never repeat the address.
 */
export function endpointId(address: string, what = 'the address of the API'): string {
  if (address.length > MAX_ADDRESS_LENGTH) {
    throw new ModelConfigError(`${what} is too long`);
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new ModelConfigError(`${what} is not a valid URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ModelConfigError(`${what} must begin with https:// or http://`);
  }
  // The text itself is searched for a query or a fragment: an empty one, as
  // in "https://host/v1?", leaves no trace in the parsed address.
  if (
    url.username !== '' ||
    url.password !== '' ||
    address.includes('?') ||
    address.includes('#')
  ) {
    throw new ModelConfigError(
      `${what} must not hold a user name, a password, a query or a fragment`,
    );
  }
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());
  // `host` is the lower-case host with the port, unless the port is the default.
  const written = `${url.protocol}//${url.host}${path}`;
  // The written form can be longer than what was given, where letters are
  // escaped. It must itself be an address this function takes, or what is
  // written once could not be read again.
  if (written.length > MAX_ADDRESS_LENGTH) {
    throw new ModelConfigError(`${what} is too long`);
  }
  return written;
}

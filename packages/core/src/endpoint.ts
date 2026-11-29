import { ModelConfigError } from './model.js';

/**
 * The one written form of an API address: its scheme, host, port and path.
 *
 * A provider's blocks go back only to the address that wrote them, so the
 * address is compared and, later, saved with a conversation. Two things
 * follow. The same address must always be written the same way, or a block
 * would be withheld from the address it came from. And nothing secret may be
 * part of it: a user name, a password, a query and a fragment are left out.
 *
 * The scheme and the host are lower case, a default port is left out, and a
 * path ends without a slash. The path keeps its case, which a server may tell
 * apart.
 *
 * @throws ModelConfigError when the address is not a web address.
 */
export function endpointId(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new ModelConfigError('the address of the API is not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ModelConfigError('the address of the API must begin with https:// or http://');
  }
  // `host` is the lower-case host with the port, unless the port is the default.
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

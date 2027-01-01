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

/** The address of each company's own API, written out. */
export const ANTHROPIC_ADDRESS = 'https://api.anthropic.com';
export const OPENAI_ADDRESS = 'https://api.openai.com/v1';

/** Whether a host is this computer itself. */
function isThisComputer(host: string): boolean {
  return (
    // No name below it: who answers for such a name is the resolver's to say.
    host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * The address the requests of a model are sent to, in its written form.
 *
 * It is always stated: the one that was given, else the company's own. The
 * provider libraries would otherwise take an address from the environment,
 * and a key would go where a variable of the computer points, which nobody
 * chose for that key.
 *
 * A key travels with every request, so the address begins with https://.
 * Only a server on this computer may be reached without it.
 *
 * @param own The company's own address, used when none was given.
 * @throws ModelConfigError with words that are safe to show and never repeat the address.
 */
export function requestAddress(given: string | undefined, own: string): string {
  const written = endpointId(given ?? own);
  if (written.startsWith('http://') && !isThisComputer(new URL(written).hostname)) {
    throw new ModelConfigError(
      'the address of the API must begin with https://, unless the server is on this computer',
    );
  }
  return written;
}

/**
 * What every request of a model is made with. A request that is answered
 * with a redirect fails: the key is for the address it was given for, and
 * goes to no other that a server names.
 */
export const REQUEST_OPTIONS = { redirect: 'error' } as const;

/**
 * What the provider libraries read from the environment when a client is
 * made: an address, headers that are sent with every request and can take
 * the place of the key, and names of an account.
 */
const LIBRARY_VARIABLES = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_BASE_URL',
  'OPENAI_CUSTOM_HEADERS',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
] as const;

/**
 * Makes a client of a provider library with nothing taken from the
 * environment: a request then carries the key it was made with, to the
 * address it was made for, and nothing a variable of the computer adds.
 * The variables are put back at once, for the commands the person runs.
 */
export function apartFromEnvironment<T>(make: () => T): T {
  const kept = LIBRARY_VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of LIBRARY_VARIABLES) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete process.env[name];
  }
  try {
    return make();
  } finally {
    for (const [name, value] of kept) {
      if (value !== undefined) {
        process.env[name] = value;
      }
    }
  }
}

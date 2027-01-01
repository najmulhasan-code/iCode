// The rules for a key and for the address it is sent to. They are plain
// functions with nothing of the editor in them, so that the page a key is
// typed in and the extension that saves it go by the very same rules. The
// extension checks again whatever a page sends.

/** The address of each company's own API, written out. */
export const ANTHROPIC_ADDRESS = 'https://api.anthropic.com';
export const OPENAI_ADDRESS = 'https://api.openai.com/v1';

/** The longest key, address and name of a key that are taken. */
export const MAX_KEY = 512;
export const MAX_LABEL = 60;
export const MAX_ADDRESS = 2048;

/** Whether a host is this computer itself. No name below localhost: a resolver answers for those. */
export function isThisComputer(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Letters, digits and signs of the plain alphabet, with no space and nothing unseen. */
export const PLAIN = /^[!-~]+$/;
/** What cannot be seen, or breaks a line. */
export const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u2800\u3164\uFFA0]/u;
/** The longest name a host has. */
const MAX_HOST = 253;

/**
 * What is wrong with the address of a server a person typed, or nothing.
 *
 * An address is taken only when the host a person reads in it is the host
 * a request goes to. A letter of another alphabet, a sign that looks like
 * a slash or a number written another way can make the two differ, so the
 * address is plain characters, and its host is spelled as it is read here.
 */
export function addressProblem(typed: string): string | undefined {
  const address = typed.trim();
  const begins = /^(https?):\/\/([^/]*)/i.exec(address);
  if (begins === null) {
    return 'The address of a server begins with https://.';
  }
  if (!PLAIN.test(address) || address.includes('\\')) {
    return 'The address of a server is written in plain letters, digits and signs, without spaces.';
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'This is not the address of a server.';
  }
  if (
    address.length > MAX_ADDRESS ||
    address.includes('@') ||
    url.username !== '' ||
    url.password !== '' ||
    address.includes('?') ||
    address.includes('#')
  ) {
    return 'The address of a server holds no user name, password, query or fragment.';
  }
  if (url.hostname === '' || url.hostname.length > MAX_HOST) {
    return 'This is not the address of a server.';
  }
  const written = (begins[2] ?? '').toLowerCase();
  const usual = url.protocol === 'https:' ? '443' : '80';
  if (written !== url.host && written !== `${url.host}:${usual}`) {
    return `This would be sent to ${url.host}. Write the host that way if you mean it.`;
  }
  // The key travels with every request. The core refuses the same.
  if (url.protocol === 'http:' && !isThisComputer(url.hostname)) {
    return 'The address of a server begins with https://, unless the server is on this computer.';
  }
  return undefined;
}

/**
 * An address as it is kept: without spaces around it, without slashes at
 * its end, and with its beginning and its host in small letters, which is
 * how they are read anyway.
 */
export function writtenAddress(typed: string): string {
  const address = typed.trim().replace(/\/+$/, '');
  const begins = /^https?:\/\/[^/]*/i.exec(address);
  return begins === null ? address : `${begins[0].toLowerCase()}${address.slice(begins[0].length)}`;
}

/** The host of an address, and never more of it: a path could hold a name. */
export function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return 'the server';
  }
}

/** What is said below the field a key is typed in. */
export interface KeyWords {
  readonly words: string;
  /** Whether what is typed can be taken as a key. */
  readonly ok: boolean;
}

/** The company a key is of, as far as the way it begins says. */
export type KeyOwner = 'anthropic' | 'openai';

/**
 * Whose key this is, from the way it begins, or nothing when that does not
 * say. Only beginnings that one company alone uses count: a plain `sk-` is
 * used by several, and a guess would send a key to the wrong one.
 */
export function keyOwner(key: string): KeyOwner | undefined {
  const text = key.trim();
  if (text.startsWith('sk-ant-')) {
    return 'anthropic';
  }
  // Keys that can ask a model. A key for managing an account is not one.
  if (['sk-proj-', 'sk-svcacct-'].some((start) => text.startsWith(start))) {
    return 'openai';
  }
  return undefined;
}

/**
 * Providers whose servers take requests in the format of OpenAI, each with
 * the address its own documentation gives, and the beginning all its keys
 * have, where that is known. A key with such a beginning is taken as the
 * provider's own and sent nowhere else. The keys of Together AI have no
 * known beginning, and those of DeepSeek begin as some of OpenAI's do, so
 * for these the person says whose a key is.
 */
export const KNOWN_SERVERS: Record<
  'openrouter' | 'groq' | 'together' | 'fireworks' | 'cerebras' | 'deepseek' | 'xai' | 'gemini',
  { readonly name: string; readonly address: string; readonly starts?: string }
> = {
  openrouter: { name: 'OpenRouter', address: 'https://openrouter.ai/api/v1', starts: 'sk-or-v1-' },
  groq: { name: 'Groq', address: 'https://api.groq.com/openai/v1', starts: 'gsk_' },
  together: { name: 'Together AI', address: 'https://api.together.ai/v1' },
  fireworks: {
    name: 'Fireworks AI',
    address: 'https://api.fireworks.ai/inference/v1',
    starts: 'fw_',
  },
  cerebras: { name: 'Cerebras', address: 'https://api.cerebras.ai/v1', starts: 'csk-' },
  deepseek: { name: 'DeepSeek', address: 'https://api.deepseek.com' },
  xai: { name: 'xAI', address: 'https://api.x.ai/v1', starts: 'xai-' },
  // The classic form of a key of a Google API, which goes to Google whichever
  // API it is for. Keys in Google's newer form are not recognised, and are
  // placed by the person.
  gemini: {
    name: 'Google Gemini',
    address: 'https://generativelanguage.googleapis.com/v1beta/openai',
    starts: 'AIza',
  },
};
export type KnownServer = keyof typeof KNOWN_SERVERS;

/** The provider a key is of by how it begins, among those above, or nothing. */
export function keyServer(key: string): KnownServer | undefined {
  const text = key.trim();
  return (Object.keys(KNOWN_SERVERS) as KnownServer[]).find((one) => {
    const starts = KNOWN_SERVERS[one].starts;
    return starts !== undefined && text.startsWith(starts) && text.length > starts.length;
  });
}

/** Where a key that is not recognised belongs, as the person says. */
export const KEY_PLACES = [
  'openai',
  ...(Object.keys(KNOWN_SERVERS) as KnownServer[]),
  'openai-server',
  'anthropic-server',
] as const;
export type KeyPlace = 'openai' | KnownServer | 'openai-server' | 'anthropic-server';

/** The address a place stands for by itself, or nothing for a server whose address is typed. */
export function placeAddress(place: KeyPlace): string | undefined {
  if (place === 'openai') {
    return OPENAI_ADDRESS;
  }
  if (place === 'openai-server' || place === 'anthropic-server') {
    return undefined;
  }
  return KNOWN_SERVERS[place].address;
}

/** The name of the provider whose own address this is, when it is one. */
export function providerName(address: string): string | undefined {
  if (address === ANTHROPIC_ADDRESS) {
    return 'Anthropic';
  }
  if (address === OPENAI_ADDRESS) {
    return 'OpenAI';
  }
  return Object.values(KNOWN_SERVERS).find((one) => one.address === address)?.name;
}

/** What is said of a key while it is typed. Never a part of it. */
export function keyWords(typed: string): KeyWords {
  const key = typed.trim();
  if (key === '') {
    return { words: '', ok: false };
  }
  if (key.length > MAX_KEY) {
    return { words: 'Too long for an API key.', ok: false };
  }
  // A line of a settings file, or a key in quotes, is not a key: what
  // stands around the key would be sent with it, and would hide whose it
  // is. An equals sign is part of a key only at its end.
  // Nor is anything that cannot be seen: every key is plain characters.
  if (!/^[!-~]+$/.test(key) || /["'`]/.test(key) || /=(?!=*$)/.test(key) || /.sk-ant-/.test(key)) {
    return { words: 'Paste only the key, without quotes or spaces.', ok: false };
  }
  if (key.startsWith('sk-admin-')) {
    return {
      words: 'This is an OpenAI admin key. It cannot be used to chat.',
      ok: false,
    };
  }
  const owner = keyOwner(key);
  if (owner === 'anthropic') {
    return {
      words: `Anthropic key. Sent only to ${hostOf(ANTHROPIC_ADDRESS)}.`,
      ok: true,
    };
  }
  if (owner === 'openai') {
    return {
      words: `OpenAI key. Sent only to ${hostOf(OPENAI_ADDRESS)}.`,
      ok: true,
    };
  }
  const server = keyServer(key);
  if (server !== undefined) {
    const { name, address } = KNOWN_SERVERS[server];
    return { words: `${name} key. Sent only to ${hostOf(address)}.`, ok: true };
  }
  return {
    words: 'Choose the provider of this key.',
    ok: true,
  };
}

/** What is wrong with a name a person gave a saved key, or nothing. */
export function labelProblem(typed: string): string | undefined {
  const label = typed.trim();
  if (label === '') {
    return 'A name has at least one character.';
  }
  if (label.length > MAX_LABEL) {
    return `A name has at most ${String(MAX_LABEL)} characters.`;
  }
  if (UNSEEN.test(label)) {
    return 'A name is one line of plain text.';
  }
  // A key pasted into the wrong field would be shown in clear ever after.
  const server = keyServer(label);
  // A name such as gsk_team is a name. What runs on as long as a key is not.
  const longAsKey =
    server !== undefined && label.length >= (KNOWN_SERVERS[server].starts ?? '').length + 16;
  if (/^sk-/i.test(label) || keyOwner(label) !== undefined || longAsKey) {
    return 'This looks like a key. A name is a word of your own.';
  }
  return undefined;
}

/**
 * What is wrong with a name for the key of one host, or nothing. Beyond
 * what holds for every name, a name may not read as another place than the
 * one the key goes to: the name of a company, or what looks like a host,
 * is taken only for a key of that company or that host.
 */
export function nameProblem(typed: string, host: string): string | undefined {
  const wrong = labelProblem(typed);
  if (wrong !== undefined) {
    return wrong;
  }
  const name = typed.trim().toLowerCase();
  const letters = (text: string): string => text.toLowerCase().replace(/[^a-z]/g, '');
  const own: Record<string, string> = {
    anthropic: hostOf(ANTHROPIC_ADDRESS),
    openai: hostOf(OPENAI_ADDRESS),
    ...Object.fromEntries(
      Object.values(KNOWN_SERVERS).map((one) => [letters(one.name), hostOf(one.address)]),
    ),
    // The single words a person reads as these providers.
    google: hostOf(KNOWN_SERVERS.gemini.address),
    gemini: hostOf(KNOWN_SERVERS.gemini.address),
    fireworks: hostOf(KNOWN_SERVERS.fireworks.address),
    grok: hostOf(KNOWN_SERVERS.xai.address),
  };
  const company = Object.keys(own).find((one) => letters(name) === one);
  const likeHost = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/.test(name);
  if ((company !== undefined && own[company] !== host) || (likeHost && name !== host)) {
    return `This key goes to ${host}. Choose a name that does not read as another place.`;
  }
  return undefined;
}

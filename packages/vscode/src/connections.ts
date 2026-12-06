import { MODEL_PROVIDERS, type ModelProvider } from '@icode/protocol';

// The keys a person has saved. Each is kept as one record in the secret
// storage of the editor: the key together with the provider and the full
// address it is for. A key is only ever read as part of its record, so it
// cannot be paired with another address by a change made somewhere else.
//
// There is no list that is written as a whole: the records themselves are
// the list. Two windows that save at the same moment each write a record of
// their own, and neither can lose the other's.
//
// The name a person reads and the model last chosen decide nothing about
// where a key goes. Each is kept as an entry of its own in the same storage,
// because that storage writes every entry by itself: the other storage of
// the editor writes all its values as one block, and a value written there
// can be lost when another is written at the same moment. Which record is
// in use is chosen in each window.

/** The address of each company's own API, written out. */
export const ANTHROPIC_ADDRESS = 'https://api.anthropic.com';
export const OPENAI_ADDRESS = 'https://api.openai.com/v1';

/** The longest key, address, name and model name that are taken. */
export const MAX_KEY = 512;
const MAX_ADDRESS = 2048;
export const MAX_LABEL = 60;
const MAX_MODEL = 200;

const RECORD = 'icode.connection.';
/** Beside the records, and named so that neither is read as a record. */
const LABEL = 'icode.connectionLabel.';
const MODEL = 'icode.connectionModel.';
const IN_USE = 'icode.connection.inUse';
const LAST_USED = 'icode.connection.lastUsed';
/** Where the two keys of earlier versions are kept, by provider. */
const OLD = 'icode.apiKey.';

/** A saved key with what it is for. */
export interface Connection {
  readonly id: string;
  readonly provider: ModelProvider;
  /** The full address the key is sent to, and no other. */
  readonly address: string;
  readonly key: string;
}

/** A saved key as it may be shown: everything but the key. */
export interface ConnectionInfo {
  readonly id: string;
  readonly provider: ModelProvider;
  readonly address: string;
  /** The name a person reads. */
  readonly label: string;
  /** The model last chosen with this key. */
  readonly model?: string;
}

/** A key that an earlier version saved, which has no address of its own yet. */
export interface OldKey {
  readonly provider: ModelProvider;
  /**
   * The address the settings of that version name for this provider, when
   * it is the provider they name. It is a suggestion for the person to
   * confirm, and nothing is sent to it before they have.
   */
  readonly suggested?: string;
}

/** A place that keeps one text for each name. */
interface Kept {
  get(name: string): unknown;
  update(name: string, value: unknown): PromiseLike<void>;
}

/** What the saved keys need of the editor. */
export interface ConnectionHost {
  readonly secrets: {
    get(name: string): PromiseLike<string | undefined>;
    store(name: string, value: string): PromiseLike<void>;
    delete(name: string): PromiseLike<void>;
    keys(): PromiseLike<readonly string[]>;
  };
  /** Kept for this person, in every window. No project can write it. */
  readonly shared: Kept;
  /** Kept for the project that is open in this window. No project can write it either. */
  readonly here: Kept;
  /** An id that was never used before. */
  newId(): string;
  /** What the settings of an earlier version name. Read only to suggest. */
  oldSettings(): { provider: ModelProvider; baseUrl?: string; model?: string };
}

/** Whether a host is this computer itself. No name below localhost: a resolver answers for those. */
function isThisComputer(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Letters, digits and signs of the plain alphabet, with no space and nothing unseen. */
const PLAIN = /^[!-~]+$/;
/** What cannot be seen, or breaks a line. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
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

/** The company's own address of a provider. */
export function ownAddress(provider: ModelProvider): string {
  return provider === 'anthropic' ? ANTHROPIC_ADDRESS : OPENAI_ADDRESS;
}

/** The name a saved key gets when the person gave none. */
function nameFor(provider: ModelProvider, address: string): string {
  if (provider === 'anthropic' && address === ANTHROPIC_ADDRESS) {
    return 'Anthropic';
  }
  if (provider === 'openai-compatible' && address === OPENAI_ADDRESS) {
    return 'OpenAI';
  }
  return hostOf(address).slice(0, MAX_LABEL - 4);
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
  return undefined;
}

function isText(value: unknown, most: number): value is string {
  return typeof value === 'string' && value !== '' && value.length <= most;
}

/** A key as it may be saved: plain characters only, so nothing unseen travels with it. */
function isKey(value: unknown): value is string {
  return isText(value, MAX_KEY) && PLAIN.test(value);
}

/** The name of a model as it may be kept. */
function isModel(value: unknown): value is string {
  return isText(value, MAX_MODEL) && !UNSEEN.test(value);
}

/** The record a secret holds, when it is one that can be used. */
function readRecord(id: string, text: string | undefined): Connection | undefined {
  if (text === undefined) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { v, id: own, provider, address, key } = value as Record<string, unknown>;
  const known = MODEL_PROVIDERS.find((one) => one === provider);
  if (
    v !== 1 ||
    own !== id ||
    known === undefined ||
    !isText(address, MAX_ADDRESS) ||
    addressProblem(address) !== undefined ||
    writtenAddress(address) !== address ||
    !isText(key, MAX_KEY)
  ) {
    return undefined;
  }
  return { id, provider: known, address, key };
}

/** A new id as a record may be named by: made here, of plain characters only. */
function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-z-]{8,64}$/.test(value);
}

/** The saved keys of a person, and the one in use in this window. */
export class Connections {
  readonly #host: ConnectionHost;
  /** Chosen in this window: an id, nothing on purpose, or not chosen yet. */
  #chosen: string | null | undefined;

  constructor(host: ConnectionHost) {
    this.#host = host;
  }

  /** What is kept beside a record. A value that cannot be read is nothing. */
  async #beside(name: string): Promise<string | undefined> {
    try {
      return await this.#host.secrets.get(name);
    } catch {
      return undefined;
    }
  }

  async #info(record: Connection): Promise<ConnectionInfo> {
    const label = await this.#beside(`${LABEL}${record.id}`);
    const model = await this.#beside(`${MODEL}${record.id}`);
    return {
      id: record.id,
      provider: record.provider,
      address: record.address,
      label:
        isText(label, MAX_LABEL) && labelProblem(label) === undefined
          ? label
          : nameFor(record.provider, record.address),
      ...(isModel(model) ? { model } : {}),
    };
  }

  /** One record, read now. A record that is gone or cannot be used is nothing. */
  async #read(id: string): Promise<Connection | undefined> {
    if (!isId(id)) {
      return undefined;
    }
    return readRecord(id, await this.#host.secrets.get(`${RECORD}${id}`));
  }

  /** Every saved key that can be used, by name. */
  async list(): Promise<ConnectionInfo[]> {
    const names = await this.#host.secrets.keys();
    const found: ConnectionInfo[] = [];
    for (const name of names) {
      if (name.startsWith(RECORD)) {
        const record = await this.#read(name.slice(RECORD.length));
        if (record !== undefined) {
          found.push(await this.#info(record));
        }
      }
    }
    return found.sort(
      (a, b) => a.label.localeCompare(b.label, 'en') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  /** The id in use in this window, whether or not its record is still there. */
  #inUseId(): string | undefined {
    if (this.#chosen === undefined) {
      // What was in use in this project, else what the person used last.
      const here = this.#host.here.get(IN_USE);
      const last = this.#host.shared.get(LAST_USED);
      this.#chosen = isId(here) ? here : isId(last) ? last : null;
    }
    return this.#chosen ?? undefined;
  }

  /**
   * The saved key in use in this window, read now, with the model last
   * chosen for it. Nothing when none is in use or its record is gone: no
   * other key is ever taken in its place.
   */
  async inUse(): Promise<{ connection: Connection; info: ConnectionInfo } | undefined> {
    const id = this.#inUseId();
    const connection = id === undefined ? undefined : await this.#read(id);
    return connection === undefined
      ? undefined
      : { connection, info: await this.#info(connection) };
  }

  /** Makes a saved key the one in use in this window. One that is gone is not taken. */
  async use(id: string): Promise<boolean> {
    if ((await this.#read(id)) === undefined) {
      return false;
    }
    this.#chosen = id;
    // Kept for the next time. A failure of that changes nothing now.
    await Promise.resolve(this.#host.here.update(IN_USE, id)).catch(() => undefined);
    await Promise.resolve(this.#host.shared.update(LAST_USED, id)).catch(() => undefined);
    return true;
  }

  /** Leaves no saved key in use in this window. */
  useNone(): void {
    this.#chosen = null;
  }

  /**
   * Saves a key for an address as a record of its own. Nothing that was
   * saved before is changed. The record is read back before it counts, and
   * one that does not read back as it was written is taken away again.
   *
   * @throws when the record could not be written or read back. Then nothing new is listed.
   */
  async add(
    provider: ModelProvider,
    address: string,
    key: string,
    model?: string,
  ): Promise<ConnectionInfo> {
    const written = writtenAddress(address);
    if (addressProblem(written) !== undefined || !isKey(key)) {
      throw new Error('not a key and an address that can be saved');
    }
    const taken = new Set((await this.list()).map((one) => one.label));
    const id = this.#host.newId();
    if (!isId(id)) {
      throw new Error('no id');
    }
    const name = `${RECORD}${id}`;
    if ((await this.#host.secrets.get(name)) !== undefined) {
      throw new Error('the id is in use');
    }
    await this.#host.secrets.store(
      name,
      JSON.stringify({ v: 1, id, provider, address: written, key }),
    );
    const record = await this.#read(id);
    if (record?.key !== key || record.address !== written || record.provider !== provider) {
      // Only what was written just now, under an id nothing else has.
      await Promise.resolve(this.#host.secrets.delete(name)).catch(() => undefined);
      throw new Error('the record could not be read back');
    }
    // A name that tells it from the others. It decides nothing.
    const base = nameFor(provider, written);
    let label = base;
    for (let count = 2; taken.has(label); count += 1) {
      label = `${base} ${String(count)}`;
    }
    const beside = async (kept: string, value: string): Promise<void> => {
      // The key is saved by now. A failure here leaves it with its plain name.
      await Promise.resolve(this.#host.secrets.store(`${kept}${id}`, value)).catch(() => undefined);
    };
    if (label !== base) {
      await beside(LABEL, label);
    }
    if (isModel(model)) {
      await beside(MODEL, model);
    }
    return this.#info(record);
  }

  /**
   * Removes a saved key, because the person said so. When it was in use
   * here, nothing is in use afterwards.
   *
   * @throws when the record could not be removed. Then it is still listed.
   */
  async remove(id: string): Promise<void> {
    if (!isId(id)) {
      return;
    }
    await this.#host.secrets.delete(`${RECORD}${id}`);
    if (this.#inUseId() === id) {
      this.#chosen = null;
    }
    const forget = async (kept: Kept, name: string): Promise<void> => {
      if (kept.get(name) === id) {
        await Promise.resolve(kept.update(name, undefined)).catch(() => undefined);
      }
    };
    await forget(this.#host.here, IN_USE);
    await forget(this.#host.shared, LAST_USED);
    for (const kept of [LABEL, MODEL]) {
      await Promise.resolve(this.#host.secrets.delete(`${kept}${id}`)).catch(() => undefined);
    }
  }

  /** Gives a saved key another name. */
  async rename(id: string, label: string): Promise<void> {
    if ((await this.#read(id)) === undefined || labelProblem(label) !== undefined) {
      return;
    }
    await this.#host.secrets.store(`${LABEL}${id}`, label.trim());
  }

  /** Keeps the model the person chose with a saved key. */
  async keepModel(id: string, model: string): Promise<void> {
    if ((await this.#read(id)) === undefined || !isModel(model)) {
      throw new Error('the key is no longer saved');
    }
    await this.#host.secrets.store(`${MODEL}${id}`, model);
  }

  /** The keys an earlier version saved that have no address of their own yet. */
  async oldKeys(): Promise<OldKey[]> {
    const settings = this.#host.oldSettings();
    const found: OldKey[] = [];
    for (const provider of MODEL_PROVIDERS) {
      const key = await this.#host.secrets.get(`${OLD}${provider}`);
      if (isText(key, MAX_KEY)) {
        const address = writtenAddress(settings.baseUrl ?? ownAddress(provider));
        found.push({
          provider,
          // Only for the provider the settings name: the address of the
          // other one is not known, and is not guessed.
          ...(settings.provider === provider && addressProblem(address) === undefined
            ? { suggested: address }
            : {}),
        });
      }
    }
    return found;
  }

  /**
   * Gives a key of an earlier version the address the person said it
   * belongs to. It becomes a record like any other, and only when that
   * record has been read back is the old copy removed.
   *
   * @throws when it could not be saved. Then the old key is as it was.
   */
  async keepOldKey(provider: ModelProvider, address: string): Promise<ConnectionInfo> {
    const key = await this.#host.secrets.get(`${OLD}${provider}`);
    if (!isText(key, MAX_KEY)) {
      throw new Error('no key of an earlier version');
    }
    const settings = this.#host.oldSettings();
    const written = writtenAddress(address);
    // The model of the settings belongs to the place they name, and to no other.
    const same =
      settings.provider === provider &&
      writtenAddress(settings.baseUrl ?? ownAddress(provider)) === written;
    const added = await this.add(provider, written, key, same ? settings.model : undefined);
    await Promise.resolve(this.#host.secrets.delete(`${OLD}${provider}`)).catch(() => undefined);
    return added;
  }

  /** Removes a key of an earlier version, because the person said so. */
  async removeOldKey(provider: ModelProvider): Promise<void> {
    await this.#host.secrets.delete(`${OLD}${provider}`);
  }
}

import { MODEL_PROVIDERS, type ModelProvider } from '@icode/protocol';
import {
  ANTHROPIC_ADDRESS,
  MAX_ADDRESS,
  MAX_KEY,
  MAX_LABEL,
  OPENAI_ADDRESS,
  PLAIN,
  UNSEEN,
  addressProblem,
  hostOf,
  nameProblem,
  writtenAddress,
  providerName,
  KNOWN_SERVERS,
  isThisComputer,
  keyServer,
} from './keyRules';
import { keyOwner } from '../panelProtocol';
import { type Environment, KEY_VARIABLES, environmentKey } from './environmentKeys';
import { NO_KEY } from '../providers/localServers';

export {
  ANTHROPIC_ADDRESS,
  MAX_KEY,
  MAX_LABEL,
  labelProblem,
  OPENAI_ADDRESS,
  addressProblem,
  hostOf,
  writtenAddress,
} from './keyRules';

// The keys a person has saved. Each is kept as one record in the secret
// storage of the editor: the key together with the provider and the full
// address it is for. A key is only ever read as part of its record, so it
// cannot be paired with another address by a change made somewhere else.
//
// There is no list that is written as a whole: the records themselves are
// the list. Two windows that save at the same moment each write a record of
// their own, and neither can lose the other's.
//
// A record for a server on this computer may hold no key at all: such a
// server needs none, and is sent a word in place of one.
//
// A record can also name a variable of the environment in place of a key:
// the key is then read from that variable each time, and the record is
// used only while the variable still gives the same provider and address.
//
// The name a person reads and the model last chosen decide nothing about
// where a key goes. Each is kept as an entry of its own in the same storage,
// because that storage writes every entry by itself: the other storage of
// the editor writes all its values as one block, and a value written there
// can be lost when another is written at the same moment. Which record is
// in use is chosen in each window.

/** The longest key, address, name and model name that are taken. */
const MAX_MODEL = 200;

const RECORD = 'icode.connection.';
/** Beside the records, and named so that neither is read as a record. */
const LABEL = 'icode.connectionLabel.';
const MODEL = 'icode.connectionModel.';
const HIDDEN = 'icode.connectionHidden.';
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
  /** The variable the key is read from, for a key that is not saved itself. */
  readonly from?: string;
  /** Set for a server on this computer that needs no key. */
  readonly keyless?: true;
}

/** A saved key as it may be shown: everything but the key. */
export interface ConnectionInfo {
  readonly id: string;
  readonly provider: ModelProvider;
  readonly address: string;
  /** The name a person reads. */
  readonly label: string;
  /** Set when the models of this key are left out of the list of models. */
  readonly hidden?: true;
  /** The model last chosen with this key. */
  readonly model?: string;
  /** The variable the key is read from, for a key that is not saved itself. */
  readonly from?: string;
  /** Set for a server on this computer that needs no key. */
  readonly keyless?: true;
  /**
   * Why a key read from a variable cannot be used now: the variable is not
   * set, or gives another place. Such a record is listed, so that it can be
   * seen and removed, and is used for nothing.
   */
  readonly waiting?: string;
}

/** A key found in the environment that is not in use yet, or why it cannot be. */
export type FoundKey =
  | {
      readonly variable: string;
      readonly provider: ModelProvider;
      readonly address: string;
      /** The name it would get. */
      readonly label: string;
      /** The variable that set the address in place of the provider's own, when one did. */
      readonly base?: string;
    }
  | { readonly variable: string; readonly problem: string };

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
  /** The environment of the editor, read each time a key in it is needed. */
  environment?(): Environment;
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
  const named = provider === 'openai-compatible' ? providerName(address) : undefined;
  if (named !== undefined && named !== 'Anthropic') {
    return named;
  }
  return hostOf(address).slice(0, MAX_LABEL - 4);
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

/** A record as it is stored: a key, or the variable the key is read from. */
interface Stored {
  readonly id: string;
  readonly provider: ModelProvider;
  readonly address: string;
  readonly key?: string;
  readonly from?: string;
  readonly keyless?: true;
}

/** Whether an address is on this computer. */
function isLocal(address: string): boolean {
  try {
    return isThisComputer(new URL(address).hostname);
  } catch {
    return false;
  }
}

/** The key a stored record gives now, or why it gives none. */
function resolve(stored: Stored, environment: Environment): Connection | { waiting: string } {
  const { id, provider, address, key, from } = stored;
  if (stored.keyless === true) {
    return { id, provider, address, key: NO_KEY, keyless: true };
  }
  if (from === undefined) {
    return { id, provider, address, key: key ?? '' };
  }
  // Used only while the variable gives the very provider and address the person said yes to.
  const now = environmentKey(from, environment);
  if (now === undefined) {
    return { waiting: `${from} is not set.` };
  }
  if (!('key' in now)) {
    return { waiting: now.problem };
  }
  if (now.provider !== provider || now.address !== address || !isKey(now.key)) {
    return { waiting: `${from} now goes to ${hostOf(now.address)}.` };
  }
  return { id, provider, address, key: now.key, from };
}

/** The record a secret holds, as it is stored, when it is one that is sound. */
function readRecord(id: string, text: string | undefined): Stored | undefined {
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
  const { v, id: own, provider, address, key, from, keyless } = value as Record<string, unknown>;
  const known = MODEL_PROVIDERS.find((one) => one === provider);
  if (
    v !== 1 ||
    own !== id ||
    known === undefined ||
    !isText(address, MAX_ADDRESS) ||
    addressProblem(address) !== undefined ||
    writtenAddress(address) !== address
  ) {
    return undefined;
  }
  if (keyless !== undefined) {
    // Only a server on this computer, of OpenAI's format, and with nothing else in the record.
    return keyless === true &&
      key === undefined &&
      from === undefined &&
      known === 'openai-compatible' &&
      isLocal(address)
      ? { id, provider: known, address, keyless: true }
      : undefined;
  }
  if (key === undefined && typeof from === 'string' && Object.hasOwn(KEY_VARIABLES, from)) {
    return { id, provider: known, address, from };
  }
  if (from !== undefined || !isText(key, MAX_KEY)) {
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

  #environment(): Environment {
    return this.#host.environment?.() ?? {};
  }

  async #info(
    record: Pick<Stored, 'id' | 'provider' | 'address' | 'from' | 'keyless'>,
    waiting?: string,
  ): Promise<ConnectionInfo> {
    const label = await this.#beside(`${LABEL}${record.id}`);
    const model = await this.#beside(`${MODEL}${record.id}`);
    const hidden = await this.#beside(`${HIDDEN}${record.id}`);
    return {
      id: record.id,
      provider: record.provider,
      address: record.address,
      label:
        isText(label, MAX_LABEL) && nameProblem(label, hostOf(record.address)) === undefined
          ? label
          : nameFor(record.provider, record.address),
      ...(isModel(model) ? { model } : {}),
      ...(hidden === 'yes' ? { hidden: true as const } : {}),
      ...(record.from === undefined ? {} : { from: record.from }),
      ...(record.keyless === true ? { keyless: true as const } : {}),
      ...(waiting === undefined ? {} : { waiting }),
    };
  }

  /** One record, read now. A record that is gone or cannot be used is nothing. */
  async #read(id: string): Promise<Connection | undefined> {
    if (!isId(id)) {
      return undefined;
    }
    const stored = readRecord(id, await this.#host.secrets.get(`${RECORD}${id}`));
    if (stored === undefined) {
      return undefined;
    }
    const now = resolve(stored, this.#environment());
    return 'key' in now ? now : undefined;
  }

  /** Every saved key that can be used, by name. */
  async list(): Promise<ConnectionInfo[]> {
    const names = await this.#host.secrets.keys();
    const found: ConnectionInfo[] = [];
    for (const name of names) {
      const id = name.slice(RECORD.length);
      if (name.startsWith(RECORD) && isId(id)) {
        const stored = readRecord(id, await this.#host.secrets.get(name));
        if (stored !== undefined) {
          const now = resolve(stored, this.#environment());
          found.push(await this.#info(stored, 'waiting' in now ? now.waiting : undefined));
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
    given?: string,
  ): Promise<ConnectionInfo> {
    const written = writtenAddress(address);
    if (addressProblem(written) !== undefined || !isKey(key)) {
      throw new Error('not a key and an address that can be saved');
    }
    return this.#create(provider, written, { key }, model, given);
  }

  /**
   * Saves a record that reads its key from a variable of the environment,
   * for the provider and address the variable gives now. One that is
   * there already is given back as it is.
   *
   * @throws when the variable holds no key that can be used, or the record could not be written.
   */
  async link(variable: string, shownHost?: string): Promise<ConnectionInfo> {
    const now = environmentKey(variable, this.#environment());
    if (now === undefined || !('key' in now)) {
      throw new Error('no key that can be used in that variable');
    }
    if (shownHost !== undefined && hostOf(now.address) !== shownHost) {
      throw new Error('the variable gives another place than the one shown');
    }
    const all = await this.list();
    const there = all.find(
      (one) =>
        one.from === variable &&
        one.waiting === undefined &&
        one.address === now.address &&
        one.provider === now.provider,
    );
    if (there !== undefined) {
      return there;
    }
    const made = await this.#create(now.provider, now.address, { from: variable });
    // Records of this variable that wait are replaced by the new one.
    for (const old of all) {
      if (old.from === variable && old.waiting !== undefined) {
        await this.remove(old.id).catch(() => undefined);
      }
    }
    return made;
  }

  /**
   * Saves a server on this computer that needs no key, under the name
   * given. One that is saved already is given back as it is.
   *
   * @throws for an address that is not on this computer, or when the record could not be written.
   */
  async addLocal(address: string, label: string): Promise<ConnectionInfo> {
    const written = writtenAddress(address);
    if (addressProblem(written) !== undefined || !isLocal(written)) {
      throw new Error('not a server on this computer');
    }
    const there = (await this.list()).find(
      (one) => one.keyless === true && one.address === written,
    );
    return there ?? this.#create('openai-compatible', written, { keyless: true }, undefined, label);
  }

  /** Writes a new record, and reads it back before it counts. */
  async #create(
    provider: ModelProvider,
    written: string,
    secret: { readonly key: string } | { readonly from: string } | { readonly keyless: true },
    model?: string,
    given?: string,
  ): Promise<ConnectionInfo> {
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
      JSON.stringify({ v: 1, id, provider, address: written, ...secret }),
    );
    const record = await this.#read(id);
    const same =
      'key' in secret
        ? record?.key === secret.key && record.from === undefined && record.keyless === undefined
        : 'from' in secret
          ? record?.from === secret.from
          : record?.keyless === true;
    if (!same || record?.address !== written || record.provider !== provider) {
      // Only what was written just now, under an id nothing else has.
      await Promise.resolve(this.#host.secrets.delete(name)).catch(() => undefined);
      throw new Error('the record could not be read back');
    }
    // A name that tells it from the others. It decides nothing.
    const base = nameFor(provider, written);
    let label = base;
    if (given !== undefined && nameProblem(given, hostOf(written)) === undefined) {
      // The name the person gave it.
      label = given.trim();
    } else {
      for (let count = 2; taken.has(label); count += 1) {
        label = `${base} ${String(count)}`;
      }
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
    for (const kept of [LABEL, MODEL, HIDDEN]) {
      await Promise.resolve(this.#host.secrets.delete(`${kept}${id}`)).catch(() => undefined);
    }
  }

  /**
   * Every saved key whose models belong in the list of models, each with
   * its key: the ones that are not left out, and the one in use.
   */
  async shown(): Promise<{ connection: Connection; info: ConnectionInfo }[]> {
    const inUse = this.#inUseId();
    const found: { connection: Connection; info: ConnectionInfo }[] = [];
    for (const info of await this.list()) {
      // A key in use that was left out is still listed, so that its model can be seen.
      if (info.hidden === true && info.id !== inUse) {
        continue;
      }
      const connection = await this.#read(info.id);
      if (connection !== undefined) {
        found.push({ connection, info });
      }
    }
    return found;
  }

  /** Leaves the models of a saved key out of the list of models, or takes them in again. */
  async show(id: string, shown: boolean): Promise<void> {
    if ((await this.#read(id)) === undefined) {
      return;
    }
    if (shown) {
      await this.#host.secrets.delete(`${HIDDEN}${id}`);
    } else {
      await this.#host.secrets.store(`${HIDDEN}${id}`, 'yes');
    }
  }

  /** Gives a saved key another name. One that no key may have changes nothing. */
  async rename(id: string, label: string): Promise<void> {
    const record = await this.#read(id);
    if (record === undefined || nameProblem(label, hostOf(record.address)) !== undefined) {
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

  /**
   * The keys in the environment that are not in use as a record yet: not
   * read from by a record for the same address, and not saved as the same
   * key for it. A variable that holds a key that cannot be used is listed
   * with the reason, so that the person knows why it is not offered.
   */
  async found(): Promise<FoundKey[]> {
    const environment = this.#environment();
    const records: Connection[] = [];
    for (const info of await this.list()) {
      const record = await this.#read(info.id);
      if (record !== undefined) {
        records.push(record);
      }
    }
    const offered: { key: string; address: string }[] = [];
    const found: FoundKey[] = [];
    for (const variable of Object.keys(KEY_VARIABLES)) {
      const now = environmentKey(variable, environment);
      if (now === undefined) {
        continue;
      }
      if (!('key' in now)) {
        found.push({ variable, problem: now.problem });
        continue;
      }
      const same = (one: { key: string; address: string }): boolean =>
        one.key === now.key && one.address === now.address;
      if (records.some(same) || offered.some(same)) {
        continue;
      }
      offered.push({ key: now.key, address: now.address });
      const base = KEY_VARIABLES[variable]?.base;
      const moved = base !== undefined && (environment[base]?.trim() ?? '') !== '';
      found.push({
        variable,
        provider: now.provider,
        address: now.address,
        label: nameFor(now.provider, now.address),
        ...(moved ? { base } : {}),
      });
    }
    return found;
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

  /**
   * Carries over the keys of an earlier version that say themselves whose
   * they are: a key of Anthropic or OpenAI, or of a provider known by the
   * beginning of its keys. Such a key goes to its company's own address, as
   * it does when it is typed, so there is nothing to ask. A key that is not
   * recognised, or is kept for another provider than its own, stays for
   * the person to place.
   *
   * @returns The keys that were carried over.
   */
  async keepRecognisedOldKeys(): Promise<ConnectionInfo[]> {
    const kept: ConnectionInfo[] = [];
    for (const provider of MODEL_PROVIDERS) {
      let key: string | undefined;
      try {
        key = await this.#host.secrets.get(`${OLD}${provider}`);
      } catch {
        key = undefined;
      }
      const owner = isKey(key) ? keyOwner(key) : undefined;
      const server = isKey(key) ? keyServer(key) : undefined;
      const own =
        owner === 'anthropic'
          ? 'anthropic'
          : owner === 'openai' || server !== undefined
            ? 'openai-compatible'
            : undefined;
      if (own === provider) {
        try {
          const address =
            server === undefined ? ownAddress(provider) : KNOWN_SERVERS[server].address;
          kept.push(await this.keepOldKey(provider, address));
        } catch {
          // It stays where it was, and is offered in the list.
        }
      }
    }
    return kept;
  }

  /** Removes a key of an earlier version, because the person said so. */
  async removeOldKey(provider: ModelProvider): Promise<void> {
    await this.#host.secrets.delete(`${OLD}${provider}`);
  }
}

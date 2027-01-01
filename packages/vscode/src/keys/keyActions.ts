import type { ModelProvider } from '@icode/protocol';
import {
  type Connection,
  type ConnectionInfo,
  type Connections,
  addressProblem,
  hostOf,
  ownAddress,
  writtenAddress,
} from './connections';
import type { LocalServer } from '../providers/localServers';
import type { OldKeyPlace } from '../panelProtocol';

// What a person does with their saved keys from the list in the panel. The
// panel only asks. Whatever removes a key, or says where a key goes, is
// asked again by the editor itself, in a box no page can press, and is
// done only on the answer given there.

/** A saved key that is in use, with what may be shown of it. */
export interface KeyInUse {
  readonly connection: Connection;
  readonly info: ConnectionInfo;
}

/** What the actions need of the editor. */
export interface KeyActionsHost {
  readonly keys: Pick<
    Connections,
    | 'inUse'
    | 'use'
    | 'list'
    | 'shown'
    | 'show'
    | 'remove'
    | 'rename'
    | 'oldKeys'
    | 'keepOldKey'
    | 'removeOldKey'
    | 'link'
    | 'addLocal'
  >;
  /**
   * A question of the editor itself, over everything else, with one button
   * that says yes. True only when the person pressed that button.
   */
  confirm(question: string, detail: string, button: string): PromiseLike<boolean>;
  warn(message: string): void;
  /** A key was made the one in use in this window. */
  chosen(now: KeyInUse): void;
}

const FORGETS =
  'iCode forgets the key. The key itself stays valid until you revoke it at the provider.';
const OLD_NAMES: Record<ModelProvider, string> = {
  anthropic: 'Anthropic',
  'openai-compatible': 'OpenAI or another server',
};

/** The actions of the list of saved keys. */
export class KeyActions {
  readonly #host: KeyActionsHost;

  constructor(host: KeyActionsHost) {
    this.#host = host;
  }

  /**
   * Makes a saved key the one in use in this window. The list shows which
   * key that is. That a chat goes on at another place is said where its
   * next message is sent, which holds for every way a chat is reached.
   */
  async use(id: string): Promise<void> {
    const { keys } = this.#host;
    if (!(await keys.use(id))) {
      this.#host.warn('This key is no longer saved.');
      return;
    }
    const now = await keys.inUse();
    if (now === undefined) {
      return;
    }
    this.#host.chosen(now);
  }

  /**
   * Uses the key a variable of the environment holds, read from there each
   * time. Where it goes is what the environment says, never what a page
   * says, so nothing is asked.
   */
  async useFound(variable: string, shownHost?: string): Promise<void> {
    const { keys } = this.#host;
    let linked;
    try {
      linked = await keys.link(variable, shownHost);
    } catch {
      this.#host.warn(`The key in ${variable} could not be used.`);
      return;
    }
    await this.use(linked.id);
  }

  /**
   * Uses a model server on this computer that was asked again just now.
   * It needs no key, and its address is on this computer, so nothing is asked.
   */
  async useLocal(port: number, server: LocalServer | undefined): Promise<void> {
    if (server === undefined || server.needsKey === true) {
      this.#host.warn(`No model server that needs no key answers on port ${String(port)} now.`);
      return;
    }
    let saved;
    try {
      saved = await this.#host.keys.addLocal(server.address, server.label);
    } catch {
      this.#host.warn(`${server.label} could not be saved.`);
      return;
    }
    await this.use(saved.id);
  }

  /**
   * Takes the models of a saved key into the list of models, or leaves
   * them out. A key that is left out is not used: when it is the key in
   * use, the first other key in the list takes its place. The last key in
   * the list stays in it.
   */
  async show(id: string, shown: boolean): Promise<void> {
    const { keys } = this.#host;
    if (shown) {
      await keys.show(id, true);
      return;
    }
    const listed = (await keys.shown()).filter((one) => one.info.hidden !== true);
    const other = listed.find((one) => one.info.id !== id);
    if (other === undefined) {
      this.#host.warn('At least one key stays ticked.');
      return;
    }
    await keys.show(id, false);
    if ((await keys.inUse())?.info.id === id) {
      await this.use(other.info.id);
    }
  }

  /** Gives a saved key the name the person typed. */
  async rename(id: string, label: string): Promise<void> {
    await this.#host.keys.rename(id, label);
  }

  /** Removes a saved key, when the person says so to the editor itself. */
  async remove(id: string): Promise<void> {
    const { keys } = this.#host;
    const saved = (await keys.list()).find((one) => one.id === id);
    if (saved === undefined) {
      return;
    }
    const inUse = (await keys.inUse())?.info.id === id;
    // A key read from a variable was never copied: only the link to it goes.
    const forgets =
      saved.from === undefined
        ? FORGETS
        : `iCode keeps no copy of this key. ${saved.from} on this computer is not changed, and its key is offered again in the list.`;
    const yes = await this.#host.confirm(
      `Remove the saved key "${saved.label}" for ${hostOf(saved.address)}?`,
      inUse
        ? `${forgets} No key is in use in this window afterwards. A reply that is being written now is still finished.`
        : forgets,
      'Remove',
    );
    if (!yes) {
      return;
    }
    try {
      await keys.remove(id);
    } catch {
      this.#host.warn(`The key "${saved.label}" could not be removed.`);
    }
  }

  /**
   * Gives a key of an earlier version its address, when the person says so
   * to the editor itself, which names the host and the whole address.
   */
  async keepOld(provider: ModelProvider, place: OldKeyPlace, other?: string): Promise<void> {
    const { keys } = this.#host;
    const old = (await keys.oldKeys()).find((one) => one.provider === provider);
    if (old === undefined) {
      return;
    }
    let typed: string | undefined;
    if (place === 'suggested') {
      typed = old.suggested;
    } else if (place === 'own') {
      typed = ownAddress(provider);
    } else {
      typed = other;
    }
    if (typed === undefined || addressProblem(typed) !== undefined) {
      return;
    }
    const address = writtenAddress(typed);
    const yes = await this.#host.confirm(
      `Use the key saved by an earlier version (${OLD_NAMES[provider]}) for ${hostOf(address)}?`,
      `${address}\n\nThe key will be sent only to this address. It is saved for it as a key of its own, and the copy of the earlier version is then removed.`,
      'Use it there',
    );
    if (!yes) {
      return;
    }
    let kept;
    try {
      kept = await keys.keepOldKey(provider, address);
    } catch {
      this.#host.warn('The key could not be saved. It is as it was.');
      return;
    }
    if ((await keys.inUse()) === undefined) {
      await this.use(kept.id);
    }
  }

  /** Removes a key of an earlier version, when the person says so to the editor itself. */
  async removeOld(provider: ModelProvider): Promise<void> {
    const { keys } = this.#host;
    if (!(await keys.oldKeys()).some((one) => one.provider === provider)) {
      return;
    }
    const yes = await this.#host.confirm(
      `Remove the key saved by an earlier version (${OLD_NAMES[provider]})?`,
      FORGETS,
      'Remove',
    );
    if (!yes) {
      return;
    }
    try {
      await keys.removeOldKey(provider);
    } catch {
      this.#host.warn('The key could not be removed.');
    }
  }
}

/**
 * Runs what a person asks one at a time. While one is running, for example
 * while a box of the editor is open, another that is asked for is not kept
 * for later: it would run after the person has moved on, on a list that is
 * no longer what they saw.
 *
 * @returns A function that starts an action, and says whether it did.
 */
export function oneAtATime(
  done: () => void,
  failed: () => void,
): (what: () => Promise<void>) => boolean {
  let busy = false;
  return (what) => {
    if (busy) {
      return false;
    }
    busy = true;
    void Promise.resolve()
      .then(what)
      .catch(failed)
      .then(() => {
        busy = false;
        done();
      });
    return true;
  };
}

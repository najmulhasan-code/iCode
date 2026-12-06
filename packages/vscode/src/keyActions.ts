import type { ModelProvider } from '@icode/protocol';
import {
  type Connection,
  type ConnectionInfo,
  type Connections,
  addressProblem,
  hostOf,
  labelProblem,
  ownAddress,
  writtenAddress,
} from './connections';
import type { OldKeyPlace } from './panelProtocol';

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
    'inUse' | 'use' | 'list' | 'remove' | 'rename' | 'oldKeys' | 'keepOldKey' | 'removeOldKey'
  >;
  /**
   * A question of the editor itself, over everything else, with one button
   * that says yes. True only when the person pressed that button.
   */
  confirm(question: string, detail: string, button: string): PromiseLike<boolean>;
  say(message: string): void;
  warn(message: string): void;
  /** The address of a server, typed in a box of the editor. */
  askAddress(problem: (typed: string) => string | undefined): PromiseLike<string | undefined>;
  /** A name for a saved key, typed in a box of the editor. */
  askName(
    about: string,
    now: string,
    problem: (typed: string) => string | undefined,
  ): PromiseLike<string | undefined>;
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
   * Makes a saved key the one in use in this window. When messages go to
   * another address from now on, or went nowhere before, that is said.
   */
  async use(id: string): Promise<void> {
    const { keys } = this.#host;
    const before = await keys.inUse();
    if (!(await keys.use(id))) {
      this.#host.warn('This key is no longer saved.');
      return;
    }
    const now = await keys.inUse();
    if (now === undefined) {
      return;
    }
    if (before?.connection.address !== now.connection.address) {
      // A chat that is continued is sent whole to where its next message goes.
      this.#host.say(
        `"${now.info.label}" is now in use in this window. Messages, and a chat you continue, go to ${hostOf(now.connection.address)}.`,
      );
    }
    this.#host.chosen(now);
  }

  /** Removes a saved key, when the person says so to the editor itself. */
  async remove(id: string): Promise<void> {
    const { keys } = this.#host;
    const saved = (await keys.list()).find((one) => one.id === id);
    if (saved === undefined) {
      return;
    }
    const inUse = (await keys.inUse())?.info.id === id;
    const yes = await this.#host.confirm(
      `Remove the saved key "${saved.label}" for ${hostOf(saved.address)}?`,
      inUse
        ? `${FORGETS} No key is in use in this window afterwards. A reply that is being written now is still finished.`
        : FORGETS,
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

  /** Gives a saved key another name. */
  async rename(id: string): Promise<void> {
    const { keys } = this.#host;
    const saved = (await keys.list()).find((one) => one.id === id);
    if (saved === undefined) {
      return;
    }
    const label = await this.#host.askName(hostOf(saved.address), saved.label, labelProblem);
    if (label !== undefined && labelProblem(label) === undefined) {
      await keys.rename(id, label);
    }
  }

  /**
   * Gives a key of an earlier version its address, when the person says so
   * to the editor itself, which names the host and the whole address.
   */
  async keepOld(provider: ModelProvider, place: OldKeyPlace): Promise<void> {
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
      typed = await this.#host.askAddress(addressProblem);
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

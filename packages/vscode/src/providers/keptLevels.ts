import { type EffortLevel, isEffortLevel } from '@icode/protocol';
import { createHash } from 'node:crypto';

/** The part of the editor's storage that the levels are kept in. */
export interface LevelStorage {
  get(name: string): unknown;
  update(name: string, value: unknown): PromiseLike<void>;
}

/**
 * How much each model is asked to think, as the person chose it. A level
 * belongs to a model at an address, so the same model elsewhere has its
 * own. It is kept on this computer and never in a workspace: a project a
 * person opens must not choose how much the model thinks for them.
 *
 * A window reads the level of a model once and holds it. The storage is
 * shared with the other windows, and a level picked in one of them must not
 * be sent here while the button here names another. Each level has a name of
 * its own in the storage, so keeping one leaves those of other models alone.
 */
export class KeptLevels {
  readonly #storage: LevelStorage;
  readonly #held = new Map<string, EffortLevel | undefined>();

  constructor(storage: LevelStorage) {
    this.#storage = storage;
  }

  /** The name does not spell the address: its path may hold a name. */
  #nameOf(address: string, model: string): string {
    return `icode.level.${createHash('sha256').update(`${address}\n${model}`).digest('hex')}`;
  }

  /** The level chosen for a model, or nothing when its own default holds. */
  of(address: string, model: string): EffortLevel | undefined {
    const name = this.#nameOf(address, model);
    if (!this.#held.has(name)) {
      const kept = this.#storage.get(name);
      this.#held.set(name, isEffortLevel(kept) ? kept : undefined);
    }
    return this.#held.get(name);
  }

  /**
   * Keeps a level for a model. With none, its own default holds again. It
   * counts in this window at once, also when it could not be stored.
   */
  async keep(address: string, model: string, level: EffortLevel | undefined): Promise<void> {
    const name = this.#nameOf(address, model);
    this.#held.set(name, level);
    await this.#storage.update(name, level);
  }
}

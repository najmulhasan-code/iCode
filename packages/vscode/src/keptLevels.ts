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
 * person opens must not choose what their messages cost.
 */
export class KeptLevels {
  readonly #storage: LevelStorage;

  constructor(storage: LevelStorage) {
    this.#storage = storage;
  }

  /** The name does not spell the address: its path may hold a name. */
  #nameOf(address: string, model: string): string {
    return `icode.level.${createHash('sha256').update(`${address}\n${model}`).digest('hex')}`;
  }

  /** The level chosen for a model, or nothing when its own default holds. */
  of(address: string, model: string): EffortLevel | undefined {
    const kept = this.#storage.get(this.#nameOf(address, model));
    return isEffortLevel(kept) ? kept : undefined;
  }

  /** Keeps a level for a model. With none, its own default holds again. */
  async keep(address: string, model: string, level: EffortLevel | undefined): Promise<void> {
    await this.#storage.update(this.#nameOf(address, model), level);
  }
}

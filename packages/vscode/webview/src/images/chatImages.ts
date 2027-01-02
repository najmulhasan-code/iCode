/**
 * The bytes of the images this page shows, by the ids of the images, as base64.
 * Those of an older message are asked for when it comes near the view.
 */
export class ChatImages {
  /** Null for one that is not there any more. */
  readonly #data = new Map<string, string | null>();
  readonly #asked = new Set<string>();
  readonly #listeners = new Set<() => void>();
  readonly #ask: (id: string) => void;

  constructor(ask: (id: string) => void) {
    this.#ask = ask;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Undefined until they are here. */
  dataOf(id: string): string | null | undefined {
    return this.#data.get(id);
  }

  want(id: string): void {
    if (!this.#data.has(id) && !this.#asked.has(id)) {
      this.#asked.add(id);
      this.#ask(id);
    }
  }

  hold(id: string, data: string | null): void {
    this.#asked.delete(id);
    this.#data.set(id, data);
    for (const listener of this.#listeners) {
      listener();
    }
  }

  /** Another chat is shown: of the images here only these are still needed. */
  keepOnly(ids: ReadonlySet<string>): void {
    this.#asked.clear();
    for (const id of this.#data.keys()) {
      if (!ids.has(id)) {
        this.#data.delete(id);
      }
    }
  }
}

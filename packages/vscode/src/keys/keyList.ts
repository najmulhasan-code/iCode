import type { PanelActions } from '../chats/panelInterfaces';
import { KEY_PROVIDERS, type KeysNote, OLD_KEY_PLACES } from '../panelProtocol';
import type { OpenPages, PageState } from '../views/openPages';
import { KEY_PLACES, MAX_ADDRESS } from './keyRules';

/** The longest key or address a page may pass on. What is longer is no key and no address. */
const LONGEST_TYPED = MAX_ADDRESS + 64;

/**
 * The list of saved keys above the message box: what the pages are told of
 * the keys, and what a page asks for about them. A page is not trusted, so a
 * key, a server or a variable it names counts only when it was told of it.
 */
export class KeyList {
  readonly #pages: OpenPages;
  readonly #actions: PanelActions | undefined;
  /** The saved keys as the page lists them, once they are known. */
  #keys: KeysNote | undefined;
  /** Set when the list of keys was asked for while no page was open. */
  #keysWanted = false;
  /** The saved keys could not be read, and none is known from before. */
  #keysFailed = false;

  constructor(pages: OpenPages, actions: PanelActions | undefined) {
    this.#pages = pages;
    this.#actions = actions;
  }

  /** Whether the pages were told of a saved key. */
  has(key: string): boolean {
    return this.#keys?.items.some((item) => item.id === key) === true;
  }

  /** Tells a page that has opened of the keys, and opens the list there when it was asked for. */
  showTo(page: PageState): void {
    const { port, place } = page;
    if (this.#keys !== undefined) {
      const open = place.side && this.#keysWanted;
      port.post({ type: 'keys', keys: this.#keys, ...(open ? { open: true as const } : {}) });
      if (open) {
        this.#keysWanted = false;
      }
    } else if (place.side && this.#keysWanted) {
      this.#sayUnknown(page);
    }
  }

  /** The saved keys have changed, or are known for the first time. */
  setKeys(keys: KeysNote): void {
    this.#keys = keys;
    this.#keysFailed = false;
    for (const page of this.#pages.values()) {
      const open = page.place.side && this.#keysWanted;
      page.port.post({ type: 'keys', keys, ...(open ? { open: true as const } : {}) });
    }
    if (this.#pages.side !== undefined) {
      this.#keysWanted = false;
    }
  }

  /** The saved keys could not be read. Those known from before stay as they are. */
  setKeysFailed(): void {
    if (this.#keys === undefined) {
      this.#keysFailed = true;
      this.#pages.broadcast({ type: 'keysUnknown', failed: true });
    }
  }

  /** The list opens, and says that the keys are being read, or could not be. */
  #sayUnknown(page: PageState): void {
    this.#keysWanted = false;
    page.port.post({
      type: 'keysUnknown',
      ...(this.#keysFailed ? { failed: true as const } : {}),
      open: true,
    });
  }

  /**
   * Shows the list of saved keys above the message box of the side view. A
   * page that is not open yet is shown it once it is. It opens too when the
   * keys are not known: a press of the button is never without an answer.
   */
  showKeys(): void {
    const page = this.#pages.side;
    if (page === undefined) {
      this.#keysWanted = true;
    } else if (this.#keys === undefined) {
      this.#sayUnknown(page);
    } else {
      page.port.post({ type: 'keys', keys: this.#keys, open: true });
    }
  }

  /** Does what a page asked for about the keys. Any other message does nothing. */
  handle(message: Record<string, unknown>): void {
    if (message.type === 'saveKey') {
      const { key, address, name } = message;
      const place = KEY_PLACES.find((one) => one === message.place);
      const typed = (one: unknown): one is string | undefined =>
        one === undefined || (typeof one === 'string' && one.length <= LONGEST_TYPED);
      if (typeof key === 'string' && key.length <= LONGEST_TYPED && typed(address) && typed(name)) {
        this.#actions?.keys?.save(key, place, address, name);
      }
    } else if (
      (message.type === 'removeKey' ||
        message.type === 'renameKey' ||
        message.type === 'showKey') &&
      typeof message.id === 'string' &&
      message.id.length <= 64
    ) {
      // Only a key the page was told of is named by a page.
      if (this.has(message.id)) {
        if (message.type === 'removeKey') {
          this.#actions?.keys?.remove(message.id);
        } else if (message.type === 'showKey') {
          if (typeof message.shown === 'boolean') {
            this.#actions?.keys?.show?.(message.id, message.shown);
          }
        } else if (typeof message.name === 'string' && message.name.length <= LONGEST_TYPED) {
          this.#actions?.keys?.rename(message.id, message.name);
        }
      }
    } else if (message.type === 'keysOpened') {
      this.#actions?.keys?.opened?.();
    } else if (message.type === 'useLocal' && typeof message.port === 'number') {
      const { port } = message;
      // Only a server the page was told of, that needs no key.
      const line = this.#keys?.local?.find((one) => one.port === port);
      if (line !== undefined && line.needsKey !== true) {
        this.#actions?.keys?.useLocal?.(port);
      }
    } else if (message.type === 'useFoundKey' && typeof message.variable === 'string') {
      const { variable } = message;
      // Only a variable the page was told of, with a key that can be used.
      const line = this.#keys?.found?.find((one) => one.variable === variable);
      if (line?.place !== undefined && line.problem === undefined) {
        // With the host the page showed: a key is linked only for that host.
        this.#actions?.keys?.useFound?.(variable, line.place);
      }
    } else if (message.type === 'keepOldKey' || message.type === 'removeOldKey') {
      const provider = KEY_PROVIDERS.find((one) => one === message.provider);
      const place = OLD_KEY_PLACES.find((one) => one === message.place);
      const old = this.#keys?.old.find((one) => one.provider === provider);
      if (provider !== undefined && old !== undefined) {
        if (message.type === 'removeOldKey') {
          this.#actions?.keys?.removeOld(provider);
        } else if (place === 'other') {
          // An address the person typed. It is checked, and asked about, by what saves the key.
          const { address } = message;
          if (typeof address === 'string' && address.length <= LONGEST_TYPED) {
            this.#actions?.keys?.keepOld(provider, place, address);
          }
        } else if (place !== undefined && (place !== 'suggested' || old.suggested !== undefined)) {
          this.#actions?.keys?.keepOld(provider, place);
        }
      }
    }
  }
}

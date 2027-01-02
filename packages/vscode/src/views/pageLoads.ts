import type { ChatPanelController, PanelMessage } from '../chats/chatPanel';
import type { PanelPort, TabPlace } from './openPages';

/**
 * Connects the documents a chat view loads to the controller. Each document
 * gets a number, written into its HTML, and the page puts that number on every
 * message it sends. Only the document loaded last is listened to, so a
 * document that was replaced can neither change a chat nor take the panel
 * back, however late its messages arrive.
 *
 * The documents of a tab are attached with the chat the tab shows: the one
 * it was opened for, and after a reload, the one it showed last.
 */
export class PageLoads {
  readonly #controller: ChatPanelController;
  readonly #post: (message: PanelMessage) => void;
  readonly #render: (load: number) => void;
  #load = 0;
  #port: PanelPort | undefined;
  /** For a tab, the chat it shows, or none yet for a new chat. */
  readonly #tab: (TabPlace & { chat?: number }) | undefined;
  readonly #visible: () => boolean;
  #cursor: (() => boolean) | undefined;

  /**
   * @param post Sends a message to the document shown now.
   * @param render Replaces the document with a new one that carries this number.
   * @param visible Whether the document is seen now.
   * @param tab For the documents of a tab, what is known of it and the chat it opens with; none for a new chat.
   * @param cursor Asked once, when the first chat is shown: whether the person waits there to type.
   */
  constructor(
    controller: ChatPanelController,
    post: (message: PanelMessage) => void,
    render: (load: number) => void,
    visible: () => boolean,
    tab?: TabPlace & { chat?: number },
    cursor?: () => boolean,
  ) {
    this.#controller = controller;
    this.#post = post;
    this.#render = render;
    this.#visible = visible;
    this.#tab = tab === undefined ? undefined : { ...tab };
    this.#cursor = cursor;
  }

  /** Whether this is the way to the document shown now. */
  owns(port: PanelPort): boolean {
    return this.#port === port;
  }

  /** The chat the document shows, if it was shown one. */
  get chat(): number | undefined {
    return this.#port === undefined ? this.#tab?.chat : this.#controller.shownBy(this.#port);
  }

  /** Loads a new document. From now on, messages from earlier documents are ignored. */
  load(): void {
    this.#load += 1;
    const load = this.#load;
    const port: PanelPort = {
      post: (message) => {
        if (this.#load === load) {
          // A tab is loaded again with the chat it was shown last, also when
          // the controller let go of the page before asking for a new one.
          if (this.#tab !== undefined && message.type === 'show') {
            this.#tab.chat = message.key;
          }
          this.#post(message);
          if (message.type === 'show') {
            const takes = this.#cursor?.() === true;
            this.#cursor = undefined;
            if (takes) {
              this.#post({ type: 'focus' });
            }
          }
        }
      },
      visible: this.#visible,
      // The controller asks for this when the document stopped answering.
      reload: () => {
        if (this.#load === load) {
          this.load();
        }
      },
    };
    if (this.#port !== undefined) {
      this.#controller.detach(this.#port);
    }
    this.#port = port;
    this.#render(load);
  }

  /** A message from a document. The document says when its script is running. */
  receive(message: unknown): void {
    const port = this.#port;
    if (
      port === undefined ||
      typeof message !== 'object' ||
      message === null ||
      (message as { load?: unknown }).load !== this.#load
    ) {
      return;
    }
    if ((message as { type?: unknown }).type === 'ready') {
      this.#controller.attach(port, this.#tab);
    } else {
      this.#controller.handle(port, message);
    }
  }

  /** The view is gone. A tab that is closed lets its chat go, when nothing is lost by it. */
  dispose(): void {
    if (this.#port !== undefined) {
      if (this.#tab === undefined) {
        this.#controller.detach(this.#port);
      } else {
        this.#controller.closeTab(this.#port);
      }
      this.#port = undefined;
    }
  }
}

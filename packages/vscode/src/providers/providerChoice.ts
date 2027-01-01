import type { ChatBackend, PanelActions } from '../chats/panelInterfaces';
import type { KeyList } from '../keys/keyList';
import { type ModelAccess, type ModelsNote, isLevel, isLevels } from '../panelProtocol';
import type { OpenPages, PageState } from '../views/openPages';

/**
 * What the controls under the message box last showed: the model in use, the
 * level chosen for it and the levels it has. Kept between starts, so that a
 * page shows them all at once when it opens, before the engine is asked
 * again. It holds names only, never a key.
 */
export interface LastSeen {
  readonly access: ModelAccess;
}

/** Whether a value read back from storage is a {@link LastSeen}. */
function isLastSeen(value: unknown): value is LastSeen {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { access } = value as Record<string, unknown>;
  if (typeof access !== 'object' || access === null) {
    return false;
  }
  const { provider, hasKey, model, id, level, levels } = access as Record<string, unknown>;
  return (
    typeof provider === 'string' &&
    typeof hasKey === 'boolean' &&
    (model === undefined || typeof model === 'string') &&
    (id === undefined || typeof id === 'string') &&
    (level === undefined || isLevel(level)) &&
    (levels === undefined || isLevels(levels))
  );
}

/** Where {@link LastSeen} is kept between starts. */
export interface LastSeenStore {
  readonly read: () => unknown;
  readonly keep: (seen: LastSeen) => void;
}

/**
 * What the controls under the message box show: the provider and the model in
 * use with its levels, and the list a person picks another one from.
 */
export class ProviderChoice {
  readonly #pages: OpenPages;
  readonly #chat: ChatBackend;
  readonly #keyList: KeyList;
  readonly #actions: PanelActions | undefined;
  #access: ModelAccess | undefined;
  readonly #lastSeen: LastSeenStore | undefined;
  /** Counts the questions about the levels: only the latest answer is kept. */
  #levelsAsked = 0;
  /** The levels were to be asked while no page was open: they are asked when one opens. */
  #levelsWanted = false;
  /** The list of models that is open, as it was shown last. */
  #models: ModelsNote | undefined;
  /** The page the list of models is shown in. */
  #modelsPage: PageState | undefined;

  constructor(
    pages: OpenPages,
    chat: ChatBackend,
    keyList: KeyList,
    actions: PanelActions | undefined,
    lastSeen: LastSeenStore | undefined,
  ) {
    this.#pages = pages;
    this.#chat = chat;
    this.#keyList = keyList;
    this.#actions = actions;
    this.#lastSeen = lastSeen;
    // Shown at once to the first page; what is true now follows when it is known.
    const seen = lastSeen?.read();
    if (isLastSeen(seen)) {
      const { provider, hasKey, model, modelNeeded, id, level, levels } = seen.access;
      this.#access = {
        provider,
        hasKey,
        ...(model === undefined ? {} : { model }),
        ...(modelNeeded === true ? { modelNeeded } : {}),
        ...(id === undefined ? {} : { id }),
        ...(level === undefined ? {} : { level }),
        ...(levels === undefined ? {} : { levels }),
      };
    }
  }

  /** A page has opened: asks for the levels when they were to be asked while none was. */
  askWantedLevels(): void {
    if (this.#levelsWanted) {
      this.refreshLevels();
    }
  }

  /** Tells a page that has opened what the controls show, once it is known. */
  showAccessTo({ port }: PageState): void {
    if (this.#access !== undefined) {
      port.post({ type: 'access', access: this.#access });
    }
  }

  /** Opens the list of models in a page of the side view, when it was asked for while none was open. */
  showListTo(page: PageState): void {
    const { port, place } = page;
    if (this.#models !== undefined && place.side && this.#modelsPage === undefined) {
      // A page opens the list on the note that it is asked for, and takes
      // what came of it only while the list is open.
      this.#modelsPage = page;
      port.post({ type: 'models', models: { state: 'loading' } });
      if (this.#models.state !== 'loading') {
        port.post({ type: 'models', models: this.#models });
      }
    }
  }

  /** A page is gone, and a list of models in it with it. */
  leave(page: PageState): void {
    if (this.#modelsPage === page) {
      // The page that showed a list, or had asked for one, is gone, and
      // nobody can pick from it.
      this.#models = undefined;
      this.#modelsPage = undefined;
      this.#actions?.models?.close();
    }
  }

  /** Does what a page asked for about the list of models. */
  handle(page: PageState, message: Record<string, unknown>): void {
    if (message.type === 'models') {
      this.#showModelsIn(page);
      this.#actions?.models?.open();
      // What the levels of the model in use are can be known by now.
      this.refreshLevels();
    } else if (message.type === 'pickModel' && typeof message.id === 'string') {
      const { key, level } = message;
      // The list stays open to show the levels of the model that was picked.
      const stay = message.stay === true;
      // Only a key the page was told of is named by a page.
      const known = typeof key === 'string' && this.#keyList.has(key);
      this.#showModelsIn(page);
      if (!stay) {
        this.#models = undefined;
        this.#modelsPage = undefined;
      }
      if (key === undefined || known) {
        this.#actions?.models?.pick(message.id, {
          ...(known ? { key } : {}),
          ...(level === 'default' || isLevel(level) ? { level } : {}),
          ...(stay ? { stay } : {}),
        });
      } else if (!stay) {
        // The page has closed its list. A key that is gone names no model.
        this.#actions?.models?.close();
      }
    } else if (message.type === 'modelsClosed') {
      // Not from a page whose list gave way to the one of another page.
      if (this.#modelsPage === undefined || this.#modelsPage === page) {
        this.#models = undefined;
        this.#modelsPage = undefined;
        this.#actions?.models?.close();
      }
    }
  }

  /**
   * Shows the list of models above the message box. It is kept until the
   * person picks from it or leaves it, in the page that asked for it, or in
   * the side view when a command asked; a page of the side view that opens
   * meanwhile is shown it too.
   */
  showModels(models: ModelsNote): void {
    this.#models = models;
    this.#modelsPage ??= this.#pages.side;
    this.#modelsPage?.port.post({ type: 'models', models });
  }

  /** The list of models is in one page at a time: another page that shows it closes it. */
  #showModelsIn(page: PageState): void {
    if (this.#modelsPage !== undefined && this.#modelsPage !== page) {
      this.#modelsPage.port.post({ type: 'modelsClosed' });
    }
    this.#modelsPage = page;
  }

  /** Whether a model can be reached has changed, or is known for the first time. */
  setAccess(access: ModelAccess): void {
    const before = this.#access;
    // The levels are the engine's to say. Another model does not have those of the one before.
    const levels =
      before?.provider === access.provider && before.id === access.id ? before.levels : undefined;
    // An answer about the levels of the model before is no longer wanted.
    this.#levelsAsked += 1;
    this.#tellAccess({ ...access, ...(levels === undefined ? {} : { levels }) });
    // Another key or model may have other levels.
    this.refreshLevels();
  }

  /** Tells every page what the controls under the message box show. */
  #tellAccess(access: ModelAccess): void {
    this.#access = access;
    this.#pages.broadcast({ type: 'access', access });
    // Kept for the next start.
    this.#lastSeen?.keep({ access });
  }

  /**
   * Asks again which levels the model in use has: when the key or the model
   * changes, with a message, whose level hangs on what the provider says of
   * the model by then, and after its reply, during which a model can refuse
   * one. An
   * answer that a later question overtook is dropped, and one that does not
   * know leaves what was known.
   */
  refreshLevels(): void {
    if (this.#chat.effortLevels === undefined) {
      return;
    }
    // Asking starts the engine: never while nobody looks at a chat.
    if (this.#pages.size === 0) {
      this.#levelsWanted = true;
      return;
    }
    this.#levelsWanted = false;
    this.#levelsAsked += 1;
    const asked = this.#levelsAsked;
    void this.#chat.effortLevels().then((levels) => {
      const access = this.#access;
      if (
        asked === this.#levelsAsked &&
        access !== undefined &&
        levels !== undefined &&
        levels.join() !== access.levels?.join()
      ) {
        this.#tellAccess({ ...access, levels });
      }
    });
  }
}

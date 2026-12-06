import type { ModelProvider, StopReason } from '@icode/protocol';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import { ChatSession } from './chatSession';
import {
  ChatPanelController,
  type ChatSummary,
  type NewChatResult,
  type OpenResult,
  type SubmitResult,
} from './chatPanel';
import { ChatViewProvider } from './chatView';
import { type KeyPlace, enterKey, latestOnly } from './apiKeyFlow';
import { Connections, addressProblem, hostOf, labelProblem, ownAddress } from './connections';
import { CoreProcess } from './coreProcess';
import {
  isKnownModels,
  listModelsVia,
  ModelChoice,
  type ModelSource,
  modelLabel,
} from './modelPicker';
import {
  keepAllowedCommands,
  keepChangeMode,
  readAllowedCommands,
  readChangeMode,
  readModelSettings,
} from './settings';
import { isOpenUnsaved } from './unsavedFiles';
import { findSearchProgram, workspaceConfig } from './workspaceConfig';
import { storageConfig } from './storageConfig';

/** What the extension hands to its own end-to-end tests. It is not offered in normal use. */
export interface TestApi {
  /** Saves a key for an address and makes it the key in use, with a model. */
  useModel(model: {
    provider: ModelProvider;
    apiKey: string;
    baseUrl?: string;
    model?: string;
  }): Promise<void>;
  /** Leaves no key in use. */
  useNoKey(): void;
  sendMessage(text: string): Promise<{ readonly text: string; readonly stopReason: StopReason }>;
  /** Submits a message through the open chat panel, as if it had been typed there. */
  submitInChatView(text: string): Promise<SubmitResult>;
  /** Starts a new chat in the panel. */
  newChat(): Promise<NewChatResult>;
  /** The chats the chat list would show. */
  chats(): ChatSummary[];
  /** Opens a chat in the panel, as picking it from the chat list does. */
  openChat(key: number): Promise<OpenResult>;
}

/** Brings the chat panel into view. An opening panel shows the current chat. */
async function focusPanel(): Promise<void> {
  await vscode.commands.executeCommand('icode.chat.focus');
}

/** Starts a new chat. With the panel closed, the panel opens and shows it. */
async function newChat(panel: ChatPanelController): Promise<void> {
  await panel.newChat();
  if (!panel.isOpen) {
    await focusPanel();
  }
}

/** Shows the chat list in the panel, opening the panel when it is closed. */
async function showChatHistory(panel: ChatPanelController): Promise<void> {
  panel.showHistory();
  if (!panel.isOpen) {
    await focusPanel();
  }
}

/**
 * Called by VS Code the first time the extension is needed.
 */
export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const log = vscode.window.createOutputChannel('iCode', { log: true });
  // Filled in below, because the core and the session refer to each other.
  const routes: { chat?: ChatSession } = {};
  // The same for the panel and the choice of the model.
  const late: { choice?: ModelChoice } = {};
  const core = new CoreProcess({
    corePath: require.resolve('@icode/core'),
    clientVersion: (context.extension.packageJSON as { version: string }).version,
    log: (text) => {
      log.info(text);
    },
    onNotification: (notification) => routes.chat?.handleNotification(notification),
    // The editor's own folder for this extension, outside every project.
    // The core keeps there what it needs to put files back.
    storage: async () => {
      const folders = (vscode.workspace.workspaceFolders ?? [])
        .filter((folder) => folder.uri.scheme === 'file')
        .map((folder) => folder.uri.fsPath);
      if (folders.length === 0) {
        return undefined;
      }
      await vscode.workspace.fs.createDirectory(context.globalStorageUri);
      // As the disk spells each folder, so that one project has one name
      // however the editor was given its path.
      const spelled = await Promise.all(
        folders.map((folder) => realpath(folder).catch(() => folder)),
      );
      return storageConfig(context.globalStorageUri.fsPath, spelled);
    },
    // Read when the core starts. Folders added later are known to the next core.
    workspace: () =>
      workspaceConfig(
        (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
        findSearchProgram(vscode.env.appRoot, (path) => {
          try {
            return statSync(path).isFile();
          } catch {
            return false;
          }
        }),
      ),
  });
  // The keys the person saved. Each is read as one record with the address
  // it is for. The settings of earlier versions are read only to suggest
  // where a key of such a version belongs.
  const keys = new Connections({
    secrets: {
      get: (name) => context.secrets.get(name),
      store: (name, value) => context.secrets.store(name, value),
      delete: (name) => context.secrets.delete(name),
      keys: () => context.secrets.keys(),
    },
    shared: context.globalState,
    here: context.workspaceState,
    newId: () => randomUUID(),
    oldSettings: readModelSettings,
  });
  /** The key in use in this window, with its address and model, read as one. */
  const source = async (): Promise<ModelSource | undefined> => {
    const now = await keys.inUse();
    return now === undefined
      ? undefined
      : {
          id: now.connection.id,
          provider: now.connection.provider,
          baseUrl: now.connection.address,
          apiKey: now.connection.key,
          ...(now.info.model === undefined ? {} : { model: now.info.model }),
        };
  };
  const session = new ChatSession({
    core,
    readModel: async () => {
      const now = await source();
      return now === undefined
        ? undefined
        : {
            provider: now.provider,
            apiKey: now.apiKey,
            baseUrl: now.baseUrl,
            ...(now.model === undefined ? {} : { model: now.model }),
          };
    },
  });
  routes.chat = session;
  // The choices of the panel are written one after another. While one is
  // being written, what the settings say is an older choice, and is not
  // taken for a new one.
  const modeWrites = { last: Promise.resolve(), pending: 0 };
  // What the person allowed in this window counts at once, while it is
  // being written to their settings, and when that fails. Once it is
  // written, the settings alone say what is allowed, so that taking a
  // command out of them takes it back.
  const allowedHere = new Map<string, (readonly string[])[]>();
  let commandWrites = Promise.resolve();
  const panel = new ChatPanelController(session, {
    changes: {
      mode: readChangeMode,
      keepMode: (mode) => {
        modeWrites.pending += 1;
        modeWrites.last = modeWrites.last
          .then(() => keepChangeMode(mode))
          .catch(() => {
            // The choice still counts in this window.
            void vscode.window.showWarningMessage(
              'iCode could not save how changes are made to your settings. The choice holds until this window closes.',
            );
          })
          .finally(() => {
            modeWrites.pending -= 1;
          });
      },
      commands: {
        allowed: (root) => [...readAllowedCommands(root), ...(allowedHere.get(root) ?? [])],
        allow: (root, parts) => {
          allowedHere.set(root, [...(allowedHere.get(root) ?? []), ...parts]);
          commandWrites = commandWrites
            .then(() => keepAllowedCommands(root, parts))
            .then(() => {
              const left = (allowedHere.get(root) ?? []).filter((part) => !parts.includes(part));
              allowedHere.set(root, left);
            })
            .catch(() => {
              void vscode.window.showWarningMessage(
                'iCode could not save the allowed command to your settings. It is allowed until this window closes.',
              );
            });
        },
      },
      unsaved: (root, path) =>
        isOpenUnsaved(
          vscode.workspace.textDocuments
            .filter((document) => document.isDirty && document.uri.scheme === 'file')
            .map((document) => document.uri.fsPath),
          root,
          path,
        ),
    },
    actions: {
      copy: async (text) => {
        await vscode.env.clipboard.writeText(text);
      },
      // The controller passes only links that are full https or mailto addresses.
      openLink: (url) => {
        void vscode.env.openExternal(vscode.Uri.parse(url, true));
      },
      keys: {
        add: () => {
          act(addKey);
        },
        use: (id) => {
          act(() => useKey(id));
        },
        remove: (id) => {
          act(() => removeKey(id));
        },
        rename: (id) => {
          act(() => renameKey(id));
        },
        keepOld: (provider, place) => {
          act(() => keepOldKey(provider, place));
        },
        removeOld: (provider) => {
          act(() => removeOldKey(provider));
        },
      },
      models: {
        open: () => void late.choice?.open(true),
        pick: (name) => void late.choice?.pick(name),
        close: () => late.choice?.close(),
      },
    },
  });
  // What the lists of providers taught, kept by the editor for this
  // extension: the names of models, never anything that decides where a
  // key is sent.
  const knownName = (provider: ModelProvider, address: string): string =>
    `icode.models ${provider} ${address}`;
  const known = (provider: ModelProvider, address: string) => {
    const kept: unknown = context.globalState.get(knownName(provider, address));
    return isKnownModels(kept) ? kept : undefined;
  };
  const tried = new Set<string>();
  // The panel is told which key is in use in this window, which model it
  // is, and which keys are saved, at the start and whenever one of them
  // changes. Only the latest look counts: one that answers late is not told.
  const tellAccess = latestOnly(
    async () => {
      const now = await keys.inUse();
      const all = await keys.list();
      const old = await keys.oldKeys();
      let model: string | undefined;
      if (now !== undefined) {
        const { provider, address } = now.connection;
        const names = known(provider, address);
        const place = knownName(provider, address);
        if (names === undefined && !tried.has(place)) {
          // Asked once per provider and address while the editor is open,
          // also when it fails: the chat box then names the model by its id.
          tried.add(place);
          void late.choice?.learn();
        }
        model = modelLabel(provider, now.info.model, names);
      }
      return {
        access: {
          provider: now?.info.label ?? '',
          hasKey: now !== undefined,
          ...(model === undefined ? {} : { model }),
        },
        keys: {
          items: all.map((one) => ({
            id: one.id,
            label: one.label,
            place: hostOf(one.address),
            ...(one.id === now?.info.id ? { inUse: true as const } : {}),
          })),
          old: old.map((one) => ({
            provider: one.provider,
            own: hostOf(ownAddress(one.provider)),
            ...(one.suggested === undefined ? {} : { suggested: hostOf(one.suggested) }),
          })),
        },
      };
    },
    (told) => {
      panel.setAccess(told.access);
      panel.setKeys(told.keys);
    },
  );
  // What the person asks of their keys is done one after another, so that
  // the steps of two never mix. Nothing that goes wrong with one keeps the
  // next from running.
  let acts: Promise<void> = Promise.resolve();
  const act = (what: () => Promise<void>): void => {
    acts = acts
      .then(what)
      .catch(() => {
        void vscode.window.showWarningMessage('iCode could not do that with your keys.');
      })
      .then(tellAccess);
  };
  const warn = (message: string): void => void vscode.window.showWarningMessage(message);
  /** The address of a server, typed in a box of the editor. */
  const askAddress = (problem: (typed: string) => string | undefined) =>
    vscode.window.showInputBox({
      title: 'iCode: address of the server',
      prompt: 'The key will be sent only to this address.',
      placeHolder: 'https://',
      ignoreFocusOut: true,
      validateInput: (typed) => (typed.trim() === '' ? undefined : problem(typed)),
    });
  /** Makes a saved key the one in use here, and says so when messages now go elsewhere. */
  const switchTo = async (id: string): Promise<void> => {
    const before = await keys.inUse();
    if (!(await keys.use(id))) {
      warn('This key is no longer saved.');
      return;
    }
    const now = await keys.inUse();
    if (
      before !== undefined &&
      now !== undefined &&
      before.connection.address !== now.connection.address
    ) {
      // A chat that is continued is sent whole to where its next message goes.
      void vscode.window.showInformationMessage(
        `"${now.info.label}" is now in use in this window. Messages, and a chat you continue, go to ${hostOf(now.connection.address)}.`,
      );
    }
    // Another key may be listed where the one before was refused.
    tried.clear();
    if (now?.connection.provider === 'openai-compatible' && now.info.model === undefined) {
      // Such a server has no model that is used when none is chosen.
      void late.choice?.open();
    }
  };
  /** The key is pasted into the password box of the editor, which no page can read. */
  const addKey = async (): Promise<void> => {
    const added = await enterKey({
      askKey: (says) =>
        vscode.window.showInputBox({
          title: 'iCode: add an API key',
          prompt:
            'Paste your API key. It is kept in the secret storage of the editor and is never shown again.',
          password: true,
          ignoreFocusOut: true,
          validateInput: (typed) => {
            const said = says(typed);
            return said.words === ''
              ? undefined
              : {
                  message: said.words,
                  severity: said.ok
                    ? vscode.InputBoxValidationSeverity.Info
                    : vscode.InputBoxValidationSeverity.Error,
                };
          },
        }),
      askPlace: async () => {
        const places: (vscode.QuickPickItem & { place: KeyPlace })[] = [
          {
            label: 'OpenAI',
            description: hostOf(ownAddress('openai-compatible')),
            place: 'openai',
          },
          {
            label: 'Another server, in the OpenAI format',
            description: 'You give its address',
            place: 'openai-server',
          },
          {
            label: 'Another server, in the Anthropic format',
            description: 'You give its address',
            place: 'anthropic-server',
          },
        ];
        const picked = await vscode.window.showQuickPick(places, {
          title: 'iCode: where does this key belong?',
          placeHolder: 'The key is sent only to the place you choose',
          ignoreFocusOut: true,
        });
        return picked?.place;
      },
      askAddress,
      add: (provider, address, key) => keys.add(provider, address, key),
      warn,
    });
    if (added !== undefined) {
      await switchTo(added.id);
    }
  };
  const useKey = (id: string): Promise<void> => switchTo(id);
  const removeKey = async (id: string): Promise<void> => {
    const saved = (await keys.list()).find((one) => one.id === id);
    if (saved === undefined) {
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      `Remove the saved key "${saved.label}" for ${hostOf(saved.address)}?`,
      {
        modal: true,
        detail:
          'iCode forgets the key. The key itself stays valid until you revoke it at the provider.',
      },
      'Remove',
    );
    if (answer !== 'Remove') {
      return;
    }
    try {
      await keys.remove(id);
    } catch {
      warn(`The key "${saved.label}" could not be removed.`);
    }
  };
  const renameKey = async (id: string): Promise<void> => {
    const saved = (await keys.list()).find((one) => one.id === id);
    if (saved === undefined) {
      return;
    }
    const label = await vscode.window.showInputBox({
      title: 'iCode: name of the saved key',
      prompt: `A name for the key for ${hostOf(saved.address)}.`,
      value: saved.label,
      validateInput: labelProblem,
    });
    if (label !== undefined && labelProblem(label) === undefined) {
      await keys.rename(id, label);
    }
  };
  const OLD_NAMES = { anthropic: 'Anthropic', 'openai-compatible': 'OpenAI or another server' };
  const keepOldKey = async (
    provider: ModelProvider,
    place: 'suggested' | 'own' | 'other',
  ): Promise<void> => {
    const old = (await keys.oldKeys()).find((one) => one.provider === provider);
    if (old === undefined) {
      return;
    }
    let address: string | undefined;
    if (place === 'suggested') {
      address = old.suggested;
    } else if (place === 'own') {
      address = ownAddress(provider);
    } else {
      address = await askAddress(addressProblem);
    }
    if (address === undefined || addressProblem(address) !== undefined) {
      return;
    }
    // Asked by the editor itself, with the whole address: from here on the key is sent there.
    const answer = await vscode.window.showInformationMessage(
      `Use the key saved by an earlier version (${OLD_NAMES[provider]}) for this address?`,
      { modal: true, detail: `${address.trim()}\n\nThe key will be sent only to this address.` },
      'Use it there',
    );
    if (answer !== 'Use it there') {
      return;
    }
    let kept;
    try {
      kept = await keys.keepOldKey(provider, address);
    } catch {
      warn('The key could not be saved. It is as it was.');
      return;
    }
    if ((await keys.inUse()) === undefined) {
      await switchTo(kept.id);
    }
  };
  const removeOldKey = async (provider: ModelProvider): Promise<void> => {
    const answer = await vscode.window.showWarningMessage(
      `Remove the key saved by an earlier version (${OLD_NAMES[provider]})?`,
      {
        modal: true,
        detail:
          'iCode forgets the key. The key itself stays valid until you revoke it at the provider.',
      },
      'Remove',
    );
    if (answer === 'Remove') {
      try {
        await keys.removeOldKey(provider);
      } catch {
        warn('The key could not be removed.');
      }
    }
  };
  late.choice = new ModelChoice({
    current: source,
    list: async (params, signal) => {
      let session;
      try {
        session = await core.session();
      } catch (error) {
        // Why the core did not start is in the log, and is not shown in the list.
        throw new Error('the models could not be listed', { cause: error });
      }
      return listModelsVia(session.connection, params, signal);
    },
    keepModel: async (id, model) => {
      await keys.keepModel(id, model);
      tellAccess();
    },
    show: (note) => {
      panel.showModels(note);
    },
    learned: (provider, baseUrl, names) => {
      void context.globalState
        .update(knownName(provider, baseUrl), names)
        .then(tellAccess, () => undefined);
    },
    warn,
  });
  tellAccess();
  const chatView = new ChatViewProvider(context.extensionUri, panel);

  context.subscriptions.push(
    log,
    {
      dispose: () => {
        core.dispose();
      },
    },
    // The panel keeps its conversation while the view is hidden.
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, chatView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    context.secrets.onDidChange(() => {
      // Another key may be listed where the one before was refused.
      tried.clear();
      tellAccess();
    }),
    vscode.workspace.onDidChangeConfiguration((changed) => {
      if (
        changed.affectsConfiguration('icode.provider') ||
        changed.affectsConfiguration('icode.baseUrl')
      ) {
        // What is suggested for a key of an earlier version follows them.
        tellAccess();
      }
      if (changed.affectsConfiguration('icode.edits') && modeWrites.pending === 0) {
        panel.setMode(readChangeMode());
      }
    }),
    // The saved keys are listed in the panel, above the message box.
    vscode.commands.registerCommand('icode.setApiKey', async () => {
      await focusPanel();
      panel.showKeys();
    }),
    // The list opens in the panel, above the message box.
    vscode.commands.registerCommand('icode.chooseModel', async () => {
      await focusPanel();
      void late.choice?.open();
    }),
    // One step to the chat from the title bar of an open editor, also while
    // the side bar that holds it is closed.
    vscode.commands.registerCommand('icode.open', () =>
      vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`),
    ),
    vscode.commands.registerCommand('icode.newChat', () => newChat(panel)),
    vscode.commands.registerCommand('icode.chatHistory', () => showChatHistory(panel)),
  );

  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    return undefined;
  }
  return {
    useModel: async ({ provider, apiKey, baseUrl, model }) => {
      const added = await keys.add(provider, baseUrl ?? ownAddress(provider), apiKey, model);
      await keys.use(added.id);
      tellAccess();
    },
    useNoKey: () => {
      keys.useNone();
      tellAccess();
    },
    sendMessage: async (text) => {
      let reply = '';
      const { stopReason } = await session.send(text, (piece) => {
        reply += piece;
      });
      return { text: reply, stopReason };
    },
    submitInChatView: (text) => panel.submit(text),
    newChat: () => panel.newChat(),
    chats: () => panel.chats(),
    openChat: (key) => panel.open(key),
  };
}

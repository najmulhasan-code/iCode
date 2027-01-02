import type { ModelProvider, StopReason } from '@icode/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { keptSecret } from './keys/accountSecret';
import { ConversationLostError } from './chats/chatErrors';
import { ChatSession, type ReplyEnd } from './chats/chatSession';
import { ChatPanelController, type NewChatResult, type OpenResult } from './chats/chatPanel';
import type { WorkingCount } from './chats/panelInterfaces';
import type { ChatSummary } from './chats/chatList';
import type { Level } from './providers/pickList';
import type { SubmitResult } from './views/openPages';
import { ChatTabs } from './views/chatTab';
import { ChatViewProvider } from './views/chatView';
import { latestOnly, saveKey } from './keys/apiKeyFlow';
import type { KeyPlace } from './keys/keyRules';
import { Connections, hostOf, ownAddress } from './keys/connections';
import { KeyActions, oneAtATime } from './keys/keyActions';
import { CoreProcess } from './core/coreProcess';
import {
  isKnownModels,
  listModelsVia,
  ModelChoice,
  type ModelSource,
  modelLabel,
} from './providers/modelPicker';
import {
  keepAllowedCommands,
  keepChangeMode,
  readAllowedCommands,
  readChangeMode,
  readModelSettings,
} from './core/settings';
import { KeptLevels } from './providers/keptLevels';
import { REVIEW_SCHEME, ReviewFiles } from './changes/reviewFiles';
import { isOpenUnsaved } from './changes/unsavedFiles';
import { findSearchProgram, workspaceConfig } from './core/workspaceConfig';
import { storageConfig } from './core/storageConfig';
import { type Ask, type LocalServer, askPort, findLocalServers } from './providers/localServers';
import { namedFile } from './links/namedFile';
import { pictureSaver } from './drawing/pictureSaver';
import { PictureTabs, readLargePicture } from './drawing/pictureTab';

/** Where the model and its levels the panel last showed are kept, per folder. */
const LAST_SEEN = 'icode.lastSeen';

/** Where it is kept whether the side view was seen last. */
const VIEW_SEEN = 'icode.viewSeen';

/** Where the chats each place showed and what was not sent are kept. */
const KEPT_CHATS = 'icode.keptChats';

/** What the extension hands to its own end-to-end tests. It is not offered in normal use. */
export interface TestApi {
  /** Saves a key for an address and makes it the key in use, with a model. */
  useModel(model: {
    provider: ModelProvider;
    apiKey: string;
    baseUrl?: string;
    model?: string;
  }): Promise<void>;
  useNoKey(): void;
  sendMessage(text: string): Promise<{ readonly text: string; readonly stopReason: StopReason }>;
  /** Submits a message through the open chat panel, as if it had been typed there. */
  submitInChatView(text: string): Promise<SubmitResult>;
  /**
   * Answers the command the chat in the side view asks about with a message,
   * as writing it into the message box does. Gives whether one waited for it.
   */
  answerCommand(text: string): boolean;
  newChat(): Promise<NewChatResult>;
  /** The chats the chat list would show. */
  chats(): ChatSummary[];
  /** Opens a chat in the panel, as picking it from the chat list does. */
  openChat(key: number): Promise<OpenResult>;
  /** Deletes the saved chat of a row of the chat list, as confirming its delete does. */
  deleteChat(key: number): Promise<boolean>;
  /** Stops iCode's engine, as when it crashes. The next message starts a new one. */
  stopEngine(): Promise<void>;
  /** Asks the engine for the saved chats again, as showing the chat list does, and fails when it cannot. */
  refreshChats(): Promise<void>;
  /** Whether the side view is seen now. */
  sideViewVisible(): boolean;
  /** Whether the page of the side view has loaded, which it has a moment after the view opens. */
  sidePageOpen(): boolean;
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

/** Closes the core in order when the window closes: set while the extension is active. */
let closeCore: (() => Promise<void>) | undefined;

/** Called by VS Code when the window closes or the extension is turned off. */
export function deactivate(): Promise<void> | undefined {
  return closeCore?.();
}

/** Called by VS Code the first time the extension is needed. */
export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const log = vscode.window.createOutputChannel('iCode', { log: true });
  // Filled in below, because the core and the session refer to each other.
  const routes: { chat?: ChatSession } = {};
  // The same for the panel and the choice of the model.
  const late: { choice?: ModelChoice } = {};
  const core = new CoreProcess({
    // The engine as the build puts it beside the extension.
    corePath: context.asAbsolutePath('dist/bundle/core/main.js'),
    clientVersion: (context.extension.packageJSON as { version: string }).version,
    log: (text) => {
      log.info(text);
    },
    onNotification: (notification) => routes.chat?.handleNotification(notification),
    // Where the core keeps the chats and what it needs to put files back.
    storage: () =>
      storageConfig(
        process.env.ICODE_HOME,
        homedir(),
        (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
        realpath,
      ),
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
    // Read each time, never copied.
    environment: () => process.env,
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
          label: now.info.label,
          inUse: true,
        };
  };
  /** The saved keys whose models are listed together, the one in use first. */
  const sources = async (): Promise<ModelSource[]> => {
    const inUse = (await keys.inUse())?.info.id;
    return (await keys.shown())
      .map(({ connection, info }) => ({
        id: connection.id,
        provider: connection.provider,
        baseUrl: connection.address,
        apiKey: connection.key,
        ...(info.model === undefined ? {} : { model: info.model }),
        label: info.label,
        ...(connection.id === inUse ? { inUse: true as const } : {}),
      }))
      .sort((one, other) => Number(other.inUse === true) - Number(one.inUse === true));
  };
  const levels = new KeptLevels(context.globalState);
  const accountSecret = keptSecret(context.secrets);
  const session = new ChatSession({
    core,
    level: ({ baseUrl, model }) =>
      baseUrl === undefined || model === undefined ? undefined : levels.of(baseUrl, model),
    readModel: async () => {
      const now = await source();
      if (now === undefined) {
        return undefined;
      }
      const secret = await accountSecret(now.provider);
      return {
        provider: now.provider,
        apiKey: now.apiKey,
        baseUrl: now.baseUrl,
        ...(now.model === undefined ? {} : { model: now.model }),
        ...(secret === undefined ? {} : { accountSecret: secret }),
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
  // The side view is made after the panel, and shows the count from then on.
  let showWorking: (count: WorkingCount) => void = () => undefined;
  // The tabs are made after the panel too.
  let tabs: ChatTabs | undefined = undefined;
  const reviewFiles = new ReviewFiles();
  const savePicture = pictureSaver();
  const pictureTabs = new PictureTabs(context.extensionUri, savePicture);
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(REVIEW_SCHEME, reviewFiles, {
      isReadonly: true,
      isCaseSensitive: true,
    }),
  );
  const panel = new ChatPanelController(session, {
    // Per folder, as the key in use can be.
    lastSeen: {
      read: () => context.workspaceState.get(LAST_SEEN),
      keep: (seen) => void context.workspaceState.update(LAST_SEEN, seen),
    },
    // The editor keeps a state for each open workspace, and opens each in one window only.
    keptChats: {
      read: () => context.workspaceState.get(KEPT_CHATS),
      keep: (chats) => context.workspaceState.update(KEPT_CHATS, chats),
    },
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
      savePicture,
      openPicture: (message) => {
        const picture = readLargePicture(message);
        if (picture !== undefined) {
          pictureTabs.open(picture);
        }
      },
      // The controller passes only links that are full web or mail addresses.
      openLink: (url) => {
        void vscode.env.openExternal(vscode.Uri.parse(url, true));
      },
      openNamed: (name, line = 0) => {
        const folders = (vscode.workspace.workspaceFolders ?? [])
          .filter((folder) => folder.uri.scheme === 'file')
          .map((folder) => folder.uri.fsPath);
        const file = namedFile(name, folders);
        if (file === undefined) {
          // Without its name: a notification makes links of its text, and the name comes from a page.
          void vscode.window.showInformationMessage('iCode opens only files of this workspace.');
          return;
        }
        const uri = vscode.Uri.file(file);
        const at = new vscode.Position(Math.max(0, line - 1), 0);
        const open = async (): Promise<void> => {
          const { type } = await vscode.workspace.fs.stat(uri);
          await ((type & vscode.FileType.Directory) !== 0
            ? vscode.commands.executeCommand('revealInExplorer', uri)
            : // The editor that fits the file, such as the one for pictures.
              vscode.commands.executeCommand(
                'vscode.open',
                uri,
                line > 0 ? { selection: new vscode.Range(at, at) } : {},
              ));
        };
        void open().catch(() => {
          void vscode.window.showInformationMessage('iCode could not open this file.');
        });
      },
      // A rules file the engine named, in a folder of the workspace.
      openFile: (root, path) => {
        const uri = vscode.Uri.joinPath(vscode.Uri.file(root), path);
        void vscode.window.showTextDocument(uri).then(undefined, () => {
          void vscode.window.showInformationMessage(`iCode could not open ${path}.`);
        });
      },
      say: (message) => void vscode.window.showInformationMessage(message),
      showChanges: async ({ title, owner, files, failed }) => {
        const sides = files.map((file) => {
          const uri = vscode.Uri.joinPath(vscode.Uri.file(file.root), file.path);
          const before =
            file.before === undefined
              ? undefined
              : reviewFiles.issue(uri, {
                  owner,
                  size: file.before.size,
                  read: file.before.read,
                  failed: (why) => {
                    failed(`${file.name}: ${why}`);
                  },
                });
          return { uri, before, now: file.now ? uri : undefined };
        });
        const [first] = sides;
        if (sides.length === 1 && first?.before !== undefined && first.now !== undefined) {
          await vscode.commands.executeCommand('vscode.diff', first.before, first.now, title);
          return;
        }
        // A side that is not there is left out, and the editor shows the
        // file as added or removed.
        await vscode.commands.executeCommand(
          'vscode.changes',
          title,
          sides.map(({ uri, before, now }) => [uri, before, now] as const),
        );
      },
      endReviews: (owner) => {
        reviewFiles.drop(owner);
      },
      reveal: (port) => {
        if (port === undefined || tabs?.reveal(port) !== true) {
          void vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
        }
      },
      working: (count) => {
        showWorking(count);
      },
      keys: {
        save: (key, place, address, name) => {
          saveTyped(key, place, address, name);
        },
        rename: (id, name) => {
          act(() => actions.rename(id, name));
        },
        remove: (id) => {
          act(() => actions.remove(id));
        },
        keepOld: (provider, place, address) => {
          act(() => actions.keepOld(provider, place, address));
        },
        removeOld: (provider) => {
          act(() => actions.removeOld(provider));
        },
        useFound: (variable, place) => {
          act(() => actions.useFound(variable, place));
        },
        // What is found on this computer is looked for again, at most every few seconds.
        opened: () => {
          tellAccess();
        },
        useLocal: (port) => {
          // Asked again now: the server may have stopped since the list was shown.
          act(async () => actions.useLocal(port, await askPort(port, ask)));
        },
        show: (id, shown) => {
          act(() => actions.show(id, shown));
        },
      },
      models: {
        open: () => void late.choice?.open(true),
        pick: (name, choice) => void late.choice?.pick(name, choice),
        close: () => late.choice?.close(),
      },
    },
  });
  // The names of the models each provider lists, kept by the editor for the
  // next start. Nothing here decides where a key is sent. The name they are
  // kept under does not spell the address: its path may hold a name.
  const knownName = (provider: ModelProvider, address: string): string =>
    `icode.models.${createHash('sha256').update(`${provider} ${address}`).digest('hex')}`;
  for (const name of context.globalState.keys()) {
    // Lists an earlier version kept under the address itself.
    if (name.startsWith('icode.models ')) {
      void context.globalState.update(name, undefined);
    }
  }
  const known = (provider: ModelProvider, address: string) => {
    const kept: unknown = context.globalState.get(knownName(provider, address));
    return isKnownModels(kept) ? kept : undefined;
  };
  const tried = new Set<string>();
  // Model servers on this computer, asked for again at most every few
  // seconds, so that a list shown again soon does not ask every port again.
  const ask: Ask = (url, init) => fetch(url, init);
  let asked: { at: number; servers: Promise<LocalServer[]> } | undefined;
  const localServers = (): Promise<LocalServer[]> => {
    // In a remote window this computer is the other machine; nothing is looked for there.
    if (vscode.env.remoteName !== undefined) {
      return Promise.resolve([]);
    }
    if (asked === undefined || Date.now() - asked.at > 5000) {
      asked = { at: Date.now(), servers: findLocalServers(ask).catch(() => []) };
    }
    return asked.servers;
  };
  // The panel is told which key is in use in this window, which model it
  // is, and which keys are saved, at the start and whenever one of them
  // changes. Only the latest look counts: one that answers late is not told.
  const tellAccess = latestOnly(
    async () => {
      const now = await keys.inUse();
      const all = await keys.list();
      // What is only offered never keeps the saved keys from being shown.
      const old = await keys.oldKeys().catch(() => []);
      const found = await keys.found().catch(() => []);
      let model: string | undefined;
      let level: Level | undefined;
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
        model = modelLabel(now.info.model, names);
        level = now.info.model === undefined ? undefined : levels.of(address, now.info.model);
      }
      const access = {
        provider: now?.info.label ?? '',
        hasKey: now !== undefined,
        ...(model === undefined ? {} : { model }),
        ...(now !== undefined && now.info.model === undefined
          ? { modelNeeded: true as const }
          : {}),
        ...(now?.info.model === undefined ? {} : { id: now.info.model }),
        ...(level === undefined ? {} : { level }),
      };
      // Told at once: looking for servers can take a second, and a message
      // can be sent as soon as a model is chosen.
      panel.setAccess(access);
      const servers = await localServers();
      // A server that is saved already, with a key or without, is not offered again.
      const local = servers.filter((one) => !all.some((saved) => saved.address === one.address));
      return {
        access,
        keys: {
          items: all.map((one) => ({
            id: one.id,
            label: one.label,
            place: hostOf(one.address),
            ...(one.id === now?.info.id ? { inUse: true as const } : {}),
            ...(one.hidden === true ? { hidden: true as const } : {}),
            ...(one.from === undefined ? {} : { from: one.from }),
            ...(one.waiting === undefined ? {} : { waiting: one.waiting }),
            ...(one.keyless === true ? { keyless: true as const } : {}),
          })),
          local: local.map((one) => ({
            port: one.port,
            label: one.label,
            place: hostOf(one.address),
            ...(one.needsKey === true ? { needsKey: true as const } : {}),
          })),
          found: found.map((one) =>
            'problem' in one
              ? { variable: one.variable, problem: one.problem }
              : {
                  variable: one.variable,
                  label: one.label,
                  place: hostOf(one.address),
                  ...(one.base === undefined ? {} : { base: one.base }),
                },
          ),
          // In a remote window the extension runs, and reads variables, on the other machine.
          ...(vscode.env.remoteName === undefined ? {} : { remote: true as const }),
          old: old.map((one) => ({
            provider: one.provider,
            own: hostOf(ownAddress(one.provider)),
            ...(one.suggested === undefined ? {} : { suggested: hostOf(one.suggested) }),
          })),
        },
      };
    },
    (told) => {
      panel.setDestination(told.keys.items.find((one) => one.inUse === true)?.place);
      panel.setAccess(told.access);
      panel.setKeys(told.keys);
    },
    () => {
      log.info('the saved keys could not be read');
      panel.setKeysFailed();
    },
  );
  // What the person asks of their keys is done one at a time, and the
  // panel is told of the keys again after each.
  const act = oneAtATime(tellAccess, () => {
    void vscode.window.showWarningMessage('iCode could not do that with your keys.');
  });
  const warn = (message: string): void => void vscode.window.showWarningMessage(message);
  const actions = new KeyActions({
    keys,
    confirm: async (question, detail, button) =>
      (await vscode.window.showWarningMessage(question, { modal: true, detail }, button)) ===
      button,
    warn,
    chosen: (now) => {
      // Another key may be listed where the one before was refused.
      tried.clear();
      if (now.info.model === undefined) {
        // No message can be sent before one is chosen.
        void late.choice?.open();
      }
    },
  });
  /** A key typed in the form of the panel is checked and saved, and is then the one in use. */
  const saveTyped = (key: string, place?: KeyPlace, address?: string, name?: string): void => {
    const started = act(async () => {
      const added = await saveKey(
        {
          add: (provider, to, secret, named) => keys.add(provider, to, secret, undefined, named),
          warn,
        },
        key,
        place,
        address,
        name,
      );
      if (added !== undefined) {
        await actions.use(added.id);
      }
    });
    if (!started) {
      warn('The key was not saved. Answer the open question first, then add it again.');
    }
  };
  late.choice = new ModelChoice({
    current: source,
    sources,
    use: async (id) => {
      if (!(await keys.use(id))) {
        throw new Error('the key is no longer saved');
      }
      // Another key may be listed where the one before was refused.
      tried.clear();
      tellAccess();
    },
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
    levelOf: (baseUrl, model) => levels.of(baseUrl, model),
    keepLevel: (baseUrl, model, level) => {
      levels.keep(baseUrl, model, level).catch(() => {
        // The choice still counts in this window.
        warn('iCode could not save this choice. It holds until this window closes.');
      });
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
  // A key of an earlier version that says itself whose it is needs no
  // question: it is carried over, and used when no key is in use here.
  act(async () => {
    const [first] = await keys.keepRecognisedOldKeys();
    if (first !== undefined && (await keys.inUse()) === undefined) {
      await actions.use(first.id);
    }
  });
  const chatView = new ChatViewProvider(context.extensionUri, panel, {
    read: () => context.workspaceState.get(VIEW_SEEN) === true,
    keep: (seen) => void context.workspaceState.update(VIEW_SEEN, seen),
  });
  showWorking = (count) => {
    chatView.setWorking(count);
  };
  const tellTextSize = (): void => {
    const size = vscode.workspace.getConfiguration('chat').get('fontSize');
    if (typeof size === 'number') {
      panel.setTextSize(size);
    }
  };
  tellTextSize();
  const chatTabs = new ChatTabs(context.extensionUri, panel);
  tabs = chatTabs;
  context.subscriptions.push(chatTabs.bringBack());

  closeCore = async () => {
    await Promise.all([panel.close(), core.close()]);
  };
  context.subscriptions.push(
    log,
    {
      dispose: () => {
        closeCore = undefined;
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
      if (changed.affectsConfiguration('chat.fontSize')) {
        tellTextSize();
      }
      if (changed.affectsConfiguration('icode.edits') && modeWrites.pending === 0) {
        panel.setMode(readChangeMode());
      }
    }),
    // The saved keys are listed in the panel, above the message box.
    vscode.commands.registerCommand('icode.setApiKey', async () => {
      await focusPanel();
      tellAccess();
      panel.showKeys();
    }),
    // The list opens in the panel, above the message box.
    vscode.commands.registerCommand('icode.chooseModel', async () => {
      await focusPanel();
      void late.choice?.open();
    }),
    // One step to the chat from the title bar of an open editor: iCode
    // opens in a column of its own at the right of the files, which holds
    // only chats. A chat tab that is open already comes to the front. The
    // view at the side stays as a second place for the chat.
    vscode.commands.registerCommand('icode.open', () => chatTabs.front()),
    vscode.commands.registerCommand('icode.newChat', () => newChat(panel)),
    vscode.commands.registerCommand('icode.chatHistory', () => showChatHistory(panel)),
    // One more chat in a tab of its own, in the column of the chats and
    // never among the files. Each tab holds its own chat.
    vscode.commands.registerCommand('icode.newChatInTab', () => chatTabs.show()),
    // The menu of a picture. The editor hands over what the page wrote beside
    // the picture: its name, which the page that has the picture knows.
    ...(
      [
        ['icode.openPicture', 'large'],
        ['icode.copyPicture', 'copy'],
        ['icode.savePicturePng', 'png'],
        ['icode.savePictureSvg', 'svg'],
      ] as const
    ).map(([command, act]) =>
      vscode.commands.registerCommand(command, (from?: { icodePicture?: unknown }) => {
        const picture = from?.icodePicture;
        if (typeof picture === 'string') {
          const asked = { type: 'pictureAsked', picture, act } as const;
          panel.tellPicture(asked);
          pictureTabs.tell(asked);
        }
      }),
    ),
  );

  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    return undefined;
  }
  // The chat that messages sent without the panel go to, one after another.
  let direct = session.chat();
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
      const onText = (piece: string): void => {
        reply += piece;
      };
      let ended: ReplyEnd;
      try {
        ended = await direct.send(text, onText);
      } catch (error) {
        // A chat the engine lost when it restarted is begun again: nothing was sent.
        if (!(error instanceof ConversationLostError)) {
          throw error;
        }
        direct = session.chat();
        ended = await direct.send(text, onText);
      }
      return { text: reply, stopReason: ended.stopReason };
    },
    submitInChatView: (text) => panel.submit(text),
    answerCommand: (text) => panel.answerCommand(text),
    newChat: () => panel.newChat(),
    chats: () => panel.chats(),
    openChat: (key) => panel.open(key),
    sideViewVisible: () => chatView.visible,
    sidePageOpen: () => panel.isOpen,
    deleteChat: (key) => panel.deleteChat(key),
    stopEngine: () => core.stop(),
    refreshChats: async () => {
      // A list that fails is told here; the panel itself shows none then.
      await session.listSaved();
      await panel.refreshSaved();
    },
  };
}

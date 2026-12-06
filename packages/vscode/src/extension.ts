import type { ModelProvider, StopReason } from '@icode/protocol';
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
import { askForApiKey, latestOnly, PROVIDER_NAMES, sharedGate } from './apiKeyFlow';
import { CoreProcess } from './coreProcess';
import { chooseModel, listModelsVia, modelLabel, type ModelItem } from './modelPicker';
import {
  keepAllowedCommands,
  keepChangeMode,
  keepModel,
  useProvider,
  readAllowedCommands,
  readChangeMode,
  readModelSettings,
  secretName,
} from './settings';
import { isOpenUnsaved } from './unsavedFiles';
import { findSearchProgram, workspaceConfig } from './workspaceConfig';
import { storageConfig } from './storageConfig';

/** What the extension hands to its own end-to-end tests. It is not offered in normal use. */
export interface TestApi {
  setApiKey(provider: ModelProvider, apiKey: string): Promise<void>;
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

function setApiKey(secrets: vscode.SecretStorage): Promise<void> {
  return askForApiKey({
    settings: readModelSettings,
    pick: (items, options) =>
      vscode.window.showQuickPick([...items], { ...options, ignoreFocusOut: true }),
    askKey: (options) =>
      vscode.window.showInputBox({ ...options, password: true, ignoreFocusOut: true }),
    store: (provider, key) => secrets.store(secretName(provider), key),
    useProvider,
    tell: (message) => void vscode.window.showInformationMessage(message),
    warn: (message) => void vscode.window.showWarningMessage(message),
  });
}

/** A list of the editor that is shown at once and fills when the models are there. */
function pickModel(options: {
  readonly title: string;
  readonly placeHolder: string;
  readonly first: readonly ModelItem[];
  readonly loaded: Promise<{ readonly items: readonly ModelItem[]; readonly placeHolder: string }>;
}): Promise<ModelItem | undefined> {
  return new Promise((resolve) => {
    const list = vscode.window.createQuickPick<
      vscode.QuickPickItem & { readonly item: ModelItem }
    >();
    let open = true;
    list.title = options.title;
    list.placeholder = options.placeHolder;
    list.matchOnDescription = true;
    list.ignoreFocusOut = true;
    list.busy = true;
    const lines = (items: readonly ModelItem[]) =>
      items.map((item) => ({
        label: item.label,
        description: item.description,
        // A name can always be typed, whatever the person filters by.
        alwaysShow: item.kind === 'type',
        item,
      }));
    list.items = lines(options.first);
    options.loaded.then(
      (loaded) => {
        if (!open) {
          return;
        }
        list.items = lines(loaded.items);
        // The list opens on the model in use, unless the person is typing.
        const inUse = list.items.find((line) => line.item.kind === 'model' && line.item.inUse);
        if (inUse !== undefined && list.value === '') {
          list.activeItems = [inUse];
        }
        list.placeholder = loaded.placeHolder;
        list.busy = false;
      },
      () => {
        list.busy = false;
      },
    );
    list.onDidAccept(() => {
      const picked = list.selectedItems[0];
      if (picked !== undefined) {
        resolve(picked.item);
        list.hide();
      }
    });
    list.onDidHide(() => {
      open = false;
      // Has no effect after a pick.
      resolve(undefined);
      list.dispose();
    });
    list.show();
  });
}

async function clearApiKey(secrets: vscode.SecretStorage): Promise<void> {
  const { provider } = readModelSettings();
  await secrets.delete(secretName(provider));
  void vscode.window.showInformationMessage(
    `The API key for ${PROVIDER_NAMES[provider]} is removed.`,
  );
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
  const session = new ChatSession({
    core,
    readSettings: readModelSettings,
    readKey: (provider) => context.secrets.get(secretName(provider)),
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
      setKey: () => {
        void vscode.commands.executeCommand('icode.setApiKey');
      },
      chooseModel: () => {
        void vscode.commands.executeCommand('icode.chooseModel');
      },
    },
  });
  // The panel is told whether a key is saved for the provider in use, at
  // the start and whenever the key or the provider changes.
  // Only the latest look counts: one that answers late is not told.
  const tellAccess = latestOnly(
    async () => {
      const { provider, model } = readModelSettings();
      const key = await context.secrets.get(secretName(provider));
      return {
        provider: PROVIDER_NAMES[provider],
        hasKey: key !== undefined && key !== '',
        model: modelLabel(provider, model),
      };
    },
    (access) => {
      panel.setAccess(access);
    },
  );
  tellAccess();
  const boxes = sharedGate();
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
    context.secrets.onDidChange(tellAccess),
    vscode.workspace.onDidChangeConfiguration((changed) => {
      if (
        changed.affectsConfiguration('icode.provider') ||
        changed.affectsConfiguration('icode.model')
      ) {
        tellAccess();
      }
      if (changed.affectsConfiguration('icode.edits') && modeWrites.pending === 0) {
        panel.setMode(readChangeMode());
      }
    }),
    // One set of boxes at a time, whoever asks and for the key or the model:
    // a second request does not close the first, and the settings one flow
    // read are not changed under it by the other.
    vscode.commands.registerCommand(
      'icode.setApiKey',
      boxes(() => setApiKey(context.secrets)),
    ),
    vscode.commands.registerCommand(
      'icode.chooseModel',
      boxes(() =>
        chooseModel({
          settings: readModelSettings,
          readKey: (provider) => context.secrets.get(secretName(provider)),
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
          pick: pickModel,
          askName: ({ validate, ...options }) =>
            vscode.window.showInputBox({
              ...options,
              ignoreFocusOut: true,
              validateInput: validate,
            }),
          keepModel,
          // Once this flow has ended: the two share one set of boxes.
          askKey: () => {
            setTimeout(() => void vscode.commands.executeCommand('icode.setApiKey'), 0);
          },
          warn: (message) => void vscode.window.showWarningMessage(message),
        }),
      ),
    ),
    vscode.commands.registerCommand('icode.clearApiKey', () => clearApiKey(context.secrets)),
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
    setApiKey: async (provider, apiKey) => {
      await context.secrets.store(secretName(provider), apiKey);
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

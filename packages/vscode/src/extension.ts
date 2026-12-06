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
import { latestOnly, PROVIDER_NAMES, saveKey } from './apiKeyFlow';
import { CoreProcess } from './coreProcess';
import { isKnownModels, listModelsVia, ModelChoice, modelLabel } from './modelPicker';
import {
  keepAllowedCommands,
  keepChangeMode,
  keepModel,
  pointAt,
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
      saveKey: (key, place) => {
        // One after another: the steps of two saves never mix.
        saves = saves
          .then(() =>
            saveKey(
              {
                settings: readModelSettings,
                forget: (provider) => context.secrets.delete(secretName(provider)),
                pointAt,
                store: (provider, secret) => context.secrets.store(secretName(provider), secret),
                tell: (message) => void vscode.window.showInformationMessage(message),
                warn: (message) => void vscode.window.showWarningMessage(message),
              },
              key,
              place,
            ).then(
              (saved) => {
                // A server needs its model chosen: the list opens for it.
                const now = readModelSettings();
                if (saved && now.provider === 'openai-compatible' && now.model === undefined) {
                  void late.choice?.open();
                }
              },
              () => undefined,
            ),
          )
          // Nothing that goes wrong with one save keeps the next from running.
          .catch(() => undefined);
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
  const knownName = (provider: ModelProvider, baseUrl: string | undefined): string =>
    `icode.models ${provider} ${baseUrl ?? ''}`;
  const known = (provider: ModelProvider, baseUrl: string | undefined) => {
    const kept: unknown = context.globalState.get(knownName(provider, baseUrl));
    return isKnownModels(kept) ? kept : undefined;
  };
  const tried = new Set<string>();
  let saves: Promise<void> = Promise.resolve();
  // The panel is told whether a key is saved for the provider in use and
  // which model it is, at the start and whenever one of them changes.
  // Only the latest look counts: one that answers late is not told.
  const tellAccess = latestOnly(
    async () => {
      const { provider, model, baseUrl } = readModelSettings();
      const key = await context.secrets.get(secretName(provider));
      const hasKey = key !== undefined && key !== '';
      const names = known(provider, baseUrl);
      const place = knownName(provider, baseUrl);
      if (hasKey && names === undefined && !tried.has(place)) {
        // Asked once per provider and address while the editor is open,
        // also when it fails: the chat box then names the model by its id.
        tried.add(place);
        void late.choice?.learn();
      }
      return {
        provider: PROVIDER_NAMES[provider],
        hasKey,
        model: modelLabel(provider, model, names),
      };
    },
    (access) => {
      panel.setAccess(access);
    },
  );
  late.choice = new ModelChoice({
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
    keepModel,
    show: (note) => {
      panel.showModels(note);
    },
    learned: (provider, baseUrl, names) => {
      void context.globalState
        .update(knownName(provider, baseUrl), names)
        .then(tellAccess, () => undefined);
    },
    warn: (message) => void vscode.window.showWarningMessage(message),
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
        changed.affectsConfiguration('icode.model') ||
        changed.affectsConfiguration('icode.baseUrl')
      ) {
        tellAccess();
      }
      if (changed.affectsConfiguration('icode.edits') && modeWrites.pending === 0) {
        panel.setMode(readChangeMode());
      }
    }),
    // The key is typed in the panel, above the message box.
    // The panel takes the cursor first, so that a key that is pasted lands
    // in the form and never in a file that is open.
    vscode.commands.registerCommand('icode.setApiKey', async () => {
      await focusPanel();
      panel.showKeyForm();
    }),
    // The list opens in the panel, above the message box.
    vscode.commands.registerCommand('icode.chooseModel', async () => {
      await focusPanel();
      void late.choice?.open();
    }),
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

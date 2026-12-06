import { MODEL_PROVIDERS, type ModelProvider, type StopReason } from '@icode/protocol';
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
import { CoreProcess } from './coreProcess';
import {
  keepAllowedCommands,
  keepChangeMode,
  keepProvider,
  PROVIDER_NAMES,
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

async function setApiKey(secrets: vscode.SecretStorage): Promise<void> {
  // The provider first: a key is of one provider, and is sent to no other.
  const current = readModelSettings().provider;
  const picked = await vscode.window.showQuickPick(
    MODEL_PROVIDERS.map((provider) => ({
      label: PROVIDER_NAMES[provider],
      description: provider === current ? 'in use' : '',
      provider,
    })),
    { title: 'iCode: whose API key is it?', ignoreFocusOut: true },
  );
  if (picked === undefined) {
    return;
  }
  const { provider } = picked;
  const apiKey = await vscode.window.showInputBox({
    title: `iCode: API key for ${PROVIDER_NAMES[provider]}`,
    prompt: 'The key is kept in the secret storage of VS Code and is sent only to this provider.',
    password: true,
    ignoreFocusOut: true,
  });
  if (apiKey === undefined || apiKey.trim() === '') {
    return;
  }
  await secrets.store(secretName(provider), apiKey.trim());
  if (provider !== current) {
    await keepProvider(provider);
  }
  void vscode.window.showInformationMessage(
    `The API key for ${PROVIDER_NAMES[provider]} is saved.`,
  );
}

async function clearApiKey(secrets: vscode.SecretStorage): Promise<void> {
  const { provider } = readModelSettings();
  await secrets.delete(secretName(provider));
  void vscode.window.showInformationMessage(`The API key for ${provider} is removed.`);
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
    },
  });
  // The panel is told whether a key is saved for the provider in use, at
  // the start and whenever the key or the provider changes.
  const tellAccess = async (): Promise<void> => {
    const { provider } = readModelSettings();
    const key = await context.secrets.get(secretName(provider));
    panel.setAccess({
      provider: PROVIDER_NAMES[provider],
      hasKey: key !== undefined && key !== '',
    });
  };
  void tellAccess();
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
    context.secrets.onDidChange(() => void tellAccess()),
    vscode.workspace.onDidChangeConfiguration((changed) => {
      if (changed.affectsConfiguration('icode.provider')) {
        void tellAccess();
      }
      if (changed.affectsConfiguration('icode.edits') && modeWrites.pending === 0) {
        panel.setMode(readChangeMode());
      }
    }),
    vscode.commands.registerCommand('icode.setApiKey', () => setApiKey(context.secrets)),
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

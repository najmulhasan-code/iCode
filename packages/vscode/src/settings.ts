import { MODEL_PROVIDERS, type ModelProvider } from '@icode/protocol';
import * as vscode from 'vscode';
import { allowedCommandsOf, withAllowedCommands } from './commandDecisions';
import { CHANGE_MODES, type ChangeMode } from './panelProtocol';

/** The model the user has chosen in the settings. The key is not a setting. */
export interface ModelSettings {
  readonly provider: ModelProvider;
  readonly model?: string;
  readonly baseUrl?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Reads the model settings from the user's own settings only.
 *
 * These settings decide where a saved API key is sent. A workspace is
 * content that may come from someone else, for example a cloned repository,
 * so a value set by a workspace or a folder is never used. The manifest
 * declares the same settings with the `application` scope, which stops VS
 * Code from accepting them there in the first place.
 */
export function readModelSettings(): ModelSettings {
  const config = vscode.workspace.getConfiguration('icode');
  const user = (name: string): unknown => config.inspect<unknown>(name)?.globalValue;
  const chosen = user('provider');
  const provider = MODEL_PROVIDERS.find((known) => known === chosen) ?? 'anthropic';
  const model = text(user('model'));
  const baseUrl = text(user('baseUrl'));
  return {
    provider,
    ...(model === undefined ? {} : { model }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
}

/**
 * Makes a provider and an address the ones in use, in the person's own
 * settings, and takes the model out of them. Without an address the
 * provider's own is used.
 */
export async function pointAt(provider: ModelProvider, baseUrl: string | undefined): Promise<void> {
  const config = vscode.workspace.getConfiguration('icode');
  const own = vscode.ConfigurationTarget.Global;
  // The provider first. Its saved key was removed before, so from this
  // write on no key is in place, whatever address the settings still name:
  // the key of the provider before is never paired with a new address.
  await config.update('provider', provider, own);
  await config.update('model', undefined, own);
  await config.update('baseUrl', baseUrl, own);
}

/** Keeps the model the person chose, in their own settings. */
export async function keepModel(model: string): Promise<void> {
  await vscode.workspace
    .getConfiguration('icode')
    .update('model', model, vscode.ConfigurationTarget.Global);
}

/**
 * How the person wants changes to their files made, from their own
 * settings only: a project they open must not be able to choose for them
 * that its changes are made without being shown.
 */
export function readChangeMode(): ChangeMode {
  const chosen = vscode.workspace.getConfiguration('icode').inspect<unknown>('edits')?.globalValue;
  return CHANGE_MODES.find((mode) => mode === chosen) ?? 'auto';
}

/** Keeps the mode the person chose in the panel, in their own settings. */
export async function keepChangeMode(mode: ChangeMode): Promise<void> {
  await vscode.workspace
    .getConfiguration('icode')
    .update('edits', mode, vscode.ConfigurationTarget.Global);
}

/**
 * The commands the person allowed to run without a question in a folder,
 * each as its words, from their own settings only: a project they open
 * must not be able to allow its own commands. Anything in the setting that
 * is not a list of commands, each a list of words, is left out.
 */
export function readAllowedCommands(root: string): readonly (readonly string[])[] {
  const all = vscode.workspace
    .getConfiguration('icode')
    .inspect<unknown>('allowedCommands')?.globalValue;
  return allowedCommandsOf(all, root);
}

/** Adds commands to the person's list for a folder, in their own settings. */
export async function keepAllowedCommands(
  root: string,
  parts: readonly (readonly string[])[],
): Promise<void> {
  const config = vscode.workspace.getConfiguration('icode');
  const all = config.inspect<unknown>('allowedCommands')?.globalValue;
  await config.update(
    'allowedCommands',
    withAllowedCommands(all, root, parts),
    vscode.ConfigurationTarget.Global,
  );
}

/** Name under which the key of a provider is kept in VS Code's secret storage. */
export function secretName(provider: ModelProvider): string {
  return `icode.apiKey.${provider}`;
}

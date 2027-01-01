import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Manifest {
  readonly displayName: string;
  readonly icon: string;
  readonly capabilities?: {
    readonly untrustedWorkspaces?: { readonly supported?: unknown; readonly description?: unknown };
  };
  readonly contributes: {
    readonly configuration: {
      readonly title: string;
      readonly properties: Readonly<Record<string, { readonly scope?: string }>>;
    };
    readonly commands: readonly {
      readonly command: string;
      readonly category?: string;
      readonly icon?: string | { readonly light: string; readonly dark: string };
    }[];
    readonly keybindings?: unknown;
    readonly viewsContainers: Readonly<
      Record<string, readonly { readonly title: string; readonly icon: string }[]>
    >;
    readonly views: Readonly<
      Record<string, readonly { readonly id: string; readonly name: string }[]>
    >;
    readonly menus: Readonly<
      Record<string, readonly { readonly command: string; when?: string; group?: string }[]>
    >;
  };
}

const manifest = JSON.parse(
  readFileSync(join(__dirname, '..', 'package.json'), 'utf8'),
) as Manifest;

describe('the extension manifest', () => {
  // These settings decide where a saved API key is sent. With the
  // application scope VS Code accepts them from the user's own settings
  // only, so a cloned repository cannot change them through its workspace
  // settings.
  // The same holds for how changes are made: a project must not be able to
  // choose that its changes are made without being shown.
  // And for the commands that run without a question.
  it.each([
    'icode.provider',
    'icode.model',
    'icode.baseUrl',
    'icode.edits',
    'icode.allowedCommands',
  ])('does not let a workspace set %s', (name) => {
    expect(manifest.contributes.configuration.properties[name]?.scope).toBe('application');
  });

  it('offers what can be done with a picture only in the menu of a picture', () => {
    const { menus } = manifest.contributes;
    const acts = (menus['webview/context'] ?? []).map(({ command, when }) => [command, when]);
    expect(acts).toEqual([
      ['icode.openPicture', 'icodePicture && icodePictureLarge'],
      ['icode.copyPicture', 'icodePicture'],
      ['icode.savePicturePng', 'icodePicture'],
      ['icode.savePictureSvg', 'icodePicture && icodePictureSvg'],
    ]);
    const hidden = (menus.commandPalette ?? []).filter(({ when }) => when === 'false');
    expect(hidden.map(({ command }) => command)).toEqual(acts.map(([command]) => command));
  });

  it('declares a scope for every setting, so a new one cannot be added without a decision', () => {
    for (const [name, property] of Object.entries(manifest.contributes.configuration.properties)) {
      expect(property.scope, name).toBeDefined();
    }
  });

  it.each([
    ['icode.newChat', '$(add)', 'navigation@1'],
    ['icode.chatHistory', '$(history)', 'navigation@2'],
    ['icode.setApiKey', '$(key)', 'navigation@3'],
  ])('shows %s as an icon in the title bar of the iCode view only', (name, icon, group) => {
    const command = manifest.contributes.commands.find((entry) => entry.command === name);
    expect(command?.icon).toBe(icon);
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: name,
      when: 'view == icode.chat',
      group,
    });
  });

  it('offers one way to the chat from the title bar of the editor', () => {
    const command = manifest.contributes.commands.find((entry) => entry.command === 'icode.open');
    // The mark in the brand's colours, as the logo in the chat shows it:
    // the green of light themes on light ones, that of dark themes on dark
    // ones. High contrast themes take the file of their kind.
    expect(command?.icon).toEqual({
      light: 'media/brand/mark/icode-mark-for-light.svg',
      dark: 'media/brand/mark/icode-mark-for-dark.svg',
    });
    expect(manifest.contributes.menus['editor/title']).toEqual([
      { command: 'icode.open', group: 'navigation' },
    ]);
  });

  // A name in the store is taken only once, and another extension has the short one.
  it('has its long name in the store, and the short one on its commands and settings', () => {
    expect(manifest.displayName).toBe('iCode: Open-Source Coding Agent');
    expect(manifest.contributes.configuration.title).toBe('iCode');
    expect(new Set(manifest.contributes.commands.map(({ category }) => category))).toEqual(
      new Set(['iCode']),
    );
  });

  it('shows the brand files it names, each of a kind its place takes', () => {
    const container = manifest.contributes.viewsContainers.secondarySidebar?.[0];
    const command = manifest.contributes.commands.find((entry) => entry.command === 'icode.open');
    const titleIcon = command?.icon;
    const files = [
      manifest.icon,
      container?.icon,
      ...(typeof titleIcon === 'object' ? [titleIcon.light, titleIcon.dark] : []),
    ];
    for (const file of files) {
      expect(file).toBeDefined();
      expect(existsSync(join(__dirname, '..', file ?? '')), file).toBe(true);
    }
    // The gallery takes a picture of at least 128 pixels, never a drawing:
    // a PNG, whose width and height follow its signature and header name.
    const png = readFileSync(join(__dirname, '..', manifest.icon));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(128);
    expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(128);
    // The side bar paints its icon in the colour of the theme: no colour of its own.
    const sidebar = readFileSync(join(__dirname, '..', container?.icon ?? ''), 'utf8');
    expect(sidebar).toContain('currentColor');
    expect(sidebar).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
  });

  // Every key that suggests itself is the editor's own on some system, and
  // an extension's key would take it without a word. The person can give
  // the command a key of their choice.
  it('takes no key of its own', () => {
    expect(manifest.contributes.keybindings).toBeUndefined();
  });

  // VS Code shows "Container: View" when the two names differ, and one name when they match.
  it('names the side bar view like its container, so the title reads only iCode', () => {
    // Beside the code, on the side the editor keeps for a chat: the files stay
    // in view on the other side.
    expect(Object.keys(manifest.contributes.viewsContainers)).toEqual(['secondarySidebar']);
    expect(manifest.contributes.viewsContainers.secondarySidebar?.[0]?.title).toBe('iCode');
    expect(manifest.contributes.views.icode?.[0]).toMatchObject({
      id: 'icode.chat',
      name: 'iCode',
    });
  });
});

describe('workspace trust', () => {
  it('keeps iCode off in a workspace that is not trusted, where a repository could steer the agent', () => {
    expect(manifest.capabilities?.untrustedWorkspaces?.supported).toBe(false);
    expect(typeof manifest.capabilities?.untrustedWorkspaces?.description).toBe('string');
  });
});

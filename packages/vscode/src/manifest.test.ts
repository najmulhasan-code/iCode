import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Manifest {
  readonly contributes: {
    readonly configuration: {
      readonly properties: Readonly<Record<string, { readonly scope?: string }>>;
    };
    readonly commands: readonly { readonly command: string; readonly icon?: string }[];
    readonly viewsContainers: Readonly<Record<string, readonly { readonly title: string }[]>>;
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

  it('declares a scope for every setting, so a new one cannot be added without a decision', () => {
    for (const [name, property] of Object.entries(manifest.contributes.configuration.properties)) {
      expect(property.scope, name).toBeDefined();
    }
  });

  it.each([
    ['icode.newChat', '$(add)', 'navigation@1'],
    ['icode.chatHistory', '$(history)', 'navigation@2'],
  ])('shows %s as an icon in the title bar of the iCode view only', (name, icon, group) => {
    const command = manifest.contributes.commands.find((entry) => entry.command === name);
    expect(command?.icon).toBe(icon);
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: name,
      when: 'view == icode.chat',
      group,
    });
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

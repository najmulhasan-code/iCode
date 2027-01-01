import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Workspace, startsThings, holdsSecrets } from './workspace.js';

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true });
  }
});
async function temporary(): Promise<string> {
  const made = await mkdtemp(join(tmpdir(), 'icode-workspace-'));
  folders.push(made);
  return made;
}
/** A workspace with a few files, and a folder beside it that is not part of it. */
async function project() {
  const root = await temporary();
  const outside = await temporary();
  await mkdir(join(root, 'src'));
  await mkdir(join(root, '.git'));
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  await writeFile(join(root, '.git', 'config'), '[core]\n');
  await writeFile(join(root, '.env'), 'KEY=secret\n');
  await writeFile(join(outside, 'private.txt'), 'not yours\n');
  return { root, outside, workspace: await Workspace.open([root]) };
}
/** Makes a link to a folder, or skips the test where that needs a right this run does not have. */
async function link(target: string, at: string, skip: () => void): Promise<void> {
  try {
    // A junction on Windows, where it needs no special right; a link elsewhere.
    await symlink(target, at, 'junction');
  } catch (error) {
    if ((error as { code?: string }).code === 'EPERM') {
      skip();
    }
    throw error;
  }
}

describe('a path a tool is given', () => {
  it('is taken from the folder of the workspace when it is relative, and as it is when it is whole', async () => {
    const { root, workspace } = await project();

    expect(await workspace.locate('src/a.ts', 'read')).toMatchObject({
      relative: 'src/a.ts',
      exists: true,
    });
    expect(await workspace.locate(join(root, 'src', 'a.ts'), 'read')).toMatchObject({
      relative: 'src/a.ts',
      exists: true,
    });
    expect(await workspace.locate('.', 'read')).toMatchObject({ relative: '', exists: true });
    expect(await workspace.locate('src/../src/./a.ts', 'read')).toMatchObject({
      relative: 'src/a.ts',
    });
  });

  it('may name a file that is not there yet, in a folder that is', async () => {
    const { workspace } = await project();

    expect(await workspace.locate('src/new.ts', 'write')).toMatchObject({
      relative: 'src/new.ts',
      exists: false,
    });
    expect(await workspace.locate('nowhere/new.ts', 'write')).toStrictEqual({
      refused: 'the folder of the path is not there',
    });
  });

  it.each(['../outside.txt', '..', 'src/../../x', '../../etc/passwd'])(
    'is refused when %s leads out of the workspace as it is written',
    async (given) => {
      const { workspace } = await project();

      expect(await workspace.locate(given, 'read')).toStrictEqual({
        refused: 'the path is outside the workspace',
      });
    },
  );

  it('is refused when it is a whole path to somewhere else', async () => {
    const { outside, workspace } = await project();

    expect(await workspace.locate(join(outside, 'private.txt'), 'read')).toStrictEqual({
      refused: 'the path is outside the workspace',
    });
  });

  it('is refused when a link inside the workspace leads out of it', async (context) => {
    const { root, outside, workspace } = await project();
    await link(outside, join(root, 'escape'), () => {
      context.skip();
    });

    expect(await workspace.locate('escape/private.txt', 'read')).toStrictEqual({
      refused: 'the path leads outside the workspace through a link',
    });
    expect(await workspace.locate('escape/new.txt', 'write')).toStrictEqual({
      refused: 'the path leads outside the workspace through a link',
    });
    expect(await workspace.locate('escape', 'read')).toStrictEqual({
      refused: 'the path leads outside the workspace through a link',
    });
  });

  it('is refused when it is a link whose end is not there', async (context) => {
    const { root, outside, workspace } = await project();
    // Writing to such a link would make a file where the link points.
    await link(join(outside, 'gone'), join(root, 'dangling'), () => {
      context.skip();
    });

    for (const access of ['read', 'write'] as const) {
      expect(await workspace.locate('dangling', access)).toStrictEqual({
        refused: 'the path is a link that leads nowhere',
      });
    }
    expect(await workspace.locate('dangling/new.txt', 'write')).toStrictEqual({
      refused: 'the folder of the path is not there',
    });
  });

  it('gives one answer for a path outside, whatever is or is not there', async () => {
    const { outside, workspace } = await project();

    for (const given of [join(outside, 'private.txt'), join(outside, 'none.txt')]) {
      expect(await workspace.locate(given, 'read')).toStrictEqual({
        refused: 'the path is outside the workspace',
      });
    }
  });

  it('is followed through a link that stays inside the workspace', async (context) => {
    const { root, workspace } = await project();
    await link(join(root, 'src'), join(root, 'alias'), () => {
      context.skip();
    });

    expect(await workspace.locate('alias/a.ts', 'read')).toMatchObject({ relative: 'src/a.ts' });
  });

  it.each([
    ['nothing', undefined],
    ['a number', 7],
    ['an empty text', ''],
    ['a text with a zero byte', 'src/a.ts\0.png'],
    ['a text that is too long', 'a/'.repeat(3000)],
  ])('is refused when it is %s', async (_name, given) => {
    const { workspace } = await project();

    expect(await workspace.locate(given, 'read')).toHaveProperty('refused');
  });
});

describe('what a tool does not touch', () => {
  it('reads and changes nothing inside .git', async () => {
    const { workspace } = await project();

    expect(await workspace.locate('.git/config', 'read')).toStrictEqual({
      refused: 'nothing inside .git is read by a tool',
    });
    expect(await workspace.locate('.git', 'read')).toHaveProperty('refused');
    expect(await workspace.locate('.git/config', 'write')).toStrictEqual({
      refused: 'nothing inside .git is changed by a tool',
    });
    expect(await workspace.locate('.GIT/hooks/pre-commit', 'write')).toHaveProperty('refused');
    // A file whose name only begins so is an ordinary file.
    expect(await workspace.locate('.gitignore', 'write')).toMatchObject({ exists: false });
  });

  it.each([
    '.env',
    '.ENV',
    'src/.env.local',
    'id_rsa',
    'server.pem',
    'app.KEY',
    '.npmrc',
    'AuthKey.p8',
    'prod.tfvars',
    'terraform.tfstate',
    '.pgpass',
    '.yarnrc.yml',
  ])('does not read or change %s, which usually holds secrets', async (name) => {
    const { root, workspace } = await project();
    await writeFile(join(root, ...name.split('/')), 'x');

    for (const access of ['read', 'write'] as const) {
      expect(await workspace.locate(name, access)).toStrictEqual({
        refused:
          'the file is one that usually holds secrets, and is not used without the approval of the person',
      });
    }
  });

  it('does not reach a file with secrets through a link to it under another name', async (context) => {
    const { root, workspace } = await project();
    await mkdir(join(root, '.ssh'));
    await writeFile(join(root, '.ssh', 'config'), 'Host x\n');
    await link(join(root, '.ssh'), join(root, 'notes'), () => {
      context.skip();
    });

    expect(await workspace.locate('notes/config', 'read')).toHaveProperty('refused');
  });

  it('does not use what is in a folder that usually holds secrets', async () => {
    const { root, workspace } = await project();
    await mkdir(join(root, '.docker'));
    await writeFile(join(root, '.docker', 'config.json'), '{}');

    expect(await workspace.locate('.docker/config.json', 'read')).toHaveProperty('refused');
  });

  it.each([
    ['.env', true],
    ['.env.production', true],
    ['.env.example', false],
    ['credentials.json', true],
    ['secrets.yaml', true],
    ['id_ed25519.pub', true],
    ['keys.ts', false],
    ['environment.ts', false],
    ['monkey', false],
    ['README.md', false],
  ])('takes %s as holding secrets: %s', (name, expected) => {
    expect(holdsSecrets(name)).toBe(expected);
  });
});

describe('opening a workspace', () => {
  it('needs folders that are there, given as whole paths', async () => {
    const root = await temporary();
    await writeFile(join(root, 'file'), '');

    await expect(Workspace.open([])).rejects.toThrow('a workspace needs a folder');
    await expect(Workspace.open(['relative'])).rejects.toThrow('not a whole path');
    await expect(Workspace.open([join(root, 'missing')])).rejects.toThrow('is not there');
    await expect(Workspace.open([join(root, 'file')])).rejects.toThrow('is no folder');
  });

  it('takes a path in any of its folders, and starts a relative one at the first', async () => {
    const one = await temporary();
    const two = await temporary();
    await writeFile(join(two, 'b.ts'), '');
    const workspace = await Workspace.open([one, two]);

    expect(await workspace.locate(join(two, 'b.ts'), 'read')).toMatchObject({
      relative: 'b.ts',
      exists: true,
    });
    expect(await workspace.locate('b.ts', 'read')).toMatchObject({ exists: false });
  });

  it('takes a whole path written through the link the workspace was opened by', async (context) => {
    const { root } = await project();
    const beside = await temporary();
    const through = join(beside, 'opened');
    await link(root, through, () => {
      context.skip();
    });
    const workspace = await Workspace.open([through]);

    expect(await workspace.locate(join(through, 'src', 'a.ts'), 'read')).toMatchObject({
      relative: 'src/a.ts',
      exists: true,
    });
    expect(await workspace.locate(join(through, '.env'), 'read')).toHaveProperty('refused');
    expect(await workspace.locate(join(beside, 'other.txt'), 'read')).toStrictEqual({
      refused: 'the path is outside the workspace',
    });
  });

  it.runIf(process.platform === 'win32')(
    'refuses forms of a path that Windows reads as a device, a stream, or another name',
    async () => {
      const { workspace } = await project();

      for (const given of [
        'src/a.ts:stream',
        'NUL',
        'src/con.txt',
        'src/COM\u00b9',
        'src/a.ts.',
        'src/a.ts ',
        '\\\\server\\share\\x',
      ]) {
        expect(await workspace.locate(given, 'read'), given).toHaveProperty('refused');
      }
    },
  );
});

describe('a name that is kept from tools, under every name a path has', () => {
  it('keeps a link named like a folder of secrets or of the repository, wherever it points', async (context) => {
    const root = await temporary();
    await mkdir(join(root, 'plain'));
    await writeFile(join(root, 'plain', 'notes.txt'), 'nothing secret\n');
    await link(join(root, 'plain'), join(root, '.ssh'), () => context.skip());
    await link(join(root, 'plain'), join(root, 'sub.git'), () => context.skip());
    await mkdir(join(root, 'deep'));
    await link(join(root, 'plain'), join(root, 'deep', '.git'), () => context.skip());
    const workspace = await Workspace.open([root]);

    expect(await workspace.locate('.ssh/notes.txt', 'read')).toHaveProperty('refused');
    expect(await workspace.locate('deep/.git/notes.txt', 'read')).toStrictEqual({
      refused: 'nothing inside .git is read by a tool',
    });
    // A name that only looks alike is a name like any other.
    expect(await workspace.locate('sub.git/notes.txt', 'read')).toMatchObject({
      relative: 'plain/notes.txt',
    });
    expect(await workspace.locate('plain/notes.txt', 'read')).toMatchObject({ exists: true });
  });

  it('keeps a link named like a file of secrets, wherever it points', async (context) => {
    const root = await temporary();
    await writeFile(join(root, 'plain.txt'), 'nothing secret\n');
    try {
      await symlink(join(root, 'plain.txt'), join(root, '.env'), 'file');
    } catch (error) {
      if ((error as { code?: string }).code === 'EPERM') {
        context.skip();
      }
      throw error;
    }
    const workspace = await Workspace.open([root]);

    expect(await workspace.locate('.env', 'read')).toHaveProperty('refused');
    expect(await workspace.locate('.env', 'write')).toHaveProperty('refused');
  });

  it('still keeps a file of secrets that is reached through a link with another name', async (context) => {
    const { root, workspace } = await project();
    await mkdir(join(root, 'conf'));
    await writeFile(join(root, 'conf', '.env'), 'KEY=secret\n');
    await link(join(root, 'conf'), join(root, 'alias'), () => context.skip());

    expect(await workspace.locate('alias/.env', 'read')).toHaveProperty('refused');
    expect(await workspace.locate('alias', 'read')).toMatchObject({ relative: 'conf' });
  });
});

describe('the folder of the files of iCode itself', () => {
  const KEPT = { refused: 'the path is in the folder where iCode keeps its own files' };

  /** A home folder that is opened as the workspace, with the storage in it. */
  async function home(make = true) {
    const root = await temporary();
    const storage = join(root, '.icode');
    await mkdir(join(root, 'work'));
    if (make) {
      await mkdir(join(storage, 'chats'), { recursive: true });
      await writeFile(join(storage, 'chats', 'a.jsonl'), 'a chat\n');
    }
    return { root, storage, workspace: await Workspace.open([root], undefined, storage) };
  }

  it('is neither read nor written by a tool, while what lies beside it is', async () => {
    const { storage, workspace } = await home();

    for (const access of ['read', 'write'] as const) {
      for (const path of [
        '.icode',
        '.icode/chats/a.jsonl',
        // The answer does not tell whether something is there.
        '.icode/chats/none/b.jsonl',
        'work/../.ICODE/chats/a.jsonl',
        join(storage, 'chats', 'a.jsonl'),
      ]) {
        expect(await workspace.locate(path, access), path).toEqual(KEPT);
      }
      expect(await workspace.locate('.icode-notes.md', access)).toMatchObject({ exists: false });
      expect(await workspace.locate('work', access)).toMatchObject({ exists: true });
    }
  });

  it('is not reached through a link', async (context) => {
    const { root, storage, workspace } = await home();
    await link(join(storage, 'chats'), join(root, 'work', 'plain'), () => {
      context.skip();
    });

    expect(await workspace.locate('work/plain/a.jsonl', 'read')).toEqual(KEPT);
    expect(await workspace.locate('work/plain/new.jsonl', 'write')).toEqual(KEPT);
  });

  it('is kept when it is given through a link', async (context) => {
    const { root, storage } = await home();
    const beside = join(await temporary(), 'link');
    await link(root, beside, () => {
      context.skip();
    });
    const workspace = await Workspace.open([root], undefined, join(beside, '.icode'));

    expect(await workspace.locate(join(storage, 'chats', 'a.jsonl'), 'read')).toEqual(KEPT);
    expect(workspace.storageIn(workspace.root)).toBe('.icode');
  });

  it('is kept also when it is made only later', async () => {
    const { storage, workspace } = await home(false);
    expect(await workspace.locate('.icode', 'write')).toEqual(KEPT);

    await mkdir(storage);
    await writeFile(join(storage, 'chats.db'), '');

    expect(await workspace.locate('.icode/chats.db', 'read')).toEqual(KEPT);
  });

  it('is told like any path outside when it is not in the workspace', async () => {
    const { storage, root } = await home();
    const workspace = await Workspace.open([join(root, 'work')], undefined, storage);

    expect(await workspace.locate(join(storage, 'chats', 'a.jsonl'), 'read')).toEqual({
      refused: 'the path is outside the workspace',
    });
    expect(workspace.storageIn(workspace.root)).toBeUndefined();
  });

  it('is no workspace, and neither is a folder in it', async () => {
    const { storage } = await home();

    for (const folder of [storage, join(storage, 'chats')]) {
      await expect(Workspace.open([folder], undefined, storage)).rejects.toThrow('kept from tools');
    }
  });
});

describe('the folders of a workspace', () => {
  it.each(['.ssh', '.git', '.aws', '.SSH'])(
    'are not one that is kept from tools: %s',
    async (name) => {
      const root = await temporary();
      await mkdir(join(root, name, 'inner'), { recursive: true });

      await expect(Workspace.open([join(root, name)])).rejects.toThrow(
        'a folder of the workspace is one that is kept from tools',
      );
      await expect(Workspace.open([root, join(root, name, 'inner')])).rejects.toThrow(
        'a folder of the workspace is one that is kept from tools',
      );
    },
  );

  it('are not a link with a plain name to one that is kept from tools', async (context) => {
    const root = await temporary();
    await mkdir(join(root, '.ssh'));
    await link(join(root, '.ssh'), join(root, 'keys'), () => context.skip());

    await expect(Workspace.open([join(root, 'keys')])).rejects.toThrow(
      'a folder of the workspace is one that is kept from tools',
    );
  });

  it('judge a path from each of them when one lies inside another, in either order', async () => {
    const root = await temporary();
    await mkdir(join(root, 'pkg', '.aws'), { recursive: true });
    await writeFile(join(root, 'pkg', '.env'), 'KEY=secret\n');
    await writeFile(join(root, 'pkg', '.aws', 'credentials'), 'secret\n');
    await writeFile(join(root, 'pkg', 'a.ts'), 'export {};\n');

    for (const order of [
      [root, join(root, 'pkg')],
      [join(root, 'pkg'), root],
    ]) {
      const workspace = await Workspace.open(order);
      expect(await workspace.locate(join(root, 'pkg', '.env'), 'read')).toHaveProperty('refused');
      expect(
        await workspace.locate(join(root, 'pkg', '.aws', 'credentials'), 'read'),
      ).toHaveProperty('refused');
      expect(await workspace.locate(join(root, 'pkg', 'a.ts'), 'read')).toMatchObject({
        exists: true,
      });
    }
  });

  it('names the folder of a path as the client gave it, and as the disk resolves it', async (context) => {
    const { root } = await project();
    const via = join(await temporary(), 'linked');
    await link(root, via, () => {
      context.skip();
    });
    const workspace = await Workspace.open([via]);

    const located = await workspace.locate('src/a.ts', 'write');

    expect(located).toMatchObject({ relative: 'src/a.ts', folder: via });
    expect('root' in located && located.root).not.toBe(via);
  });
});

describe('a path through which a change can become something that runs by itself', () => {
  it.each([
    '.vscode/settings.json',
    'a/b/.husky/x',
    // Read for agents of an editor on this computer, unlike the pipelines beside them.
    '.github/hooks/check.json',
    '.github/agents/helper.md',
    '.GitHub/copy.yml',
    // Any folder in which a program keeps its settings.
    '.tool/settings.json',
    'packages/web/.Tool/Settings.local.json',
    '.tool/hooks.json',
    '.tool/more/hooks/start.sh',
    '.HUSKY/pre-push',
    '.devcontainer/x',
    '.devcontainer.json',
    'app.code-workspace',
    'packages/web/App.Code-Workspace',
    '.pre-commit-config.yaml',
    'lefthook.yml',
    // Names programs that an editor starts.
    '.mcp.json',
    'packages/web/mcp.json',
    'AGENTS.md',
    'packages/web/agents.md',
  ])('is %s', (path) => {
    expect(startsThings(path.split('/'))).toBe(true);
  });

  it.each([
    'src/a.ts',
    // Run by a host after a push, never on this computer.
    '.github/workflows/ci.yml',
    '.circleci/config.yml',
    '.gitlab-ci.yml',
    '.tool/notes.md',
    '.tool/hooks',
    'settings.json',
    'src/hooks/use-cart.ts',
    'vscode/settings.json',
    'docs/.vscode.md',
    'husky/x.yml',
    'a.husky',
    'package.json',
    'Makefile',
    'lefthook.yml/notes.md',
    'code-workspace',
    'mcp.json.md',
    'AGENTS.md.bak',
  ])('is not %s', (path) => {
    expect(startsThings(path.split('/'))).toBe(false);
  });

  it('is told of a path the workspace gives', async () => {
    const { root, workspace } = await project();
    await mkdir(join(root, '.husky'));

    expect(await workspace.locate('.husky/pre-push', 'write')).toMatchObject({ guarded: true });
    expect(await workspace.locate('src/a.ts', 'write')).toMatchObject({ guarded: false });
  });

  it('is every path of a workspace that is itself such a folder, or lies in one', async () => {
    const { root } = await project();
    await mkdir(join(root, '.husky', 'sub'), { recursive: true });
    await mkdir(join(root, '.tool'));
    const inside = await Workspace.open([join(root, '.husky', 'sub')]);
    const itself = await Workspace.open([join(root, '.husky')]);
    const settings = await Workspace.open([join(root, '.tool')]);

    expect(await inside.locate('hook', 'write')).toMatchObject({ guarded: true });
    expect(await itself.locate('sub/hook', 'write')).toMatchObject({ guarded: true });
    expect(await settings.locate('settings.json', 'write')).toMatchObject({ guarded: true });
    expect(await settings.locate('notes.md', 'write')).toMatchObject({ guarded: false });
  });

  it('is told the same way of a file that was there before, also when its folder is gone', async () => {
    const { root, workspace } = await project();
    await mkdir(join(root, '.husky'));
    const itself = await Workspace.open([join(root, '.husky')]);
    const guards = (one: Workspace, path: string): boolean =>
      one.guards(one.folders[0]?.folder ?? '', path);

    expect(guards(workspace, '.vscode/tasks.json')).toBe(true);
    expect(guards(workspace, 'gone/AGENTS.md')).toBe(true);
    expect(guards(workspace, 'gone/a.ts')).toBe(false);
    expect(guards(itself, 'gone/hook')).toBe(true);
  });

  it('is a path that is reached through a link named like such a folder', async (context) => {
    const { root, workspace } = await project();
    await mkdir(join(root, 'cfg'));
    await link(join(root, 'cfg'), join(root, '.vscode'), () => {
      context.skip();
    });

    expect(await workspace.locate('.vscode/tasks.json', 'write')).toMatchObject({
      relative: 'cfg/tasks.json',
      guarded: true,
    });
  });
});

import { describe, expect, it } from 'vitest';
import { LARGEST_PICTURE, type PictureFile, fileNameFor, savePicture } from './pictureFile';

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect fill="url(#a)"/></svg>';

/** An editor whose window gives `place`, and whose disk does what `write` does. */
function editor(place: string | undefined, write: () => Promise<void> = () => Promise.resolve()) {
  const asked: PictureFile[] = [];
  const written: { place: string; bytes: Uint8Array }[] = [];
  const said: string[] = [];
  return {
    asked,
    written,
    said,
    save: (message: Record<string, unknown>) =>
      savePicture<string>(message, {
        ask: (file) => {
          asked.push(file);
          return Promise.resolve(place);
        },
        write: (to, bytes) => {
          written.push({ place: to, bytes });
          return write();
        },
        say: (words) => said.push(words),
      }),
  };
}

describe('saving a picture', () => {
  it('writes once, and to the very path that the window gave', async () => {
    const { save, asked, written, said } = editor('/docs/no ending');
    expect(await save({ format: 'png', data: PNG.buffer, name: 'How an order moves' })).toBe(
      'saved',
    );
    expect(asked.map(({ fileName }) => fileName)).toEqual(['how-an-order-moves.png']);
    expect(written).toEqual([{ place: '/docs/no ending', bytes: PNG }]);
    expect(said).toEqual([]);
  });

  it('writes nothing when the window is closed', async () => {
    const { save, written, said } = editor(undefined);
    expect(await save({ format: 'svg', data: SVG, name: 'a' })).toBe('left');
    expect(written).toEqual([]);
    expect(said).toEqual([]);
  });

  it('leaves a file that is there as it is when the person says so', async () => {
    const written: string[] = [];
    const save = (yes: boolean) =>
      savePicture<string>(
        { format: 'png', data: PNG, name: 'a' },
        {
          ask: () => Promise.resolve('/docs/there.png'),
          mayReplace: () => Promise.resolve(yes),
          write: (to) => {
            written.push(to);
            return Promise.resolve();
          },
          say: () => undefined,
        },
      );
    expect(await save(false)).toBe('left');
    expect(written).toEqual([]);
    expect(await save(true)).toBe('saved');
    expect(written).toEqual(['/docs/there.png']);
  });

  it('says why when the file cannot be written', async () => {
    const { save, said } = editor('/full', () => Promise.reject(new Error('The disk is full.')));
    expect(await save({ format: 'png', data: PNG, name: 'a' })).toBe('failed');
    expect(said).toEqual(['iCode could not save the picture. The disk is full.']);
  });

  it.each<[string, Record<string, unknown>]>([
    ['another kind of file', { format: 'exe', data: PNG, name: 'a' }],
    ['bytes that are no PNG', { format: 'png', data: Uint8Array.of(0x4d, 0x5a, 0, 0), name: 'a' }],
    ['text in the place of a PNG', { format: 'png', data: 'text', name: 'a' }],
    [
      'more than the largest size',
      { format: 'png', data: new Uint8Array(LARGEST_PICTURE + 1).fill(1), name: 'a' },
    ],
    ['no name', { format: 'png', data: PNG }],
    ['an SVG that is something else', { format: 'svg', data: '<html></html>', name: 'a' }],
    [
      'a script in an SVG',
      { format: 'svg', data: '<svg x="1"><script>1</script></svg>', name: 'a' },
    ],
    [
      'a script that is not closed off',
      { format: 'svg', data: '<svg x="1"><script "></svg>', name: 'a' },
    ],
    ['an event in an SVG', { format: 'svg', data: '<svg x="1" onload="f()"></svg>', name: 'a' }],
    [
      'an event without quotes',
      { format: 'svg', data: '<svg x="1"><g onload=f()></g></svg>', name: 'a' },
    ],
    [
      'a change to another part',
      { format: 'svg', data: '<svg x="1"><set href="#b" to="c"/></svg>', name: 'a' },
    ],
    [
      'an address that is written in numbers',
      {
        format: 'svg',
        data: '<svg x="1"><rect style="fill:&#117;rl(//a.example)"/></svg>',
        name: 'a',
      },
    ],
    [
      'a link out of an SVG',
      {
        format: 'svg',
        data: '<svg x="1"><use xlink:href="https://a.example/b#c"/></svg>',
        name: 'a',
      },
    ],
    [
      'an address with zeros before its numbers',
      {
        format: 'svg',
        data: '<svg x="1"><rect style="fill:&#0000117;rl(//a.example)"/></svg>',
        name: 'a',
      },
    ],
    [
      'a ground from outside',
      {
        format: 'svg',
        data: '<svg x="1"><table background="https://a.example/b"></table></svg>',
        name: 'a',
      },
    ],
    [
      'a fill from outside',
      { format: 'svg', data: '<svg x="1"><rect fill="url(https://a.example/)"/></svg>', name: 'a' },
    ],
    [
      'a style from outside',
      {
        format: 'svg',
        data: '<svg x="1"><rect style=\'fill:u\\72l(//a.example)\'/></svg>',
        name: 'a',
      },
    ],
    [
      'a stylesheet',
      { format: 'svg', data: '<svg x="1"><style>@import "//a.example"</style></svg>', name: 'a' },
    ],
    ['an entity', { format: 'svg', data: '<svg x="1"><!ENTITY a "b"></svg>', name: 'a' }],
  ])('refuses %s before it asks anything', async (_what, message) => {
    const { save, asked, written, said } = editor('/a');
    expect(await save(message)).toBe('failed');
    expect(asked).toEqual([]);
    expect(written).toEqual([]);
    expect(said).toHaveLength(1);
  });

  it('takes an SVG whose words only speak of such things', async () => {
    const { save } = editor('/a');
    const data =
      '<svg x="1"><text font-family="&quot;Segoe UI&quot;">onload="a" url(b) &lt;script&gt;</text></svg>';
    expect(await save({ format: 'svg', data, name: 'a' })).toBe('saved');
  });
});

describe('the name proposed for a file', () => {
  it.each([
    ['Tokens for each day', 'tokens-for-each-day.png'],
    ['../../etc/passwd', 'etc-passwd.png'],
    ['C:\\Windows\\a:b*c?', 'c-windows-a-b-c.png'],
    ['Übersicht 図 1', 'übersicht-図-1.png'],
    ['con', 'picture.png'],
    ['...', 'picture.png'],
    ['a'.repeat(200), `${'a'.repeat(60)}.png`],
  ])('%j becomes %s', (name, fileName) => {
    expect(fileNameFor(name, 'png')).toBe(fileName);
  });
});

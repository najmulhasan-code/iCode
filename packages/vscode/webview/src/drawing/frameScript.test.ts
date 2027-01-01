import { fileURLToPath } from 'node:url';
import { type Plugin, build } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';

/** The plugin of the build. It is a plain module, as the configuration that uses it is. */
const { frameScript } = (await import(
  /* @vite-ignore */ new URL('../../../vite.frameScript.mjs', import.meta.url).href
)) as { readonly frameScript: () => Plugin };

describe('the script for the frame that draws, as it is built for the package', () => {
  const files = new Map<string, string>();

  beforeAll(async () => {
    const asked = `${fileURLToPath(new URL('inside/pictures', import.meta.url))}?frame-script`;
    const built = await build({
      configFile: false,
      logLevel: 'error',
      plugins: [frameScript()],
      build: {
        write: false,
        minify: false,
        rolldownOptions: { input: asked, preserveEntrySignatures: 'strict' },
      },
    });
    if (!('output' in built)) {
      throw new Error('One build gives one result.');
    }
    for (const file of built.output) {
      files.set(file.fileName, file.type === 'chunk' ? file.code : String(file.source));
    }
  }, 120_000);

  it('has Mermaid in it, and nothing of ELK, whose licence does not suit the package', () => {
    const script = [...files].find(([name]) => name.endsWith('.js'))?.[1] ?? '';

    expect(script).toContain('flowchart');
    expect(script).toContain('ELK is not included.');
    expect(script).not.toContain('org.eclipse.elk');
  });

  it('comes with the licences of everything that is in it', () => {
    const licences = files.get('licenses-pictures.md') ?? '';

    expect(licences).toMatch(/^## mermaid /m);
    expect(licences).toMatch(/^## dompurify /m);
    expect(licences).not.toMatch(/elkjs/);
  });
});

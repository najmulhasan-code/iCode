import { type ReactNode, use, useEffect, useState } from 'react';
import { ActIcon, type Act, type Ended, useAct } from '../copy';
import type { MadeFile, PictureFormat } from './messages';
import { PictureWays, hearMenu } from './ways';

/**
 * What a picture gives so that it can be copied, saved and opened large. A
 * flat picture and a 3D scene give the same; a scene has no `svg`.
 */
export interface Offer {
  readonly name: string;
  /** Makes the picture as it is seen now into a PNG, at twice its size and with a ground. */
  readonly png: () => Promise<MadeFile>;
  /** Makes it into an SVG that stands alone. */
  readonly svg?: () => Promise<MadeFile>;
  /** Opens it large. */
  readonly open?: () => void;
}

const CANNOT_COPY = 'this window does not let pictures onto the clipboard';

/**
 * Puts a PNG on the clipboard. The page does it: what an extension can reach
 * takes text only. The clipboard is asked for at once, while the press of the
 * person still counts, and gets the picture when it is made.
 */
async function copyPng(make: Offer['png']): Promise<Ended> {
  let why = CANNOT_COPY;
  const png = make().then((made) => {
    if ('file' in made) {
      return new Blob([made.file], { type: 'image/png' });
    }
    why = made.notMade;
    throw new Error(why);
  });
  // After the menu of the editor the focus is on its way back to the page,
  // and a page without it may not write to the clipboard.
  if (!document.hasFocus()) {
    window.focus();
    await new Promise<void>((resolve) => {
      const go = (): void => {
        clearTimeout(late);
        resolve();
      };
      const late = setTimeout(go, 1_000);
      window.addEventListener('focus', go, { once: true });
    });
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return 'done';
  } catch {
    // When it was the picture that could not be made, the reason is known by now.
    png.catch(() => undefined);
    return { failed: why };
  }
}

/** The icons and the menu of a picture, around the picture itself. */
export function PictureTools({
  offer,
  children,
}: {
  offer: Offer;
  children: ReactNode;
}): ReactNode {
  const ways = use(PictureWays);
  const [id] = useState(() => crypto.randomUUID());
  const saveAs = async (format: PictureFormat): Promise<Ended> => {
    const made = await (format === 'svg' ? offer.svg : offer.png)?.();
    if (made === undefined || ways === undefined) {
      return { failed: '' };
    }
    if ('notMade' in made) {
      return { failed: made.notMade };
    }
    const end = await ways.save({ format, data: made.file, name: offer.name });
    return end === 'saved' ? 'done' : end === 'left' ? 'left' : { failed: '' };
  };
  const copy = useAct(() => copyPng(offer.png));
  const [format, setFormat] = useState<PictureFormat>('png');
  const save = useAct(() => saveAs('png'));
  const saveSvg = useAct(() => saveAs('svg'));
  const { start: startCopy } = copy;
  const { start: startSave } = save;
  const { start: startSvg } = saveSvg;
  useEffect(
    () =>
      hearMenu(id, (act) => {
        if (act === 'copy') {
          startCopy();
        } else {
          setFormat(act);
          (act === 'svg' ? startSvg : startSave)();
        }
      }),
    [id, startCopy, startSave, startSvg],
  );
  if (ways === undefined) {
    return children;
  }
  // One icon stands for both files, and says what came of the one asked for last.
  const saving: Act = format === 'svg' && saveSvg.state !== 'idle' ? saveSvg : save;
  const open = offer.open;
  return (
    <div
      className="picture-tools-around"
      // What the menu of the editor shows for a right click here, and tells the extension.
      data-vscode-context={JSON.stringify({
        icodePicture: id,
        icodePictureSvg: offer.svg !== undefined,
        preventDefaultContextMenuItems: true,
      })}
    >
      {children}
      <div className="picture-tools" role="group" aria-label={`Picture: ${offer.name}`}>
        {open !== undefined && (
          <ActIcon
            icon="large"
            words={{ does: 'Open large', done: '', failed: '' }}
            act={{ state: 'idle', why: '', start: open }}
          />
        )}
        <ActIcon
          icon="copy"
          words={{ does: 'Copy picture', done: 'Copied', failed: 'Could not copy' }}
          act={copy}
        />
        <ActIcon
          icon="save"
          words={{ does: 'Save picture', done: 'Saved', failed: 'Could not save' }}
          act={{
            ...saving,
            start: () => {
              setFormat('png');
              startSave();
            },
          }}
        />
      </div>
    </div>
  );
}

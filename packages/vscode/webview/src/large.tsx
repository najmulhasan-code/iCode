import { createRoot } from 'react-dom/client';
import type { SaveEnd } from '../../src/drawing/pictureFile';
import type { PictureAsked } from '../../src/panelProtocol';
import { createBridge, fromVsCode } from './bridge';
import { type LargeOne, LargeView } from './drawing/large';
import { PictureWays, chosenInMenu } from './drawing/ways';
import './styles.css';

/** The page of a tab that shows one picture large. It knows nothing of the chat the picture is from. */

type Told =
  | ({ readonly type: 'largePicture' } & LargeOne)
  | { readonly type: 'pictureSaved'; readonly id: number; readonly end: SaveEnd }
  | PictureAsked;

const bridge = createBridge();
const saves = new Map<number, (end: SaveEnd) => void>();
const ways: PictureWays = {
  save: (file) =>
    new Promise((resolve) => {
      const id = saves.size + 1;
      saves.set(id, resolve);
      bridge.post({ type: 'savePicture', id, ...file });
    }),
};

const place = document.getElementById('root');
const root = place === null ? undefined : createRoot(place);

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (!fromVsCode(event)) {
    return;
  }
  const told = event.data as Told;
  if (told.type === 'largePicture') {
    root?.render(
      <PictureWays value={ways}>
        <LargeView {...told} />
      </PictureWays>,
    );
  } else if (told.type === 'pictureSaved') {
    saves.get(told.id)?.(told.end);
  } else {
    chosenInMenu(told.picture, told.act);
  }
});

bridge.post({ type: 'ready' });

import type { DrawingKind } from '@icode/protocol';
import { createContext } from 'react';
import type { SaveEnd } from '../../../src/drawing/pictureFile';
import type { PictureAct } from '../../../src/panelProtocol';
import type { PictureFormat } from './messages';

/** A file of a picture, for the extension to save. */
export interface SavedFile {
  readonly format: PictureFormat;
  readonly data: ArrayBuffer | string;
  /** What the picture is called. The extension makes the name of the file from it. */
  readonly name: string;
}

/** What the page around a picture can do with it. */
export interface PictureWays {
  save(file: SavedFile): Promise<SaveEnd>;
  /** Opens it large. Not there where it is large already. */
  open?(picture: {
    readonly kind: DrawingKind;
    readonly text: string;
    readonly width: number;
  }): void;
}

export const PictureWays = createContext<PictureWays | undefined>(undefined);

/** The pictures on this page, by the name that the menu of the editor calls them by. */
const pictures = new Map<string, (act: PictureAct) => void>();

/** Has a picture hear what is chosen in its menu. Gives the way to stop that. */
export function hearMenu(picture: string, does: (act: PictureAct) => void): () => void {
  pictures.set(picture, does);
  return () => {
    pictures.delete(picture);
  };
}

/** Something was chosen in the menu of a picture, which can be on another page. */
export function chosenInMenu(picture: string, act: PictureAct): void {
  pictures.get(picture)?.(act);
}

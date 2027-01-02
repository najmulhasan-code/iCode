import type { ImageRef, ImageType } from '@icode/protocol';
import { type MessagePart, type ModelRequest, partText } from '../providers/model.js';

/** A piece of what a message says, as a provider is given it. */
export type Piece =
  | { readonly text: string }
  /** `data`: the bytes as base64. `url`: the same as a data address. */
  | { readonly image: { readonly type: ImageType; readonly data: string; readonly url: string } };

function pieceOf(image: ImageRef, dataOf: ModelRequest['imageData']): Piece {
  const given = dataOf?.(image.id) ?? { instead: 'is not shown to you.' };
  return 'data' in given
    ? {
        image: {
          type: image.type,
          data: given.data,
          url: `data:${image.type};base64,${given.data}`,
        },
      }
    : {
        text: `[An image of ${String(image.width)} by ${String(image.height)} pixels ${given.instead}]\n\n`,
      };
}

/**
 * What some parts of a message say, in order: the images of each text before the
 * text, as the words are mostly about them. Texts that follow one another are
 * one. Beside an image no text is left that holds only white space, which
 * providers refuse.
 */
export function piecesOf(
  parts: readonly MessagePart[],
  dataOf: ModelRequest['imageData'],
): readonly Piece[] {
  const pieces: Piece[] = [];
  for (const part of parts) {
    const images = part.kind === 'text' ? (part.images ?? []) : [];
    for (const piece of [...images.map((one) => pieceOf(one, dataOf)), { text: partText(part) }]) {
      const last = pieces.at(-1);
      if ('text' in piece && last !== undefined && 'text' in last) {
        pieces[pieces.length - 1] = { text: last.text + piece.text };
      } else {
        pieces.push(piece);
      }
    }
  }
  return pieces.length > 1
    ? pieces.filter((piece) => !('text' in piece) || piece.text.trim() !== '')
    : pieces;
}

/** What the images of a tool's result are as pieces. */
export function imagePieces(
  images: readonly ImageRef[] | undefined,
  dataOf: ModelRequest['imageData'],
): readonly Piece[] {
  return (images ?? []).map((image) => pieceOf(image, dataOf));
}

/** The text of pieces that hold no image, and nothing when one of them is an image. */
export function onlyText(pieces: readonly Piece[]): string | undefined {
  return pieces.every((piece) => 'text' in piece)
    ? pieces.map(({ text }) => text).join('')
    : undefined;
}

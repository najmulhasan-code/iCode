import type { ImageRef } from '@icode/protocol';
import { createContext, type ReactNode, use, useEffect, useRef, useSyncExternalStore } from 'react';
import { Icon } from '../controls/controls';
import { ChatImages } from './chatImages';

/** Where the images of the page are. */
export const ImagesHere = createContext(new ChatImages(() => undefined));

/** How far outside the view an image is fetched already, in pixels. */
const AHEAD = 800;
/** No side is thinner, so that an image that is almost a line can be seen. */
const LEAST: Room = { width: 24, height: 24 };

interface Room {
  readonly width: number;
  readonly height: number;
}

/** The size an image is shown in: all of it, in its own shape, and never larger than it is. */
export function shownSize({ width, height }: Room, most: Room, least = LEAST): Room {
  const scale = Math.min(1, most.width / width, most.height / height);
  return {
    width: Math.max(least.width, Math.round(width * scale)),
    height: Math.max(least.height, Math.round(height * scale)),
  };
}

/** One image. Its place has its size before it is here, so that nothing moves when it comes. */
function ChatImage({
  image,
  most,
  least,
  name,
}: {
  image: ImageRef;
  most: Room;
  least?: Room;
  name: string;
}): ReactNode {
  const images = use(ImagesHere);
  const data = useSyncExternalStore(images.subscribe, () => images.dataOf(image.id));
  const place = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = place.current;
    if (data !== undefined || element === null) {
      return undefined;
    }
    const near = new IntersectionObserver(
      (seen) => {
        if (seen.some(({ isIntersecting }) => isIntersecting)) {
          images.want(image.id);
        }
      },
      { scrollMargin: `${String(AHEAD)}px` },
    );
    near.observe(element);
    return () => {
      near.disconnect();
    };
  }, [images, image.id, data]);
  const size = shownSize(image, most, least);
  return (
    <span
      ref={place}
      className="chat-image"
      style={{ width: size.width, aspectRatio: `${String(size.width)} / ${String(size.height)}` }}
    >
      {typeof data === 'string' ? (
        <img
          src={`data:${image.type};base64,${data}`}
          alt={name}
          decoding="sync"
          draggable={false}
        />
      ) : (
        data === null && (
          <span className="gone" role="img" aria-label={`${name}, no longer there`}>
            <Icon name="file-media" />
          </span>
        )
      )}
    </span>
  );
}

const nameOf = (at: number, count: number): string =>
  count === 1 ? 'Image' : `Image ${String(at + 1)} of ${String(count)}`;

/** The images of a message of the person, above its words. Those of a folded task stand back. */
export function SentImages({
  images,
  small,
}: {
  images: readonly ImageRef[];
  small: boolean;
}): ReactNode {
  const most = small
    ? { width: 160, height: 64 }
    : images.length === 1
      ? { width: 320, height: 200 }
      : { width: 180, height: 110 };
  return (
    <div className="sent-images">
      {images.map((image, at) => (
        <ChatImage key={at} image={image} most={most} name={nameOf(at, images.length)} />
      ))}
    </div>
  );
}

/** All of one height, and wide enough that the button does not hide them. */
const IN_BOX: Room = { width: 130, height: 54 };
const LEAST_IN_BOX: Room = { width: 44, height: 54 };

/** The images in the message box, each with a way to take it away again. */
export function BoxImages({
  images,
  onRemove,
}: {
  images: readonly ImageRef[];
  onRemove: (at: number) => void;
}): ReactNode {
  return (
    <ul className="box-images" aria-label="Images of this message">
      {images.map((image, at) => {
        const name = nameOf(at, images.length);
        return (
          <li
            key={`${image.id} ${String(images.slice(0, at).filter(({ id }) => id === image.id).length)}`}
          >
            <ChatImage image={image} most={IN_BOX} least={LEAST_IN_BOX} name={name} />
            <button
              type="button"
              aria-label={`Remove ${name.toLowerCase()}`}
              title="Remove"
              onClick={() => {
                onRemove(at);
              }}
            >
              <Icon name="close" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

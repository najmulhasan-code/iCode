import type { DrawingKind } from '@icode/protocol';
import {
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { pictureName } from '../../../src/pictureName';
import { baseStyles, framePage } from './frame';
import { currentLook, watchLook } from './look';
import type { Drawn, Look, Result } from './messages';
import { type Offer, PictureTools } from './tools';
import { PictureWays } from './ways';
import { drawPicture, fileOf, resultBefore } from './workroom';

/** The narrowest width that a picture is laid out for, in pixels. */
const NARROWEST = 160;
/** A picture is laid out again when the width changes by this much, and not for each pixel. */
const STEP = 20;
/** How long the width has to rest before a picture is laid out again. */
const REST_MS = 200;

/** The scale of a picture: as large as fits, and never so small that a text cannot be read. */
export function scaleOf({ width, leastScale }: Drawn, room: number): number {
  return Math.max(Math.min(1, room / width), Math.min(leastScale, 1.5));
}

/** The frame of a finished picture, in which no script runs. */
export function StillFrame({
  drawn,
  look,
  scale,
}: {
  drawn: Drawn;
  look: Look;
  scale: number;
}): ReactNode {
  const page = useMemo(
    () =>
      framePage({
        css: `${baseStyles(look.font, look.ink, drawn.ground, look.dark)}
html{overflow:hidden}
${drawn.css}`,
        markup: drawn.markup,
      }),
    [drawn, look],
  );
  return (
    <iframe
      title="Picture"
      sandbox=""
      tabIndex={-1}
      srcDoc={page}
      style={{ width: Math.floor(drawn.width * scale), height: Math.ceil(drawn.height * scale) }}
    />
  );
}

/** What can be done with a flat picture that is drawn. */
export function offerOf(kind: DrawingKind, text: string, drawn: Drawn, look: Look): Offer {
  return {
    name: pictureName(kind, text),
    png: () => fileOf({ format: 'png', drawn, look }),
    svg: () => fileOf({ format: 'svg', drawn, look }),
  };
}

/** How far the pointer may move in a click, in pixels. A longer way marks text or moves the picture. */
const CLICK = 4;

/** A finished picture. One that is too wide moves sideways, and a click opens it large. */
function Shown({
  drawn,
  look,
  room,
  open,
}: {
  drawn: Drawn;
  look: Look;
  room: number;
  open: (() => void) | undefined;
}): ReactNode {
  const scale = scaleOf(drawn, room);
  const pressed = useRef<{ x: number; y: number }>(undefined);
  const click = ({ clientX, clientY }: MouseEvent): void => {
    const from = pressed.current;
    const still = from !== undefined && Math.hypot(clientX - from.x, clientY - from.y) <= CLICK;
    // The end of marking a text is no wish to see the picture larger.
    if (still && window.getSelection()?.isCollapsed !== false) {
      open?.();
    }
  };
  return (
    <div
      className={`picture-view ${open === undefined ? '' : 'opens'}`}
      tabIndex={Math.floor(drawn.width * scale) > room ? 0 : undefined}
      onPointerDown={({ clientX, clientY }: PointerEvent) => {
        pressed.current = { x: clientX, y: clientY };
      }}
      onClick={click}
    >
      <StillFrame drawn={drawn} look={look} scale={scale} />
    </div>
  );
}

/** The width of an element once it rests, in steps, and the exact one of now. */
function useRoom(element: { readonly current: HTMLElement | null }) {
  const [room, setRoom] = useState(0);
  const [settled, setSettled] = useState(0);
  useLayoutEffect(() => {
    const measured = element.current;
    if (measured === null) {
      return;
    }
    let rest: ReturnType<typeof setTimeout> | undefined;
    const inSteps = (width: number): number => Math.max(NARROWEST, width - (width % STEP));
    const measure = (width: number): void => {
      setRoom(width);
      clearTimeout(rest);
      rest = setTimeout(() => {
        setSettled(inSteps(width));
      }, REST_MS);
    };
    const now = measured.clientWidth;
    setRoom(now);
    setSettled(inSteps(now));
    const sizes = new ResizeObserver(() => {
      // A part that is hidden has no width to lay a picture out for.
      if (measured.clientWidth > 0) {
        measure(measured.clientWidth);
      }
    });
    sizes.observe(measured);
    return () => {
      clearTimeout(rest);
      sizes.disconnect();
    };
  }, [element]);
  return { room, settled };
}

/** What came of a picture, with what it was drawn from. */
interface Finished {
  readonly result: Result;
  readonly look: Look;
  readonly text: string;
}

/**
 * What a model wrote as a picture, drawn.
 *
 * @param whole Whether all of its text is there. Until then its place is kept free.
 * @param live Whether its reply is still at work. One that cannot be drawn may
 *   then still be corrected, so its place stays as it was before.
 * @param otherwise What is shown when it cannot be drawn.
 */
export function Picture({
  kind,
  text,
  whole,
  live,
  otherwise,
}: {
  readonly kind: DrawingKind;
  readonly text: string;
  readonly whole: boolean;
  readonly live: boolean;
  readonly otherwise: ReactNode;
}): ReactNode {
  const place = useRef<HTMLDivElement>(null);
  const ways = use(PictureWays);
  const look = useSyncExternalStore(watchLook, currentLook);
  const { room, settled } = useRoom(place);
  const [last, setLast] = useState<Finished>();
  const known = whole && settled > 0 ? resultBefore(kind, text, settled, look) : undefined;
  const tell = useEffectEvent((result: Result) => {
    if (result !== last?.result) {
      setLast({ result, look, text });
    }
  });
  useEffect(() => {
    if (!whole || settled === 0) {
      return;
    }
    if (known !== undefined) {
      tell(known);
      return;
    }
    const unwanted = new AbortController();
    void drawPicture(kind, text, settled, look, unwanted.signal).then((result) => {
      if (!unwanted.signal.aborted) {
        tell(result);
      }
    });
    return () => {
      unwanted.abort();
    };
  }, [kind, text, whole, settled, look, known]);
  // While it is drawn for another width or theme, the picture that is there stays.
  const shown =
    known === undefined ? (last?.text === text ? last : undefined) : { result: known, look };
  const open =
    ways?.open === undefined
      ? undefined
      : (): void => {
          ways.open?.({ kind, text, width: settled });
        };
  const toCome = shown === undefined || (live && 'notDrawn' in shown.result);
  return (
    <div className="picture" ref={place}>
      {toCome ? (
        <div className="picture-to-come">Drawing</div>
      ) : 'drawn' in shown.result ? (
        <PictureTools
          offer={{
            ...offerOf(kind, text, shown.result.drawn, shown.look),
            ...(open === undefined ? {} : { open }),
          }}
        >
          <Shown drawn={shown.result.drawn} look={shown.look} room={room} open={open} />
        </PictureTools>
      ) : (
        otherwise
      )}
      {(toCome || 'drawn' in shown.result) && (
        // What is selected on the page and copied has the text of the picture in it.
        <span className="picture-text" aria-hidden="true">
          {text}
        </span>
      )}
    </div>
  );
}

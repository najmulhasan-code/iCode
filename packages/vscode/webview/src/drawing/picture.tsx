import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { baseStyles, framePage } from './frame';
import { wantsStillness } from '../motion';
import { currentLook, watchLook } from './look';
import type { Drawn, Look, PictureKind, Result } from './messages';
import { framesAreGone, watchFrames } from './process';
import { drawPicture, resultBefore } from './workroom';

/** The narrowest width that a picture is laid out for, in pixels. */
const NARROWEST = 160;
/** A picture is laid out again when the width changes by this much, and not for each pixel. */
const STEP = 20;
/** How long the width has to rest before a picture is laid out again. */
const REST_MS = 200;

/** How long a picture takes to grow out of the place that was kept for it. */
const GROW_MS = 260;

/** The size of the smallest text, as a part of the one that reads well, when a picture just fits by it. */
const FITTING = 11 / 12;

/**
 * The scale of a picture: as large as fits, and never so small that a text
 * cannot be read. One that would be a little too wide by that gets a little
 * smaller, so that it can be seen whole.
 */
export function scaleOf({ width, leastScale }: Drawn, room: number): number {
  const fits = Math.min(1, room / width);
  const least = Math.min(leastScale, 1.5);
  return fits >= least * FITTING ? Math.max(fits, Math.min(least, room / width)) : least;
}

/** A finished picture, in a frame where no script runs. One that is too wide moves sideways. */
function Shown({ drawn, look, room }: { drawn: Drawn; look: Look; room: number }): ReactNode {
  const { zoom } = look;
  const scale = scaleOf(drawn, room / zoom) * zoom;
  const size = {
    width: Math.floor(drawn.width * scale),
    height: Math.ceil(drawn.height * scale),
  };
  const gone = useSyncExternalStore(watchFrames, framesAreGone);
  const page = useMemo(
    () =>
      framePage({
        css: `${baseStyles(look.font, look.ink, drawn.ground, look.dark)}
html{overflow:hidden;zoom:${String(zoom)}}
${drawn.css}`,
        markup: drawn.markup,
      }),
    [drawn, look],
  );
  return (
    <div
      className="picture-view"
      {...(size.width > room && { role: 'group', 'aria-label': 'Wide picture', tabIndex: 0 })}
    >
      {gone ? (
        <div style={size} />
      ) : (
        <iframe
          title={drawn.name ?? 'Picture'}
          sandbox=""
          tabIndex={-1}
          srcDoc={page}
          style={size}
        />
      )}
    </div>
  );
}

/** The width a picture is laid out for, once that of the element rests, and the exact one of now. */
function useRoom(element: { readonly current: HTMLElement | null }, zoom: number) {
  const [room, setRoom] = useState(0);
  const [settled, setSettled] = useState(0);
  useLayoutEffect(() => {
    const measured = element.current;
    if (measured === null) {
      return;
    }
    let rest: ReturnType<typeof setTimeout> | undefined;
    const inSteps = (width: number): number =>
      Math.max(NARROWEST, Math.floor((width - (width % STEP)) / zoom));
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
  }, [element, zoom]);
  return { room, settled };
}

/**
 * Lets what comes grow out of the place that was kept for it, so that nothing
 * around it jumps. Out of sight it has its size at once: the page then keeps
 * what is in sight where it is.
 */
function useGrowth(element: { readonly current: HTMLElement | null }, toCome: boolean): void {
  /** The height of the place that was seen, until something comes. */
  const seen = useRef<number>(undefined);
  useEffect(() => {
    if (!toCome) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      seen.current = element.current?.offsetHeight;
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [element, toCome]);
  useLayoutEffect(() => {
    const place = element.current;
    const from = seen.current;
    if (toCome || place === null || from === undefined) {
      return;
    }
    seen.current = undefined;
    const { top, bottom, height } = place.getBoundingClientRect();
    if (bottom > 0 && top < window.innerHeight && !wantsStillness()) {
      place.animate(
        [
          { height: `${String(from)}px`, overflow: 'clip' },
          { height: `${String(height)}px`, overflow: 'clip' },
        ],
        { duration: GROW_MS, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      );
    }
  }, [element, toCome]);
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
  readonly kind: PictureKind;
  readonly text: string;
  readonly whole: boolean;
  readonly live: boolean;
  readonly otherwise: ReactNode;
}): ReactNode {
  const place = useRef<HTMLDivElement>(null);
  const look = useSyncExternalStore(watchLook, currentLook);
  const { room, settled } = useRoom(place, look.zoom);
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
  const toCome = shown === undefined || (live && 'notDrawn' in shown.result);
  useGrowth(place, toCome);
  return (
    <div className="picture" ref={place}>
      {toCome ? (
        <div className="picture-to-come">Drawing</div>
      ) : 'drawn' in shown.result ? (
        <Shown drawn={shown.result.drawn} look={shown.look} room={room} />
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

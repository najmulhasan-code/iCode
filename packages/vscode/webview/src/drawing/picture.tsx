import type { DrawingKind } from '@icode/protocol';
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
import { currentLook, watchLook } from './look';
import type { Drawn, Look, Result } from './messages';
import { drawPicture, resultBefore } from './workroom';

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

/** A finished picture, in a frame where no script runs. One that is too wide moves sideways. */
function Shown({ drawn, look, room }: { drawn: Drawn; look: Look; room: number }): ReactNode {
  const scale = scaleOf(drawn, room);
  const width = Math.floor(drawn.width * scale);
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
    <div className="picture-view" tabIndex={width > room ? 0 : undefined}>
      <iframe
        title="Picture"
        sandbox=""
        tabIndex={-1}
        srcDoc={page}
        style={{ width, height: Math.ceil(drawn.height * scale) }}
      />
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
  const toCome = shown === undefined || (live && 'notDrawn' in shown.result);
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

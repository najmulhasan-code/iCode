import type { DrawingKind } from '@icode/protocol';
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { currentLook, watchLook } from './look';
import type { Drawn, Look, NotDrawn, PictureKind } from './messages';
import { StillFrame, offerOf } from './picture';
import { Scene } from './scene/scene';
import { PictureTools } from './tools';
import { drawPicture } from './workroom';
import { type Place, fitting, moved, zoomed } from './zoom';

/** A picture to be shown large. */
export interface LargeOne {
  readonly kind: DrawingKind;
  readonly text: string;
  /** The width it is laid out for, which is that of the chat it is from. */
  readonly width: number;
}

/** How much one press of a key enlarges a picture, and how far it moves it, in pixels. */
const STEP = 1.25;
const MOVE = 60;

const ARROWS: Record<string, readonly [number, number]> = {
  ArrowLeft: [MOVE, 0],
  ArrowRight: [-MOVE, 0],
  ArrowUp: [0, MOVE],
  ArrowDown: [0, -MOVE],
};

/** A picture that fills the space there is. It can be enlarged further, and moved. */
function Stage({ drawn, look }: { drawn: Drawn; look: Look }): ReactNode {
  const stage = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  // Until the person changes it, the picture fits, whatever becomes of the space.
  const [own, setOwn] = useState<Place>();
  const held = useRef<{ x: number; y: number }>(undefined);
  const [moving, setMoving] = useState(false);
  const place = own ?? fitting(drawn, room);
  const zoom = (by: number, at = { x: room.width / 2, y: room.height / 2 }): void => {
    setOwn(zoomed(place, by, at, fitting(drawn, room).scale));
  };
  useLayoutEffect(() => {
    const element = stage.current;
    if (element === null) {
      return;
    }
    const measure = (): void => {
      setRoom({ width: element.clientWidth, height: element.clientHeight });
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(element);
    element.focus();
    return () => {
      sizes.disconnect();
    };
  }, []);
  const wheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    const { left, top } = stage.current?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 30 : 1;
    // Two fingers that spread come as a wheel with the control key, in small steps.
    const speed = event.ctrlKey ? 0.01 : 0.0015;
    zoom(Math.exp(-event.deltaY * lines * speed), {
      x: event.clientX - left,
      y: event.clientY - top,
    });
  });
  useEffect(() => {
    const element = stage.current;
    // Only a listener that is not passive can keep the page from scrolling.
    element?.addEventListener('wheel', wheel, { passive: false });
    return () => {
      element?.removeEventListener('wheel', wheel);
    };
  }, []);
  const key = (event: KeyboardEvent): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const arrow = ARROWS[event.key];
    if (event.key === '+' || event.key === '=') {
      zoom(STEP);
    } else if (event.key === '-' || event.key === '_') {
      zoom(1 / STEP);
    } else if (event.key === '0') {
      setOwn(undefined);
    } else if (arrow !== undefined) {
      setOwn(moved(place, ...arrow));
    } else {
      return;
    }
    event.preventDefault();
  };
  return (
    <div
      className={`large-stage ${moving ? 'moving' : ''}`}
      ref={stage}
      tabIndex={0}
      role="application"
      aria-label="Picture. Plus and minus change its size, the arrow keys move it, and 0 fits it to the tab."
      onKeyDown={key}
      onPointerDown={(event: PointerEvent) => {
        if (event.button === 0) {
          event.currentTarget.setPointerCapture(event.pointerId);
          held.current = { x: event.clientX, y: event.clientY };
          setMoving(true);
        }
      }}
      onPointerMove={({ clientX, clientY }: PointerEvent) => {
        const from = held.current;
        if (from !== undefined) {
          setOwn(moved(place, clientX - from.x, clientY - from.y));
          held.current = { x: clientX, y: clientY };
        }
      }}
      onLostPointerCapture={() => {
        held.current = undefined;
        setMoving(false);
      }}
    >
      <div
        className="large-picture"
        style={{
          transform: `translate(${String(place.x)}px, ${String(place.y)}px) scale(${String(place.scale)})`,
        }}
      >
        <StillFrame drawn={drawn} look={look} scale={1} />
      </div>
    </div>
  );
}

/**
 * A 3D scene that fills the tab. It runs there as in the chat, in the same
 * closed-off frame, so that it is sharp at this size and can be turned.
 */
function LargeScene({ code }: { code: string }): ReactNode {
  const around = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Its keys work at once. A scene that is still starting takes the focus over.
    around.current?.querySelector<HTMLElement>('.scene-place')?.focus();
  }, []);
  return (
    <div className="large-scene" ref={around}>
      <Scene code={code} whole live={false} otherwise={null} />
    </div>
  );
}

export function LargeView({ kind, text, width }: LargeOne): ReactNode {
  return kind === 'scene' ? (
    <LargeScene code={text} />
  ) : (
    <LargePicture kind={kind} text={text} width={width} />
  );
}

function LargePicture({ kind, text, width }: LargeOne & { readonly kind: PictureKind }): ReactNode {
  const look = useSyncExternalStore(watchLook, currentLook);
  const [last, setLast] = useState<{ drawn: Drawn; look: Look }>();
  const [failed, setFailed] = useState<NotDrawn>();
  useEffect(() => {
    const unwanted = new AbortController();
    void drawPicture(kind, text, width, look, unwanted.signal).then((result) => {
      if (unwanted.signal.aborted) {
        return;
      }
      if ('drawn' in result) {
        setLast({ drawn: result.drawn, look });
      } else {
        setFailed(result.notDrawn);
      }
    });
    return () => {
      unwanted.abort();
    };
  }, [kind, text, width, look]);
  if (last === undefined) {
    return (
      <div className="large-words">
        {failed === undefined ? 'Drawing' : `The picture could not be drawn: ${failed.why}`}
      </div>
    );
  }
  return (
    <PictureTools offer={offerOf(kind, text, last.drawn, last.look)}>
      <Stage drawn={last.drawn} look={last.look} />
    </PictureTools>
  );
}

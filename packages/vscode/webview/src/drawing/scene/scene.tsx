import {
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { pictureName } from '../../../../src/drawing/pictureName';
import { currentLook, watchLook } from '../look';
import { type Offer, PictureTools } from '../tools';
import { PictureWays } from '../ways';
import type { Failure } from './live';
import type { Still } from './messages';
import { SceneRunner, type SceneState, nameOf, stateBefore } from './runner';
import { paintStill } from './still';

/** What went wrong, for the person who reads the chat. */
function wordsFor(failure: Failure): string {
  switch (failure.type) {
    case 'mistake': {
      const { kind, text, line } = failure.mistake;
      const where = line === undefined ? 'its code' : `line ${String(line)} of its code`;
      return `The 3D scene stopped at a mistake in ${where}. ${kind}: ${text}`;
    }
    case 'empty':
      return 'The 3D scene has nothing in it.';
    case 'no-graphics':
      return 'A 3D scene needs the 3D graphics of this computer, which are not available here.';
    case 'lost':
      return 'The 3D graphics of this computer stopped, and the scene with them.';
    case 'stuck':
      return 'The 3D scene was ended because it took too long to answer.';
    case 'long':
      return 'The code of this 3D scene is too long to run.';
  }
}

function Picture({ still, name }: { readonly still: Still; readonly name: string }): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    paintStill(still, canvas.current?.getContext('2d'));
  }, [still]);
  return (
    <canvas ref={canvas} role="img" aria-label={name} width={still.width} height={still.height} />
  );
}

/**
 * What a model wrote as a 3D scene, running in the reply.
 *
 * @param whole Whether all of its code is there. Until then its place is kept free.
 * @param live Whether its reply is still at work. One that cannot be shown may
 *   then still be corrected, so its place stays as it was before.
 * @param otherwise The code as text, for when it cannot be shown.
 */
export function Scene(props: SceneProps): ReactNode {
  // Other code is another scene, with nothing left of the one before.
  return <OneScene key={props.whole ? props.code : ''} {...props} />;
}

interface SceneProps {
  readonly code: string;
  readonly whole: boolean;
  readonly live: boolean;
  readonly otherwise: ReactNode;
}

function OneScene({ code, whole, live, otherwise }: SceneProps): ReactNode {
  const place = useRef<HTMLDivElement>(null);
  const runner = useRef<SceneRunner>(undefined);
  const look = useSyncExternalStore(watchLook, currentLook);
  const newest = useRef(look);
  const [state, setState] = useState<SceneState>(() => stateBefore(code));
  useEffect(() => {
    newest.current = look;
    runner.current?.setLook(look);
  }, [look]);
  useEffect(() => {
    const element = place.current;
    if (!whole || element === null) {
      return;
    }
    const own = new SceneRunner(element, code, newest.current, setState);
    runner.current = own;
    const seen = new IntersectionObserver((entries) => {
      own.setInView(entries.at(-1)?.isIntersecting === true);
    });
    seen.observe(element);
    return () => {
      seen.disconnect();
      own.end();
      runner.current = undefined;
    };
  }, [code, whole]);
  const { running, still } = state;
  const failure = live ? undefined : state.failure;
  const gone = failure !== undefined && !running && still === undefined;
  const ways = use(PictureWays);
  // A click on a scene stops and starts it, so only its icon and its menu open it large.
  const offer: Offer | undefined =
    running || still !== undefined
      ? {
          name: pictureName('scene', code),
          png: async () => {
            const file = await runner.current?.save();
            return file === undefined ? { notMade: 'the scene does not answer' } : { file };
          },
          ...(ways?.open !== undefined &&
            (running || state.failure === undefined) && {
              open: () => {
                const width = place.current?.clientWidth ?? 0;
                ways.open?.({ kind: 'scene', text: code, width });
              },
            }),
        }
      : undefined;
  const wake = (): void => {
    runner.current?.wake();
  };
  return (
    <div className="scene">
      {!gone && (
        <PictureTools offer={offer}>
          <div
            className="scene-place"
            ref={place}
            tabIndex={running ? -1 : 0}
            onPointerEnter={wake}
            // By then the person may have turned it.
            onPointerLeave={() => {
              runner.current?.remember();
            }}
            onFocus={wake}
          >
            {!running && still !== undefined && <Picture still={still} name={nameOf(code)} />}
            {!running && still === undefined && <div className="scene-to-come">Drawing</div>}
          </div>
        </PictureTools>
      )}
      {failure !== undefined && (
        <p className="scene-words" role="status">
          {wordsFor(failure)}
        </p>
      )}
      {failure !== undefined && otherwise}
      {!gone && (
        // What is selected on the page and copied has the code of the scene in it.
        <span className="picture-text" aria-hidden="true">
          {code}
        </span>
      )}
    </div>
  );
}

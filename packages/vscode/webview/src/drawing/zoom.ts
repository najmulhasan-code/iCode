/** Where a picture lies in the space there is, and how much larger than its own size it is. */
export interface Place {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/** Free room around a picture that fits, in pixels. */
const AROUND = 32;
/** The most that a picture is enlarged. */
const MOST = 24;

/** The place where a picture fills the space, in the middle of it. */
export function fitting(picture: Size, room: Size): Place {
  const scale = Math.max(
    0.05,
    Math.min(
      (room.width - 2 * AROUND) / picture.width,
      (room.height - 2 * AROUND) / picture.height,
      MOST,
    ),
  );
  return {
    x: (room.width - picture.width * scale) / 2,
    y: (room.height - picture.height * scale) / 2,
    scale,
  };
}

/** The place after enlarging, where the point `at` stays under the pointer. */
export function zoomed(
  { x, y, scale }: Place,
  by: number,
  at: { readonly x: number; readonly y: number },
  fit: number,
): Place {
  const next = Math.min(MOST, Math.max(Math.min(1, fit) / 2, scale * by));
  const share = next / scale;
  return { x: at.x - (at.x - x) * share, y: at.y - (at.y - y) * share, scale: next };
}

export function moved({ x, y, scale }: Place, across: number, down: number): Place {
  return { x: x + across, y: y + down, scale };
}

import { cannot } from './cannot';
import type { Box } from './box';

/** How a group of parts is laid over what is there already. */
export interface Laid {
  readonly alpha?: number;
  readonly filter?: string;
  readonly blend?: string;
  /** Changes what was painted before it is laid down. */
  readonly then?: (painter: Painter) => void;
}

/** Room around a group for what reaches out of it, such as a shadow, in pixels of the page. */
const AROUND = 100;

/** A canvas, and where the page lies on it. */
export class Painter {
  readonly brush: CanvasRenderingContext2D;
  /** From the pixels of the page to those of the canvas. */
  readonly matrix: DOMMatrix;

  constructor(brush: CanvasRenderingContext2D, matrix: DOMMatrix) {
    this.brush = brush;
    this.matrix = matrix;
  }

  get scale(): number {
    return Math.hypot(this.matrix.a, this.matrix.b);
  }

  /** From here on, what is painted is measured in pixels of the page. */
  onPage(): CanvasRenderingContext2D {
    this.brush.setTransform(this.matrix);
    return this.brush;
  }

  /** From here on, what is painted is measured in the units of a part of a drawing. */
  within(part: SVGGraphicsElement): CanvasRenderingContext2D {
    const own = part.getScreenCTM();
    this.brush.setTransform(
      own === null ? this.matrix : this.matrix.multiply(DOMMatrix.fromMatrix(own)),
    );
    return this.brush;
  }

  /** The same canvas, for a part that is turned or moved. */
  turned(by: DOMMatrix): Painter {
    return new Painter(this.brush, this.matrix.multiply(by));
  }

  /** The same place, on another canvas of the same size. */
  withBrush(brush: CanvasRenderingContext2D): Painter {
    return new Painter(brush, this.matrix);
  }

  /** Paints a part on a canvas of its own first, and then lays it down as a whole. */
  layer(
    part: Element,
    { alpha = 1, filter = 'none', blend = 'normal', then }: Laid,
    paint: (on: Painter) => void,
  ): void {
    const boxes = [part, ...part.querySelectorAll('*')]
      .map((one) => one.getBoundingClientRect())
      .filter(({ width, height }) => width > 0 || height > 0);
    if (boxes.length === 0) {
      return;
    }
    const { x, y, width, height } = this.#onCanvas({
      x: Math.min(...boxes.map((box) => box.left)) - AROUND,
      y: Math.min(...boxes.map((box) => box.top)) - AROUND,
      width:
        Math.max(...boxes.map((box) => box.right)) -
        Math.min(...boxes.map((box) => box.left)) +
        2 * AROUND,
      height:
        Math.max(...boxes.map((box) => box.bottom)) -
        Math.min(...boxes.map((box) => box.top)) +
        2 * AROUND,
    });
    if (width <= 0 || height <= 0) {
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const own = canvas.getContext('2d');
    if (own === null) {
      return cannot('too much in it');
    }
    const painter = new Painter(own, new DOMMatrix([1, 0, 0, 1, -x, -y]).multiply(this.matrix));
    paint(painter);
    then?.(painter);
    const { brush } = this;
    brush.save();
    brush.resetTransform();
    brush.globalAlpha = alpha;
    brush.filter = filter;
    brush.globalCompositeOperation = (
      blend === 'normal' ? 'source-over' : blend
    ) as GlobalCompositeOperation;
    brush.drawImage(canvas, x, y);
    brush.restore();
  }

  /** The whole pixels of the canvas that a box of the page takes. */
  #onCanvas(box: Box): Box {
    const corners = [
      [box.x, box.y],
      [box.x + box.width, box.y],
      [box.x, box.y + box.height],
      [box.x + box.width, box.y + box.height],
    ].map(([x, y]) => new DOMPoint(x, y).matrixTransform(this.matrix));
    const { width, height } = this.brush.canvas;
    const left = Math.max(0, Math.floor(Math.min(...corners.map(({ x }) => x))));
    const top = Math.max(0, Math.floor(Math.min(...corners.map(({ y }) => y))));
    return {
      x: left,
      y: top,
      width: Math.min(width, Math.ceil(Math.max(...corners.map(({ x }) => x)))) - left,
      height: Math.min(height, Math.ceil(Math.max(...corners.map(({ y }) => y)))) - top,
    };
  }
}

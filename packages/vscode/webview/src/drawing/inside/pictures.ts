import type { Answer, NotDrawn, Order, Result } from '../messages';
import { drawMermaid } from './mermaid';
import { drawOwn } from './own';
import { problemOf } from './problem';
import { styleThroughObjects } from './styles';

/**
 * The script of the frame that draws. It gets its orders through a port that
 * only the chat page holds the other end of.
 */
declare global {
  interface Window {
    workroomPort: MessagePort;
  }
}

const port = window.workroomPort;

function reasonOf(error: unknown, { kind, text }: Order): NotDrawn {
  if (kind === 'mermaid') {
    return problemOf(error, text);
  }
  return { why: error instanceof Error ? error.message : 'it cannot be read as SVG or HTML' };
}

async function draw(order: Order): Promise<Result> {
  try {
    return { drawn: await (order.kind === 'mermaid' ? drawMermaid(order) : drawOwn(order)) };
  } catch (error) {
    return { notDrawn: reasonOf(error, order) };
  } finally {
    document.body.replaceChildren();
  }
}

styleThroughObjects();
port.onmessage = ({ data }: MessageEvent<Order>) => {
  void draw(data).then((result) => {
    port.postMessage({ id: data.id, result } satisfies Answer);
  });
};
port.postMessage('ready');

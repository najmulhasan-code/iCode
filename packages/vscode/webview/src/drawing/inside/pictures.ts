import type { Answer, NotDrawn, Order, Result } from '../messages';
import { drawMermaid } from './mermaid';
import { drawOwn } from './own';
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

/** What an error says, and the line it names. */
function reasonOf(error: unknown): NotDrawn {
  const why = error instanceof Error ? error.message : 'It is not a picture.';
  const line = /\bline:? (\d+)/i.exec(why)?.[1];
  return line === undefined ? { why } : { why, line: Number(line) };
}

async function draw(order: Order): Promise<Result> {
  try {
    return { drawn: await (order.kind === 'mermaid' ? drawMermaid(order) : drawOwn(order)) };
  } catch (error) {
    return { notDrawn: reasonOf(error) };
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

import type { Answer, FileOrder, NotDrawn, Order, Result } from '../messages';
import { makeFile } from './file';
import { drawMermaid } from './mermaid';
import { drawOwn } from './own';
import { problemOf } from './problem';
import { styleThroughObjects } from './styles';
import { tryPainting } from './trial';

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

/** What a picture calls itself: its label, or its title as SVG has it. */
function nameIn(markup: string): string {
  const { body } = new DOMParser().parseFromString(markup, 'text/html');
  const named = body.querySelector('body > [aria-label], body > svg > title');
  return named?.getAttribute('aria-label') ?? named?.textContent ?? '';
}

async function draw(order: Order): Promise<Result> {
  try {
    const drawn = await (order.kind === 'mermaid' ? drawMermaid(order) : drawOwn(order));
    await tryPainting(drawn, order.look);
    return { drawn: { ...drawn, name: nameIn(drawn.markup) } };
  } catch (error) {
    return { notDrawn: reasonOf(error, order) };
  } finally {
    document.body.replaceChildren();
  }
}

/** Makes a file of a picture, and sends it without a copy of it staying here. */
async function make(order: FileOrder): Promise<void> {
  const { id } = order;
  try {
    const file = await makeFile(order);
    port.postMessage({ id, file }, typeof file === 'string' ? [] : [file]);
  } catch (error) {
    const why = error instanceof Error ? error.message : 'it cannot be put into an image';
    port.postMessage({ id, notDrawn: { why } });
  } finally {
    document.body.replaceChildren();
  }
}

styleThroughObjects();
port.onmessage = ({ data }: MessageEvent<Order | FileOrder>) => {
  if ('format' in data) {
    void make(data);
    return;
  }
  void draw(data).then((result) => {
    port.postMessage({ id: data.id, result } satisfies Answer);
  });
};
port.postMessage('ready');

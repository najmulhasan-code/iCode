import { describe, expect, it, vi } from 'vitest';
import { ChatPanelController, type PanelMessage } from '../chats/chatPanel';
import type { ChatBackend } from '../chats/panelInterfaces';
import { PageLoads } from './pageLoads';

/** A backend whose sends never end, which is all these tests need. */
const backend: ChatBackend = {
  chat: (conversation) => ({
    conversation,
    sending: false,
    send: () => new Promise(() => undefined),
    cancel: () => undefined,
    add: () => Promise.resolve(undefined),
    take: () => Promise.resolve(false),
  }),
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A view that records what it renders and what it is sent. */
function setup(
  options: { confirmTimeout?: number; tab?: { chat: number }; cursor?: () => boolean } = {},
) {
  const controller = new ChatPanelController(backend, options);
  const rendered: number[] = [];
  const posted: PanelMessage[] = [];
  const loads = new PageLoads(
    controller,
    (message) => posted.push(message),
    (load) => rendered.push(load),
    () => true,
    options.tab,
    options.cursor,
  );
  loads.load();
  /** A document confirms each `show` it receives, as the real page does. */
  const confirm = (load: number, left: unknown = null) => {
    const show = posted.filter((message) => message.type === 'show').at(-1);
    loads.receive({ type: 'switched', seq: show?.type === 'show' ? show.seq : 0, left, load });
  };
  return { controller, loads, rendered, posted, confirm };
}

describe('PageLoads', () => {
  it('attaches the document that says it is ready, and only with its own number', async () => {
    const { controller, loads, rendered } = setup();
    expect(rendered).toEqual([1]);

    loads.receive({ type: 'ready' });
    loads.receive({ type: 'ready', load: 2 });
    expect(controller.isOpen).toBe(false);

    loads.receive({ type: 'ready', load: 1 });
    await settle();
    expect(controller.isOpen).toBe(true);
  });

  it.each([true, false])(
    'puts the cursor in a page only while the person waits there: %s',
    async (waits) => {
      const { loads, posted, confirm } = setup({ cursor: () => waits });
      loads.receive({ type: 'ready', load: 1 });
      await settle();
      confirm(1);
      const focused = () => posted.filter(({ type }) => type === 'focus').length;
      expect(focused()).toBe(waits ? 1 : 0);

      // A document that is loaded again was not asked for by the person.
      loads.load();
      loads.receive({ type: 'ready', load: 2 });
      await settle();
      expect(focused()).toBe(waits ? 1 : 0);
    },
  );

  it('ignores every message from a document that was replaced, however late it arrives', async () => {
    const { controller, loads, rendered, posted, confirm } = setup();
    loads.receive({ type: 'ready', load: 1 });
    await settle();
    confirm(1);
    // The first chat of a controller has the key 1.
    const key = 1;

    loads.load();
    expect(rendered).toEqual([1, 2]);
    loads.receive({ type: 'ready', load: 2 });
    await settle();
    confirm(2);
    loads.receive({ type: 'draft', chat: key, text: 'from the new page', returned: [], load: 2 });

    // The old document's late messages change nothing.
    loads.receive({ type: 'draft', chat: key, text: 'stale', returned: [], load: 1 });
    loads.receive({ type: 'ready', load: 1 });
    loads.receive({ type: 'send', chat: key, id: 1, text: 'stale', draft: '', load: 1 });
    await settle();
    expect(controller.isOpen).toBe(true);
    expect(controller.chats()).toEqual([
      expect.objectContaining({ key, text: 'from the new page', notSent: true }),
    ]);
    expect(posted.filter((message) => message.type === 'error')).toEqual([]);
  });

  it('loads a new document when the controller asks, and listens only to that one', async () => {
    const { controller, loads, rendered } = setup({ confirmTimeout: 200 });
    loads.receive({ type: 'ready', load: 1 });
    // The document never confirms, so the controller asks for a new one.
    await vi.waitFor(() => {
      expect(rendered).toEqual([1, 2]);
    }, 4_000);
    expect(controller.isOpen).toBe(false);
    loads.receive({ type: 'ready', load: 1 });
    await settle();
    expect(controller.isOpen).toBe(false);
    loads.receive({ type: 'ready', load: 2 });
    await settle();
    expect(controller.isOpen).toBe(true);
  });

  it('lets the controller go when the view is gone', async () => {
    const { controller, loads } = setup();
    loads.receive({ type: 'ready', load: 1 });
    await settle();
    loads.dispose();

    expect(controller.isOpen).toBe(false);
    loads.receive({ type: 'ready', load: 1 });
    await settle();
    expect(controller.isOpen).toBe(false);
  });

  it('attaches the documents of a tab with the chat the tab shows, also after a reload', async () => {
    const { controller, loads, posted, confirm } = setup({ tab: { chat: 999 } });
    loads.receive({ type: 'ready', load: 1 });
    await settle();
    confirm(1);
    // A chat that is not known gives a new chat in the tab.
    const shown = loads.chat;
    expect(shown).not.toBe(999);
    loads.receive({ type: 'draft', chat: shown, text: 'kept', returned: [], load: 1 });

    loads.load();
    loads.receive({ type: 'ready', load: 2 });
    await settle();
    expect(posted.filter((message) => message.type === 'show').at(-1)).toMatchObject({
      key: shown,
      draft: 'kept',
    });
    expect(controller.isOpen).toBe(false);
  });

  it('loads a tab again with the chat it was switched to, when the switch was not confirmed', async () => {
    const first = setup({ confirmTimeout: 200, tab: { chat: 999 } });
    first.loads.receive({ type: 'ready', load: 1 });
    await settle();
    first.confirm(1);
    const other = first.loads.chat;
    first.loads.receive({ type: 'draft', chat: other, text: 'kept', returned: [], load: 1 });
    first.loads.dispose();

    // A second tab of the same window switches to that chat, and its page never confirms.
    const { controller } = first;
    const rendered: number[] = [];
    const posted: PanelMessage[] = [];
    const loads = new PageLoads(
      controller,
      (message) => posted.push(message),
      (load) => rendered.push(load),
      () => true,
      { chat: 999 },
    );
    loads.load();
    loads.receive({ type: 'ready', load: 1 });
    await settle();
    const show = posted.filter((message) => message.type === 'show').at(-1);
    loads.receive({
      type: 'switched',
      seq: show?.type === 'show' ? show.seq : 0,
      left: null,
      load: 1,
    });
    loads.receive({ type: 'open', key: other, load: 1 });
    await vi.waitFor(() => {
      expect(rendered).toEqual([1, 2]);
    }, 4_000);
    loads.receive({ type: 'ready', load: 2 });
    await settle();
    expect(posted.filter((message) => message.type === 'show').at(-1)).toMatchObject({
      key: other,
      draft: 'kept',
    });
  });
});

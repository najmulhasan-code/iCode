import { code } from '@streamdown/code';
import {
  type ComponentProps,
  type ReactNode,
  createContext,
  isValidElement,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  type Components,
  Streamdown,
  type StreamdownProps,
  defaultComponents,
  defaultRehypePlugins,
  useIsCodeFenceIncomplete,
} from 'streamdown';
import { CopyButton } from '../controls/copy';
import { Picture } from '../drawing/picture';
import { Scene } from '../drawing/scene/scene';
import { fileOfLink, validateLink } from '../../../src/links/links';

/**
 * How a model's Markdown is turned into the page:
 *
 * - Raw HTML is never rendered: the plugin that would read it is left out,
 *   so any HTML in a reply is shown as text.
 * - Links are judged first. Then the sanitizer runs, then the hardener, with
 *   images removed.
 * - Only these elements survive. Images, forms, media, SVG and maths do not.
 *   A picture that a model writes in a block of its own is drawn apart from
 *   the page, in a closed-off frame.
 *   The plain span is there because the hardener turns a blocked link into a
 *   span holding the link's text, and that text must stay readable.
 * - A link survives only when the shared link check accepts it, or when it
 *   names a file by its path. Any other is plain text with its address
 *   behind it, so that the person never has words to click that do nothing.
 *   A link that survives is drawn
 *   as a link-styled control without an address to follow, so neither the
 *   page nor the editor's own link handling can open it; a click asks the
 *   extension, which checks the link again.
 * - Code blocks get iCode's own copy button, which copies through the
 *   extension and shows success only once the extension confirms it.
 */
export const ALLOWED_ELEMENTS = [
  'p',
  'br',
  'hr',
  'strong',
  'em',
  'del',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'pre',
  'code',
  'a',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'sup',
  'sub',
  'span',
] as const;

type RehypePlugin = NonNullable<StreamdownProps['rehypePlugins']>[number];

/** The hardener function from Streamdown's default list, without its permissive options. */
function hardener(): RehypePlugin {
  const entry = defaultRehypePlugins.harden;
  if (!Array.isArray(entry) || typeof entry[0] !== 'function') {
    throw new Error('Streamdown no longer exports the hardener as expected.');
  }
  return entry[0] as RehypePlugin;
}

const sanitize = defaultRehypePlugins.sanitize;
if (sanitize === undefined) {
  throw new Error('Streamdown no longer exports its sanitizer.');
}

/** A piece of the page as the plugins see it. */
interface PageNode {
  readonly type: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly properties?: Record<string, unknown>;
  readonly children?: PageNode[];
}

/** The most of an address that is shown behind a link that cannot be opened, in characters. */
const SHOWN_ADDRESS = 200;

const wordsOf = (node: PageNode): string =>
  node.value ?? (node.children ?? []).map(wordsOf).join('');

/** An address as it was written, without the signs that stand for others in a link. */
function readable(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

/** Whether what is drawn stands inside a link: then a click on it is for the link alone. */
const InLink = createContext(false);

/**
 * Keeps the links that can be opened. A link to a file begins with `./`
 * after this, the one form of a relative path the hardener keeps. One that
 * cannot be opened loses its address, which is then shown as text.
 */
function judgeLinks(node: PageNode): void {
  const { properties, children = [] } = node;
  children.forEach(judgeLinks);
  if (node.tagName !== 'a' || properties === undefined) {
    return;
  }
  const { href } = properties;
  if (typeof href !== 'string' || validateLink(href) !== '') {
    return;
  }
  const file = fileOfLink(href);
  if (file !== undefined) {
    const line = file.line === undefined ? '' : `#L${String(file.line)}`;
    properties.href = `./${encodeURIComponent(file.path)}${line}`;
    return;
  }
  delete properties.href;
  // While a reply is written, a link that is not whole yet has a stand-in for its address.
  // A place in the reply itself, such as a footnote, leads nowhere and says nothing.
  const address = readable(href);
  if (!/^(?:streamdown:|#)/.test(href) && !wordsOf(node).includes(address)) {
    const shown = address.length > SHOWN_ADDRESS ? `${address.slice(0, SHOWN_ADDRESS)}…` : address;
    children.push({ type: 'text', value: ` (${shown})` });
  }
}

/** What a text is made of at its outermost, besides code, which always reads from left to right. */
const OUTERMOST = /^(?:p|h[1-6]|ul|ol|blockquote|table)$/;

/**
 * Each outermost part is laid out in the direction of its own first words.
 * That of a list or a table holds for all of it, so that its numbers and its
 * columns stand in one order.
 */
function layByFirstWords({ children = [] }: PageNode): void {
  for (const { tagName, properties } of children) {
    if (properties !== undefined && OUTERMOST.test(tagName ?? '')) {
      properties.dir = 'auto';
    }
  }
}

/** The file of a link that `judgeLinks` kept, from the address the hardener made of it. */
const fileKept = (href: string): ReturnType<typeof fileOfLink> =>
  href.startsWith('/') ? fileOfLink(href.slice(1)) : undefined;

export const REHYPE_PLUGINS: RehypePlugin[] = [
  () => judgeLinks as (tree: unknown) => void,
  sanitize,
  [
    hardener(),
    {
      allowedLinkPrefixes: ['*'],
      allowedImagePrefixes: [],
      allowedProtocols: [],
      allowDataImages: false,
      linkBlockPolicy: 'text-only',
      imageBlockPolicy: 'remove',
    },
  ] as RehypePlugin,
  () => layByFirstWords as (tree: unknown) => void,
];

/** Keeps only links on anchors, and only those that can be opened. */
export function transformUrl(url: string, key: string, node: { tagName?: string }): string {
  if (key !== 'href' || node.tagName !== 'a') {
    return '';
  }
  return fileKept(url) === undefined ? validateLink(url) : url;
}

/** The light and dark colour themes of VS Code's own editor. */
const SHIKI_THEMES: ['light-plus', 'dark-plus'] = ['light-plus', 'dark-plus'];

export interface MarkdownProps {
  readonly text: string;
  readonly streaming: boolean;
  /** Whether the reply this is of is still at work, also when this text is finished. */
  readonly live?: boolean;
  readonly onOpenLink: (url: string) => void;
  /** The files that a name in the text can stand for, a line for each. */
  readonly files?: string;
  readonly onOpenFile?: (path: string, line?: number) => void;
  /** Copies text, and resolves with whether it reached the clipboard. */
  readonly onCopy: (text: string) => Promise<boolean>;
}

/** The plain text inside React children, such as the source of a code block. */
export function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child: ReactNode) => textOf(child)).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return textOf(node.props.children);
  }
  return '';
}

/** The file that a name in the text stands for, when it is one that was worked on. */
export function fileNamed(name: string, files: string): string | undefined {
  const paths = files === '' ? [] : files.split('\n');
  const found = paths.filter((path) => path === name || path.endsWith(`/${name}`));
  // A name that several files have says of none that it is meant.
  return paths.includes(name) ? name : found.length === 1 ? found[0] : undefined;
}

const DefaultCode = defaultComponents.code;

/** What the parts of a reply need to know of it. */
type OfReply = Omit<MarkdownProps, 'text'>;
const OfReply = createContext<OfReply>({
  streaming: false,
  onOpenLink: () => undefined,
  onCopy: () => Promise.resolve(false),
});

/**
 * Streamdown's code block, with iCode's copy button on top of it. A block
 * whose language stands for a drawing is drawn, and stays code when it cannot be.
 */
function CodeBlock(props: ComponentProps<typeof DefaultCode>): ReactNode {
  const { streaming, live = false, onCopy } = use(OfReply);
  const source = textOf(props.children);
  const open = useIsCodeFenceIncomplete();
  const kind = /(?:^|\s)language-(mermaid|picture|scene)(?:\s|$)/.exec(props.className ?? '')?.[1];
  const block = (
    <div className="icode-code" dir="ltr">
      <DefaultCode {...props} />
      {!streaming && <CopyButton label="Copy code" onCopy={() => onCopy(source)} />}
    </div>
  );
  // Its last line end belongs to the block around it.
  const text = source.replace(/\n$/, '');
  const shared = { whole: !open, live, otherwise: block };
  if (kind === 'scene') {
    return <Scene code={text} {...shared} />;
  }
  return kind === 'mermaid' || kind === 'picture' ? (
    <Picture kind={kind} text={text} {...shared} />
  ) : (
    block
  );
}

/** A link. Nothing the model wrote is spread onto the control: only the checked address. */
function Link({ href, children }: { href: unknown; children: ReactNode }): ReactNode {
  const { onOpenLink, onOpenFile } = use(OfReply);
  const file = typeof href === 'string' ? fileKept(href) : undefined;
  const url = typeof href === 'string' ? validateLink(href) : '';
  if (url === '' && (file === undefined || onOpenFile === undefined)) {
    return <span>{children}</span>;
  }
  const open = (event: { preventDefault(): void; stopPropagation(): void }): void => {
    event.preventDefault();
    event.stopPropagation();
    if (file === undefined) {
      onOpenLink(url);
    } else {
      onOpenFile?.(file.path, file.line);
    }
  };
  return (
    <span
      role="link"
      tabIndex={0}
      title={
        file === undefined
          ? url
          : `${file.path}${file.line === undefined ? '' : `:${String(file.line)}`}`
      }
      className="icode-link"
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          open(event);
        }
      }}
    >
      <InLink value>{children}</InLink>
    </span>
  );
}

/**
 * Code inside a sentence stays plain inline code. Streamdown sends it to the
 * block renderer unless it has a component of its own. The name of a file
 * that was worked on opens it.
 */
function InlineCode({ children }: { children: ReactNode }): ReactNode {
  const { files = '', onOpenFile } = use(OfReply);
  const inLink = use(InLink);
  const file = onOpenFile === undefined || inLink ? undefined : fileNamed(textOf(children), files);
  const words = (
    <code className="icode-inline-code" dir="ltr">
      {children}
    </code>
  );
  return file === undefined ? (
    words
  ) : (
    <button
      type="button"
      className="file-link"
      title={file}
      onClick={() => {
        onOpenFile?.(file);
      }}
    >
      {words}
    </button>
  );
}

/** A table. The bar that moves a wide one is in sight with it: its own would stand under the last row. */
function Table({ dir, children }: { dir: string | undefined; children: ReactNode }): ReactNode {
  const view = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  /** The width of a table that does not fit. */
  const [wide, setWide] = useState<number>();
  useLayoutEffect(() => {
    const element = view.current;
    if (element === null) {
      return undefined;
    }
    const measure = (): void => {
      const { scrollWidth, clientWidth } = element;
      setWide(scrollWidth > clientWidth + 1 ? scrollWidth : undefined);
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(element);
    if (element.firstElementChild !== null) {
      sizes.observe(element.firstElementChild);
    }
    return () => {
      sizes.disconnect();
    };
  }, []);
  // Where the one that was moved took the other. That it moved tells nothing new.
  const taken = useRef<number>(undefined);
  const take = (from: HTMLElement | null, to: HTMLElement | null): void => {
    if (from !== null && to !== null && from.scrollLeft !== taken.current) {
      to.scrollLeft = from.scrollLeft;
      taken.current = to.scrollLeft;
    }
  };
  return (
    <div data-streamdown="table-wrapper" dir={dir}>
      <div
        ref={view}
        className="table-view"
        onScroll={() => {
          take(view.current, bar.current);
        }}
        {...(wide !== undefined && { role: 'group', 'aria-label': 'Wide table', tabIndex: 0 })}
      >
        <table data-streamdown="table">{children}</table>
      </div>
      {wide !== undefined && (
        // For the pointer alone: with the keyboard the table itself is moved.
        <div
          ref={bar}
          className="table-bar"
          aria-hidden="true"
          tabIndex={-1}
          onScroll={() => {
            take(bar.current, view.current);
          }}
        >
          <div style={{ width: wide }} />
        </div>
      )}
    </div>
  );
}

/**
 * One set for every reply. React takes a new component for a different one and
 * makes its part of the page anew, which would happen with each piece of a
 * reply that is being written.
 */
const COMPONENTS: Components = {
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  inlineCode: ({ children }) => <InlineCode>{children}</InlineCode>,
  code: CodeBlock,
  table: ({ dir, children }) => <Table dir={dir}>{children}</Table>,
};

/** The address behind a name that is used elsewhere in the text. Only a text read as a whole finds it. */
const DEFINITION = /^ {0,3}\[[^\]]+\]:/m;

export function Markdown({ text, ...ofReply }: MarkdownProps): ReactNode {
  const { streaming } = ofReply;
  // A text that was seen while it was written stays in the same parts when it
  // ends, so that a picture or a code block in it is not made anew.
  const [inParts] = useState(streaming);
  const asWhole = !inParts || (!streaming && DEFINITION.test(text));
  return (
    <OfReply value={ofReply}>
      <Streamdown
        className="icode-markdown"
        mode={asWhole ? 'static' : 'streaming'}
        isAnimating={streaming}
        parseIncompleteMarkdown={streaming}
        rehypePlugins={REHYPE_PLUGINS}
        allowedElements={ALLOWED_ELEMENTS}
        unwrapDisallowed={false}
        skipHtml={false}
        urlTransform={transformUrl}
        components={COMPONENTS}
        controls={{ code: false, table: false, mermaid: false, image: false }}
        linkSafety={{ enabled: false }}
        plugins={{ code }}
        shikiTheme={SHIKI_THEMES}
        // Line numbers cost width a side panel does not have.
        lineNumbers={false}
        // Code shows in full, as tables do: the panel scrolls, not boxes inside it.
        codeBlockMaxHeight={0}
      >
        {text}
      </Streamdown>
    </OfReply>
  );
}

import type { ReactNode } from 'react';

/** The icons for what can be done with a reply, code or a picture, drawn on a square of 16. */
const LINES = {
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8.5" rx="1.3" />
      <path d="M10.5 3.2v-.1A1.1 1.1 0 0 0 9.4 2H3.6A1.1 1.1 0 0 0 2.5 3.1v6.8A1.1 1.1 0 0 0 3.6 11" />
    </>
  ),
  save: (
    <path d="M8 2v8M4.8 7 8 10.2 11.2 7M2.5 10.5v2A1.5 1.5 0 0 0 4 14h8a1.5 1.5 0 0 0 1.5-1.5v-2" />
  ),
  large: <path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" />,
  done: <path d="m3 8.5 3.3 3.3L13 4.7" />,
  failed: <path d="M8 2.5v7M8 12.6v.8" />,
} as const;

export type IconName = keyof typeof LINES;

export function LineIcon({ name }: { name: IconName }): ReactNode {
  return (
    <svg className="line-icon" viewBox="0 0 16 16" aria-hidden="true">
      {LINES[name]}
    </svg>
  );
}

import type { ReactNode } from 'react';

/**
 * The full logo, "> iCode": the icon's i is the first letter of the name, so
 * the name is never written beside the icon. Light or dark with the theme.
 * The letters are the brand's own outlines, never set in a font.
 */
export function Wordmark({ className }: { className: string }): ReactNode {
  return (
    <svg
      className={`wordmark ${className}`}
      viewBox="0 -158.82 659.7 161.1"
      role="img"
      aria-label="iCode"
    >
      <polyline
        className="mark-arrow"
        points="16.18,-138.24 75,-79.41 16.18,-20.59"
        fill="none"
        strokeWidth="32.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect className="mark-dot" x="122.06" y="-158.82" width="41.18" height="41.18" rx="8.82" />
      <rect className="mark-stem" x="122.06" y="-100" width="41.18" height="100" rx="8.82" />
      <g className="mark-stem">
        <path
          transform="translate(175.93 0) scale(0.09470 -0.09470)"
          d="M764 -24C1145 -24 1414 208 1456 560H1037C1011 420 915 336 772 336C569 336 460 484 460 744C460 1005 570 1154 772 1154C915 1154 1012 1069 1037 928H1456C1415 1280 1145 1514 764 1514C357 1514 40 1242 40 744C40 250 357 -24 764 -24Z"
        />
        <path
          transform="translate(315.47 0) scale(0.09470 -0.09470)"
          d="M622 -24C966 -24 1198 190 1198 528C1198 865 966 1080 622 1080C279 1080 46 865 46 528C46 189 279 -24 622 -24ZM622 288C527 288 450 369 450 528C450 687 527 768 622 768C717 768 794 687 794 528C794 369 717 288 622 288Z"
        />
        <path
          transform="translate(431.33 0) scale(0.09470 -0.09470)"
          d="M502 -24C642 -24 749 40 797 164H798V0H1194V1490H794V918H793C726 1029 635 1080 498 1080C233 1080 46 853 46 530C46 194 225 -24 502 -24ZM621 290C512 290 450 384 450 530C450 675 512 768 621 768C730 768 808 675 808 530C808 384 730 290 621 290Z"
        />
        <path
          transform="translate(550.61 0) scale(0.09470 -0.09470)"
          d="M607 -24C885 -24 1109 129 1148 345H794C772 288 708 254 623 254C507 254 437 320 434 432H1152V539C1152 856 923 1080 599 1080C275 1080 46 851 46 528C46 205 278 -24 607 -24ZM437 656C451 743 513 794 610 794C707 794 769 743 783 656Z"
        />
      </g>
    </svg>
  );
}

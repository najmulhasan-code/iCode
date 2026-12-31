/**
 * Closed-off frames inside the chat page.
 *
 * A frame made here has an origin of its own, so it reaches neither the page
 * nor any storage, and it can open no window. Its policy allows no network. It
 * also has the policy of the chat page, as every frame without an address
 * does: a style written into markup has no effect in it, and a stylesheet or
 * a script counts only with the value the chat page was given for its own.
 */

/** The value that allows a script or a stylesheet of the chat page. */
export function pageNonce(): string {
  // A browser gives the value to scripts of the page only, and never as an attribute.
  const own = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce ?? '';
  return own === '' ? 'frame' : own;
}

/** Makes text safe as the content of a style element: it cannot end the element. */
function insideStyle(css: string): string {
  return css.replaceAll('<', '\\3c ');
}

/** The styles that hold in the frame that draws as well as in the one that shows. */
export function baseStyles(font: string, ink: string, ground: string, dark: boolean): string {
  return `:root{color-scheme:${dark ? 'dark' : 'light'};background:${ground}}
body{margin:0;color:${ink};font:14px/1.5 ${font}}`;
}

/** The document of a frame. */
export function framePage(parts: {
  readonly css: string;
  readonly markup?: string;
  /** A script that starts the frame. Without it, no script is allowed. */
  readonly script?: string;
  /** More rules for a frame that runs a script not written here. */
  readonly rules?: string;
}): string {
  const nonce = pageNonce();
  const { css, markup = '', script, rules = '' } = parts;
  // The policy of the chat page asks for its value, but a script with that value
  // could then fetch others. This one holds as well, and allows no address at all.
  const scripts = script === undefined ? '' : ` script-src 'unsafe-inline';${rules}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}';${scripts} base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">${insideStyle(css)}</style>
</head>
<body>${markup}${script === undefined ? '' : `<script nonce="${nonce}">${script}</script>`}</body>
</html>`;
}

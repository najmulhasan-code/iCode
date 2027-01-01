import { baseStyles } from '../frame';
import type { Drawn, Order } from '../messages';
import { clean } from './clean';
import { EMPTY, finishPage, finishSvg } from './size';
import { show } from './styles';

/** Resolves once the page has the width that the order is for. */
export async function widthIs(width: number): Promise<void> {
  for (let tries = 0; Math.abs(window.innerWidth - width) >= 1 && tries < 50; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Draws what a model wrote as SVG, or as HTML with CSS. */
export async function drawOwn(order: Order): Promise<Drawn> {
  const { look, text, width } = order;
  const parts = clean(text);
  const own = [...parts.children].filter((part) => !part.matches('style'));
  if (own.length === 0) {
    throw new Error(EMPTY);
  }
  await widthIs(width);
  const base = document.createElement('style');
  base.textContent = baseStyles(look.font, look.ink, look.ground, look.dark);
  document.head.append(base);
  try {
    show(parts);
    const only = own.length === 1 ? own[0] : undefined;
    return only instanceof SVGSVGElement
      ? finishSvg(only, order, false, look.ground).drawn
      : finishPage(order);
  } finally {
    base.remove();
  }
}

import type { MermaidConfig } from 'mermaid';
import type { Look, Order } from '../messages';
import { type Colour, asHex, mix, readColour } from './colour';
import { LEAST_TEXT } from './size';
import { isTalk } from './talk';

/** The size of the text of a picture: a little smaller than the talk around it. */
const TEXT = 13;

/** The most letters of a word that are kept together. */
const LONGEST_WORD = 24;

/** The sizes of text in one drawing, in pixels. */
interface Sizes {
  readonly text: number;
  readonly small: number;
}

/** What sets one drawing apart from the others. */
export interface OwnLook {
  readonly theme: string | undefined;
  /** Whether it sets colours of the theme. */
  readonly colours: boolean;
  /** Whether it asks for a layout of ELK, which is not included. */
  readonly elk: boolean;
  /** How much larger its text is than usual, for a drawing that is shown smaller. */
  readonly larger: number;
  /** How much further apart than usual the sides of a talk stand, in pixels. */
  readonly apart: number;
  /** Whether its parts stand close together, for a drawing that is too wide otherwise. */
  readonly tight: boolean;
}

/** The colour of lines between parts: quieter than the words next to them. */
function lineOf(look: Look): Colour {
  return mix(readColour(look.quietInk), readColour(look.ground), look.high ? 1 : 0.7);
}

/** The ground a theme of Mermaid is made for, or undefined for the ground of the chat. */
export function themeGround(theme: string | undefined): string | undefined {
  return theme === undefined || theme === 'base' || theme === 'null'
    ? undefined
    : theme.includes('dark')
      ? '#1f2020'
      : '#ffffff';
}

/** The colours that the parts of a chart have in turn: seven, and then paler shades of them. */
function chartColours(look: Look): Colour[] {
  const { blue, orange, green, purple, yellow, red, grey } = look;
  const strong = [blue, orange, green, purple, yellow, red, grey].map(readColour);
  const ground = readColour(look.ground);
  return [...strong, ...strong.slice(0, 5).map((colour) => mix(colour, ground, 0.6))];
}

/**
 * The colours of the chat for every kind of drawing. Boxes have a soft fill
 * with a line of the same colour around it, and the parts of a chart have the
 * colours of the chat in turn.
 */
function themeColours(order: Order, sizes: Sizes): Record<string, unknown> {
  const { look } = order;
  const [ground, ink, quiet, box, edge, rule] = [
    look.ground,
    look.ink,
    look.quietInk,
    look.box,
    look.edge,
    look.rule,
  ].map(readColour) as [Colour, Colour, Colour, Colour, Colour, Colour];
  const colours = chartColours(look);
  const soft = (colour: Colour): string =>
    asHex(look.high ? ground : mix(colour, ground, look.dark ? 0.2 : 0.12));
  const [blue, orange, , purple, yellow, red] = colours as [
    Colour,
    Colour,
    Colour,
    Colour,
    Colour,
    Colour,
  ];
  const numbered = (name: string, from: number, value: (colour: Colour) => string) =>
    Object.fromEntries(colours.map((colour, at) => [`${name}${String(at + from)}`, value(colour)]));
  const words = { ink: asHex(ink), quiet: asHex(quiet), ground: asHex(ground) };
  const line = asHex(lineOf(look));
  return {
    mainBkg: soft(blue),
    primaryBorderColor: asHex(blue),
    secondaryBorderColor: asHex(orange),
    tertiaryBorderColor: asHex(edge),
    nodeBorder: asHex(blue),
    clusterBkg: asHex(look.high ? ground : box),
    clusterBorder: asHex(edge),
    titleColor: words.ink,
    edgeLabelBackground: words.ground,
    defaultLinkColor: line,
    // Messages
    actorBkg: soft(blue),
    actorBorder: asHex(blue),
    actorLineColor: asHex(edge),
    signalColor: line,
    signalTextColor: words.ink,
    labelBoxBkgColor: asHex(box),
    labelBoxBorderColor: asHex(edge),
    loopTextColor: words.ink,
    noteBkgColor: soft(yellow),
    noteBorderColor: asHex(yellow),
    noteTextColor: words.ink,
    activationBkgColor: soft(orange),
    activationBorderColor: asHex(orange),
    sequenceNumberColor: words.ground,
    // States
    compositeBackground: words.ground,
    compositeTitleBackground: asHex(box),
    compositeBorder: asHex(edge),
    altBackground: asHex(box),
    transitionColor: line,
    // Data tables
    rowOdd: words.ground,
    rowEven: asHex(box),
    attributeBackgroundColorOdd: words.ground,
    attributeBackgroundColorEven: asHex(box),
    // A schedule
    sectionBkgColor: asHex(box),
    sectionBkgColor2: asHex(box),
    altSectionBkgColor: words.ground,
    gridColor: asHex(rule),
    taskBkgColor: soft(blue),
    taskBorderColor: asHex(blue),
    activeTaskBkgColor: soft(orange),
    activeTaskBorderColor: asHex(orange),
    doneTaskBkgColor: asHex(box),
    doneTaskBorderColor: asHex(edge),
    critBkgColor: soft(red),
    critBorderColor: asHex(red),
    todayLineColor: asHex(orange),
    vertLineColor: asHex(purple),
    taskTextColor: words.ink,
    taskTextOutsideColor: words.ink,
    taskTextLightColor: words.ink,
    taskTextDarkColor: words.ink,
    taskTextClickableColor: words.ink,
    excludeBkgColor: asHex(box),
    // Shares
    ...numbered('pie', 1, asHex),
    pieOpacity: '1',
    pieStrokeColor: words.ground,
    pieStrokeWidth: '2px',
    pieOuterStrokeWidth: '0px',
    pieTitleTextSize: `${String(sizes.text + 1)}px`,
    pieTitleTextColor: words.ink,
    pieSectionTextSize: `${String(sizes.text)}px`,
    pieSectionTextColor: words.ground,
    // The rows of the list are 22 pixels apart, whatever its text is.
    pieLegendTextSize: `${String(Math.min(sizes.text, 20))}px`,
    pieLegendTextColor: words.ink,
    // A mind map, a time line, a board
    ...numbered('cScale', 0, soft),
    ...numbered('cScaleInv', 0, asHex),
    ...numbered('cScalePeer', 0, asHex),
    ...numbered('cScaleLabel', 0, () => words.ink),
    ...numbered('fillType', 0, soft),
    ...numbered('venn', 1, asHex),
    // A history of branches
    ...numbered('git', 0, asHex),
    ...numbered('gitInv', 0, () => words.ground),
    ...numbered('gitBranchLabel', 0, () => words.ground),
    labelBackgroundColor: words.ground,
    commitLabelColor: words.ink,
    commitLabelBackground: words.ground,
    commitLabelFontSize: `${String(sizes.small)}px`,
    tagLabelColor: words.ink,
    tagLabelBackground: asHex(box),
    tagLabelBorder: asHex(edge),
    tagLabelFontSize: `${String(sizes.small)}px`,
    // Charts with axes
    xyChart: {
      backgroundColor: words.ground,
      titleColor: words.ink,
      dataLabelColor: words.ink,
      legendTextColor: words.ink,
      ...Object.fromEntries(
        ['x', 'y'].flatMap((axis) => [
          [`${axis}AxisTitleColor`, words.ink],
          [`${axis}AxisLabelColor`, words.quiet],
          [`${axis}AxisTickColor`, asHex(rule)],
          [`${axis}AxisLineColor`, asHex(edge)],
        ]),
      ),
      plotColorPalette: colours.map(asHex).join(','),
    },
    quadrant1Fill: soft(blue),
    quadrant2Fill: asHex(box),
    quadrant3Fill: words.ground,
    quadrant4Fill: asHex(box),
    ...Object.fromEntries([1, 2, 3, 4].map((at) => [`quadrant${String(at)}TextFill`, words.quiet])),
    quadrantPointFill: asHex(orange),
    quadrantInternalBorderStrokeFill: asHex(rule),
    quadrantExternalBorderStrokeFill: asHex(edge),
    radar: {
      axisColor: asHex(edge),
      axisStrokeWidth: 1,
      axisLabelFontSize: sizes.small,
      curveOpacity: 0.3,
      graticuleColor: asHex(edge),
      graticuleOpacity: 0.3,
      legendFontSize: sizes.small,
    },
    packet: {
      blockFillColor: soft(blue),
      blockStrokeColor: asHex(blue),
      labelColor: words.ink,
      startByteColor: words.quiet,
      endByteColor: words.quiet,
      titleColor: words.ink,
      byteFontSize: `${String(sizes.small)}px`,
      labelFontSize: `${String(sizes.small)}px`,
    },
    ...numbered('actor', 0, asHex),
    // Systems and requirements
    archEdgeColor: line,
    archEdgeArrowColor: line,
    archEdgeWidth: '1.5',
    archGroupBorderColor: asHex(edge),
    archGroupBorderWidth: '1px',
    requirementBackground: soft(blue),
    requirementBorderColor: asHex(blue),
    relationLabelBackground: words.ground,
    cynefin: {
      boundaryColor: asHex(edge),
      cliffColor: asHex(red),
      ...Object.fromEntries(
        ['complex', 'complicated', 'chaotic', 'clear', 'confusion'].map((part, at) => [
          `${part}Bg`,
          soft(colours[at] ?? blue),
        ]),
      ),
    },
    wardleyEvolutionColor: asHex(red),
    ...Object.fromEntries(
      ['Ui', 'Processor', 'ReadModel', 'Command', 'Event'].flatMap((part, at) => [
        [`em${part}Fill`, soft(colours[at] ?? blue)],
        [`em${part}Stroke`, asHex(colours[at] ?? blue)],
      ]),
    ),
    emSwimlaneBackgroundOdd: asHex(box),
    emSwimlaneBackgroundStroke: asHex(rule),
  };
}

/** The few colours that Mermaid works all others out of. */
function rootColours({ look }: Order): Record<string, unknown> {
  const colour = (text: string): string => asHex(readColour(text));
  const ground = readColour(look.ground);
  const soft = (text: string): string =>
    asHex(mix(readColour(text), ground, look.dark ? 0.2 : 0.12));
  return {
    darkMode: look.dark,
    background: colour(look.ground),
    primaryColor: soft(look.blue),
    primaryTextColor: colour(look.ink),
    secondaryColor: soft(look.orange),
    secondaryTextColor: colour(look.ink),
    tertiaryColor: colour(look.box),
    tertiaryTextColor: colour(look.ink),
    lineColor: asHex(lineOf(look)),
    arrowheadColor: asHex(lineOf(look)),
    textColor: colour(look.ink),
    useGradient: false,
    dropShadow: 'none',
  };
}

/** Corners, lines and small print that Mermaid has no setting for. */
function shapes({ look }: Order, { text, small }: Sizes, colours: readonly Colour[]): string {
  const colour = (value: string): string => asHex(readColour(value));
  const [ground, rule, edge, box] = [look.ground, look.rule, look.edge, look.box].map(colour) as [
    string,
    string,
    string,
    string,
  ];
  const parts = colours
    .map((one, at) => {
      const strong = asHex(one);
      // The branches of a mind map have the soft fill of its boxes, which in
      // high contrast is the ground itself.
      const branch = look.high ? `\n  .section-edge-${String(at - 1)} { stroke: ${strong}; }` : '';
      return `  .radarCurve-${String(at)}, .radarLegendBox-${String(at)} { fill: ${strong}; stroke: ${strong}; }${branch}`;
    })
    .join('\n');
  return `
  .node rect.basic, .statediagram-state rect.basic, rect.actor { rx: 6px; ry: 6px; }
  .cluster rect { rx: 8px; ry: 8px; }
  .edgePath path, .flowchart-link, .transition, .relation, .relationshipLine { stroke-width: 1.4px; }
  .edgeLabel rect, .edgeLabel .label rect { fill: ${ground}; opacity: 1; }
  marker circle[fill='white'] { fill: ${ground}; }
  .grid .tick text { font-size: ${String(small)}px; }
  .grid .tick line { stroke: ${rule}; }
  .titleText, text[font-size='4ex'] { font-size: ${String(text + 1)}px; }
  .lineWrapper line { stroke: ${edge}; stroke-width: 2px; }
  .arrow { stroke-width: 5px; }
  .treemapSectionValue { font-size: ${String(small)}px !important; }
  .treemapLeaf[fill='transparent'] { fill: ${box}; stroke: ${edge}; }
  .links .link { mix-blend-mode: normal !important; stroke-opacity: 0.35; }
${parts}`;
}

/** The types of the library leave out one kind that has settings too. */
interface AllKinds extends MermaidConfig {
  readonly treemap: { readonly nodeWidth: number; readonly nodeHeight: number };
}

/** The least width of a side of a talk, and the room beside the words in it, in pixels. */
const SIDE = 84;
const BESIDE_WORDS = 22;

/**
 * How wide the sides of a talk have to be so that no word of their names is
 * broken apart. Mermaid breaks a word that is wider than that.
 */
function sideFor(text: string, font: string, size: number): number {
  const brush = document.createElement('canvas').getContext('2d');
  if (brush === null) {
    return SIDE;
  }
  // The names stand before the first colon of a line, with the arrow between them.
  const words = text
    .replace(/:.*$/gm, '')
    .split(/[\s;]+|<br\s*\/?>|<{0,2}-{1,2}(?:>{1,2}|[x)])[+-]?/i)
    .filter((word) => word.length <= LONGEST_WORD);
  // Mermaid measures with both, and takes the wider.
  const wide = ['sans-serif', font].flatMap((family) => {
    brush.font = `${String(size)}px ${family}`;
    return words.map((word) => brush.measureText(word).width);
  });
  return Math.ceil(wide.reduce((most, one) => Math.max(most, one + BESIDE_WORDS), SIDE));
}

/** The kinds that take the width there is, each with its own name for it. */
function widths({ look, text, width }: Order, sizes: Sizes, own: OwnLook): AllKinds {
  const narrow = width < 400;
  const wide = Math.max(width, 240);
  const sections = [...text.matchAll(/^\s*section\s+(.+)$/gm)].map(([, name = '']) => name.length);
  return {
    gantt: {
      useWidth: wide,
      // The names of the sections stand here, at about half their height for each letter.
      leftPadding: Math.min(
        Math.max(8, ...sections.map((letters) => 14 + letters * sizes.small * 0.55)),
        wide * 0.35,
      ),
      rightPadding: 12,
      fontSize: sizes.small,
      sectionFontSize: sizes.small,
      barHeight: 22,
      barGap: 6,
      topPadding: 40,
      axisFormat: '%d %b',
    },
    pie: { legendPosition: width < 340 ? 'bottom' : 'right' },
    xyChart: {
      width: wide,
      // Lower than this, the numbers beside it lie over each other.
      height: Math.max(230, Math.round(wide * 0.62)),
      titleFontSize: sizes.text + 1,
    },
    quadrantChart: {
      chartWidth: wide,
      chartHeight: wide,
      titleFontSize: sizes.text + 1,
      quadrantLabelFontSize: sizes.text,
      xAxisLabelFontSize: sizes.small,
      yAxisLabelFontSize: sizes.small,
    },
    sankey: { width: wide, height: Math.round(wide * 0.7) },
    radar: { width: wide * 0.7, height: wide * 0.7 },
    c4: { width: 150, c4ShapeMargin: 36, diagramMarginX: 8 },
    // Parts that are higher leave room for the numbers in them.
    treemap: { nodeWidth: wide / 10, nodeHeight: Math.max(wide / 14, 26) },
    packet: { bitsPerRow: narrow ? 16 : 32, bitWidth: Math.floor(wide / (narrow ? 17 : 33)) },
    sequence: {
      width: isTalk(text) ? sideFor(text, look.font, sizes.text) : SIDE,
      height: 36,
      actorMargin: 12 + own.apart,
      diagramMarginX: 8,
      diagramMarginY: 8,
      messageMargin: 30,
      boxMargin: 8,
      mirrorActors: false,
      wrap: true,
      actorFontSize: sizes.text,
      messageFontSize: sizes.text,
      noteFontSize: sizes.small,
    },
    journey: {
      textPlacement: 'tspan',
      width: 84,
      leftMargin: 70,
      taskMargin: 8,
      diagramMarginX: 8,
      taskFontSize: sizes.text,
      taskFontFamily: look.font,
    },
  };
}

/** The settings for one drawing: the look of the chat, where the text has none of its own. */
export function mermaidConfig(order: Order, own: OwnLook): MermaidConfig {
  const { look } = order;
  const sizes = { text: TEXT * own.larger, small: LEAST_TEXT * own.larger };
  const text = {
    fontFamily: look.font,
    fontSize: `${String(sizes.text)}px`,
  };
  const chat = own.theme === undefined || own.theme === 'base';
  const layout = 'dagre';
  const nodeSpacing = own.tight ? 14 : 28;
  // A label wraps between words. A word wider than the label would be cut in two.
  const letters = order.text.match(/[\p{L}\p{N}]+/gu)?.map((word) => word.length) ?? [];
  const longest = Math.min(Math.max(0, ...letters), LONGEST_WORD) * sizes.text * 0.65;
  return {
    ...widths(order, sizes, own),
    startOnLoad: false,
    // No script of a text runs, no link in it leads anywhere, and it cannot set this itself.
    securityLevel: 'strict',
    secure: [
      'secure',
      'securityLevel',
      'startOnLoad',
      'maxTextSize',
      'suppressErrorRendering',
      'maxEdges',
      'htmlLabels',
      ...(own.elk ? ['layout'] : []),
    ],
    suppressErrorRendering: true,
    htmlLabels: false,
    theme: 'base',
    look: 'classic',
    fontFamily: look.font,
    fontSize: sizes.text,
    themeCSS: chat ? shapes(order, sizes, chartColours(look)) : '',
    themeVariables: chat
      ? { ...text, ...rootColours(order), ...(own.colours ? {} : themeColours(order, sizes)) }
      : text,
    flowchart: {
      layout,
      padding: 10,
      nodeSpacing,
      rankSpacing: 36,
      wrappingWidth: Math.max(160, longest),
      minNodeWidth: 0,
    },
    state: { layout, nodeSpacing, rankSpacing: 36, minNodeWidth: 0 },
    class: { layout, nodeSpacing, rankSpacing: 40, padding: 8, hideEmptyMembersBox: true },
    er: { layout, nodeSpacing: own.tight ? 14 : 40, rankSpacing: 76, fontSize: sizes.text },
    requirement: { layout },
    usecase: { layout },
    mindmap: { maxNodeWidth: Math.max(140, longest), padding: 6 },
    timeline: { disableMulticolor: false },
    gitGraph: { rotateCommitLabel: false },
    kanban: { sectionWidth: 150 },
  };
}

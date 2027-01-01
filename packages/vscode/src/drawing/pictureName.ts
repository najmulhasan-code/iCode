/** The longest name of a picture, in characters. */
const LONGEST = 60;
/** How much of a text is looked through for its title, in characters. */
const LOOKED_AT = 20_000;

/** What each kind of diagram is called, by the first word of its text. */
const KINDS: Record<string, string> = {
  flowchart: 'flowchart',
  graph: 'flowchart',
  sequenceDiagram: 'sequence diagram',
  classDiagram: 'class diagram',
  stateDiagram: 'state diagram',
  erDiagram: 'entity diagram',
  gantt: 'schedule',
  pie: 'pie chart',
  mindmap: 'mind map',
  timeline: 'timeline',
  gitGraph: 'git graph',
  journey: 'journey',
  quadrantChart: 'quadrant chart',
  xychart: 'chart',
};

function plain(text: string | undefined): string {
  return (text ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39);/g, ' ')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .replace(/^["' ]+|["' ]+$/g, '')
    .slice(0, LONGEST)
    .trim();
}

/** The remark that the code of a 3D scene starts with, which says what it shows. */
export function remarkOf(code: string): string {
  return (
    /^\s*\/[/*]+[ \t]*([^\n]*)/
      .exec(code)?.[1]
      ?.replace(/\*\/.*/, '')
      .trim() ?? ''
  );
}

/** What a picture is called: the title it has, or else the kind of picture it is. */
export function pictureName(kind: string, whole: string): string {
  const text = whole.slice(0, LOOKED_AT);
  if (kind === 'scene') {
    return plain(remarkOf(text)) || '3D scene';
  }
  if (kind === 'mermaid') {
    const title =
      /^[ \t]*accTitle[ \t]*:[ \t]*(.+)$/m.exec(text)?.[1] ??
      /^[ \t]*(?:pie[ \t]+)?title[ \t]*:?[ \t]+(.+)$/m.exec(text)?.[1];
    const first = /^[ \t]*([a-z]+)/im.exec(
      text.replace(/^[ \t]*---\n[\s\S]*?\n---|%%.*$/gm, ''),
    )?.[1];
    return plain(title) || (KINDS[first ?? ''] ?? 'diagram');
  }
  const title =
    /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1] ??
    /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(text)?.[1];
  return plain(title) || 'picture';
}

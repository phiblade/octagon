// Layout and cached message rows use color names. Ink resolves them at paint
// time, so changing the palette does not require re-parsing the transcript.
export const defaultTheme = {
  text: '#e1e8f5',
  secondary: '#94a6bf',
  muted: '#7287a2',
  accent: '#6de4c4',
  info: '#88c6ff',
  alternate: '#c3adff',
  warning: '#ffcc80',
  background: '#111825',
  sidebar: '#161f30',
  panel: '#202c40',
  selected: '#224047',
  focused: '#2a3a56',
  heading: '#6de4c4',
  strong: '#ffcc80',
  emphasis: '#c3adff',
  quote: '#90cebd',
  link: '#88c6ff',
  inlineCode: '#88c6ff',
  inlineBackground: '#20314a',
  codeBackground: '#182438',
  keyword: '#c3adff',
  string: '#6de4c4',
  literal: '#ffcc80',
  identifier: '#88c6ff',
  comment: '#94a6bf',
  deletion: '#ffa6a6',
};

export type Color = keyof typeof defaultTheme;

export type Theme = Record<Color, string>;

const ocean: Theme = {
  text: '#ddf7f2',
  secondary: '#99c9ca',
  muted: '#74a1ac',
  accent: '#50efd0',
  info: '#6fd9ff',
  alternate: '#ff9d92',
  warning: '#ffcf83',
  background: '#051e26',
  sidebar: '#082932',
  panel: '#0b343e',
  selected: '#0b4b50',
  focused: '#124556',
  heading: '#50efd0',
  strong: '#ffcf83',
  emphasis: '#ff9d92',
  quote: '#8edbc6',
  link: '#6fd9ff',
  inlineCode: '#9ffff0',
  inlineBackground: '#12454e',
  codeBackground: '#03171f',
  keyword: '#ff9d92',
  string: '#7de6bb',
  literal: '#ffcf83',
  identifier: '#6fd9ff',
  comment: '#82aeb6',
  deletion: '#ff8b97',
};

// Adapted from Daniel Pintilei's Cake 1.0.4 (docs/licenses/cake.txt).
// Keep the editor's syntax colors and lighten secondary text for chat.
const cake: Theme = {
  text: '#efeef1',
  secondary: '#cfb9b0',
  muted: '#b09a93',
  accent: '#c092ce',
  info: '#ea88b9',
  alternate: '#d99f81',
  warning: '#fe9cc1',
  background: '#2e231b',
  sidebar: '#221d19',
  panel: '#3e2c20',
  selected: '#5c3c2b',
  focused: '#4d3829',
  heading: '#c092ce',
  strong: '#fe728b',
  emphasis: '#ea88b9',
  quote: '#d99f81',
  link: '#ea88b9',
  inlineCode: '#d99f81',
  inlineBackground: '#3e2c20',
  codeBackground: '#221d19',
  keyword: '#fe728b',
  string: '#a56e5f',
  literal: '#c092ce',
  identifier: '#ea88b9',
  comment: '#796b68',
  deletion: '#fe728b',
};

export const themes = {
  octagon: { name: 'Octagon', hint: 'Midnight and mint', colors: defaultTheme },
  ocean: { name: 'Ocean', hint: 'Deep teal and seafoam', colors: ocean },
  cake: { name: 'Cake', hint: 'Cocoa, plum and rose', colors: cake },
};

export type ThemeName = keyof typeof themes;

export const themeNames = Object.keys(themes) as ThemeName[];

export function themeName(value: string): ThemeName {
  const name = value.trim().toLowerCase();
  if (Object.hasOwn(themes, name)) return name as ThemeName;
  throw new Error('Choose a theme from ' + themeNames.join(', ') + '.');
}

export interface Style {
  color?: Color;
  bg?: Color;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

export const markdownStyles = {
  headings: [
    { color: 'heading', bold: true, underline: true },
    { color: 'heading', bold: true },
    { color: 'emphasis', bold: true, italic: true },
    { color: 'info', italic: true },
    { color: 'emphasis', italic: true },
    { color: 'secondary', italic: true },
  ],
  strong: { color: 'strong', bold: true },
  em: { color: 'emphasis', italic: true },
  del: { color: 'secondary', strikethrough: true },
  code: { color: 'inlineCode', bg: 'inlineBackground' },
  link: { color: 'link', underline: true },
  header: { color: 'heading', bold: true },
} satisfies Record<string, Style | Style[]>;

export const syntaxColors: Record<string, Color> = {
  keyword: 'keyword',
  meta: 'keyword',
  selector: 'keyword',
  tag: 'keyword',
  string: 'string',
  regexp: 'string',
  addition: 'string',
  number: 'literal',
  literal: 'literal',
  type: 'literal',
  built_in: 'literal',
  title: 'identifier',
  attr: 'identifier',
  name: 'identifier',
  property: 'identifier',
  comment: 'comment',
  quote: 'comment',
  deletion: 'deletion',
};

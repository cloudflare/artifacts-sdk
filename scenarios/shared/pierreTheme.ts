import type { CSSProperties } from 'react';

const KUMO_DARK_BG = 'oklch(26.9% 0 0)';

export const PIERRE_THEME = {
  light: 'github-light' as const,
  dark: 'github-dark' as const,
};

type PierreCssProperties = CSSProperties & Record<`--${string}`, string>;

const FONT_CSS: PierreCssProperties = {
  '--diffs-font-size': '13px',
  '--diffs-font-family':
    "'SF Mono', SFMono-Regular, ui-monospace, Consolas, 'Liberation Mono', Menlo, monospace",
  '--diffs-header-font-family':
    "'SF Mono', SFMono-Regular, ui-monospace, Consolas, 'Liberation Mono', Menlo, monospace",
};

export const PIERRE_STYLE_LIGHT: CSSProperties = { ...FONT_CSS };
export const PIERRE_STYLE_DARK: CSSProperties = {
  ...FONT_CSS,
  colorScheme: 'dark',
};

const GUTTER_CSS = `
  [data-column-number] {
    padding-left: 1ch !important;
  }
  [data-code] {
    padding-top: 4px !important;
    padding-bottom: 4px !important;
  }
`;

export const PIERRE_UNSAFE_CSS_LIGHT = GUTTER_CSS;
export const PIERRE_UNSAFE_CSS_DARK = `
  :host {
    --diffs-dark-bg: ${KUMO_DARK_BG} !important;
  }
  pre, code {
    background-color: ${KUMO_DARK_BG} !important;
  }
  ${GUTTER_CSS}
`;

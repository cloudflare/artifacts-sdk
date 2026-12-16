import type { CSSProperties } from 'react';

const VIEWER_BG_LIGHT = '#ffffff';
const VIEWER_BG_DARK = '#161616';

export const PIERRE_THEME = {
  light: 'github-light' as const,
  dark: 'github-dark' as const,
};

type PierreCssProperties = CSSProperties & Record<`--${string}`, string | number>;

const FONT_CSS: PierreCssProperties = {
  '--diffs-font-size': '13px',
  '--diffs-font-family':
    "'SF Mono', SFMono-Regular, ui-monospace, Consolas, 'Liberation Mono', Menlo, monospace",
  '--diffs-header-font-family':
    "'SF Mono', SFMono-Regular, ui-monospace, Consolas, 'Liberation Mono', Menlo, monospace",
};

export const PIERRE_STYLE_LIGHT: CSSProperties = {
  ...FONT_CSS,
  colorScheme: 'light',
};

export const PIERRE_STYLE_DARK: CSSProperties = {
  ...FONT_CSS,
  colorScheme: 'dark',
};

const GUTTER_CSS = `
  [data-column-number] {
    padding-left: 1ch !important;
  }
  [data-code] {
    padding-top: 6px !important;
    padding-bottom: 6px !important;
  }
`;

const mix = (token: string, pct: number) => `color-mix(in oklab, var(${token}) ${pct}%, var(--diffs-bg))`;

/** Diff colours from Kumo's success and danger families, tinted into the viewer background. */
function diffColorsCss(tint: { line: number; number: number; word: number }) {
  return `
  :host {
    --diffs-addition-color-override: var(--color-kumo-success);
    --diffs-deletion-color-override: var(--color-kumo-danger);
    --diffs-modified-color-override: var(--color-kumo-warning);
    --diffs-fg-number-addition-override: var(--color-kumo-success);
    --diffs-fg-number-deletion-override: var(--color-kumo-danger);
    --diffs-bg-addition-override: ${mix('--color-kumo-success', tint.line)};
    --diffs-bg-addition-number-override: ${mix('--color-kumo-success', tint.number)};
    --diffs-bg-addition-emphasis-override: ${mix('--color-kumo-success', tint.word)};
    --diffs-bg-deletion-override: ${mix('--color-kumo-danger', tint.line)};
    --diffs-bg-deletion-number-override: ${mix('--color-kumo-danger', tint.number)};
    --diffs-bg-deletion-emphasis-override: ${mix('--color-kumo-danger', tint.word)};
    /* Empty split-view rows stay on the viewer background: no extra grey, no hatching. */
    --diffs-bg-buffer-override: var(--diffs-bg);
  }
  [data-content-buffer],
  [data-gutter-buffer] {
    background-color: var(--diffs-bg) !important;
    background-image: none !important;
  }
`;
}

/*
 * "N unmodified lines": a hairline from the file's outer edge into a small
 * pill that starts at the code column, and on to the other edge. The library
 * draws the separator per column (gutter and code, on each side of a split),
 * so the hairline is a centred 1px background on every separator piece, and
 * the pill is the expand button and label of the first gutter piece.
 */
const SEPARATOR_CSS = `
  [data-separator='line-info'] {
    background: linear-gradient(var(--color-kumo-hairline), var(--color-kumo-hairline)) center / 100% 1px no-repeat !important;
  }
  [data-separator='line-info'] [data-separator-wrapper] {
    background: transparent !important;
    border-radius: 0 !important;
    padding-inline: 100% 0 !important;
    width: max-content !important;
    overflow: visible !important;
    grid-template-columns: auto auto auto !important;
    grid-template-rows: none !important;
    justify-content: start;
    align-items: center;
  }
  [data-separator='line-info'] [data-expand-button],
  [data-separator='line-info'] [data-separator-content] {
    grid-column: auto !important;
    grid-row: auto !important;
    align-self: center !important;
    height: 22px !important;
    min-width: 0 !important;
    background-color: var(--diffs-bg) !important;
    border: 1px solid var(--color-kumo-line) !important;
    border-radius: 0 !important;
    color: var(--color-kumo-subtle);
    transition: background-color 120ms;
  }
  [data-separator='line-info'] [data-expand-button] {
    width: 24px;
    border-right: 0 !important;
  }
  [data-separator='line-info'] [data-expand-button]:first-child {
    border-radius: 999px 0 0 999px !important;
    padding-left: 2px;
  }
  [data-separator='line-info'] [data-separator-content] {
    border-left: 0 !important;
    border-radius: 0 999px 999px 0 !important;
    padding: 0 10px 0 2px !important;
    min-width: max-content !important;
    overflow: visible !important;
    white-space: nowrap;
    font-family: var(--font-sans, 'Inter Variable', Inter, system-ui, sans-serif);
    font-size: 12px;
  }
  /* With one button, the icon and the label expand the same lines, so the pill hovers as one.
     Up and down buttons (data-separator-multi-button) do different things and keep their own hover. */
  [data-separator='line-info'] [data-separator-wrapper]:not([data-separator-multi-button]):has(> :hover) > :is([data-expand-button], [data-separator-content]),
  [data-separator='line-info'] [data-separator-multi-button] > :is([data-expand-button], [data-separator-content]):hover {
    background-color: var(--color-kumo-tint) !important;
    color: var(--color-kumo-default);
    text-decoration: none;
  }
`;

export const PIERRE_UNSAFE_CSS_LIGHT = `
  :host {
    --diffs-light-bg: ${VIEWER_BG_LIGHT} !important;
  }
  ${diffColorsCss({ line: 9, number: 16, word: 24 })}
  ${SEPARATOR_CSS}
  ${GUTTER_CSS}
`;

export const PIERRE_UNSAFE_CSS_DARK = `
  :host {
    --diffs-dark-bg: ${VIEWER_BG_DARK} !important;
  }
  pre, code {
    background-color: ${VIEWER_BG_DARK} !important;
  }
  ${diffColorsCss({ line: 14, number: 22, word: 32 })}
  ${SEPARATOR_CSS}
  ${GUTTER_CSS}
`;

// Dense sidebar tree styling:
// - Hide the built-in search box (driven instead by the morphing search bar in the sidebar header)
// - Give folders slightly higher contrast and medium weight
export const TREE_UNSAFE_CSS = `
  [data-file-tree-search-container] {
    display: none !important;
  }
  [data-file-tree-virtualized-scroll='true'] {
    padding-inline-start: 0;
    padding-inline-end: 4px;
  }
  [data-item-type='folder'] {
    color: color-mix(in lab, light-dark(#000, #fff) 25%, var(--trees-fg));
    font-weight: 500;
  }
  /* The tree rings whichever row has focus, even after a mouse click, and
     while search is open it rings the current match. Ring a row only for
     keyboard focus, or as the current match once the search has text. The
     hidden built-in search input mirrors our query, so :placeholder-shown
     says whether anything is typed. */
  [data-item-focused='true']:not(:focus-visible)::before {
    outline-color: transparent !important;
  }
  [data-file-tree-virtualized-root]:has([data-file-tree-search-input]:not(:placeholder-shown))
    [data-item-focused='true']::before {
    outline-color: var(--trees-focus-ring-color) !important;
  }
`;

const TREE_BASE_STYLE: PierreCssProperties = {
  height: '100%',
  backgroundColor: 'transparent',
  color: 'var(--color-kumo-default)',
  '--trees-density-override': 0.8,
  '--trees-padding-inline-override': 8,
  '--trees-theme-sidebar-bg': 'transparent',
  '--trees-theme-sidebar-fg': 'var(--color-kumo-default)',
  '--trees-theme-sidebar-header-fg': 'var(--color-kumo-subtle)',
  '--trees-theme-sidebar-border': 'var(--color-kumo-hairline)',
  '--trees-theme-list-hover-bg': 'color-mix(in srgb, currentColor 6%, transparent)',
  '--trees-theme-list-active-selection-bg': 'color-mix(in srgb, currentColor 11%, transparent)',
  '--trees-theme-list-active-selection-fg': 'var(--color-kumo-default)',
  '--trees-theme-focus-ring': 'var(--color-kumo-brand)',
  '--trees-theme-input-bg': 'var(--color-kumo-base)',
  '--trees-theme-input-border': 'var(--color-kumo-hairline)',
  // Same Kumo status colours as the diff and the file header dots (STATUS_DOT in shared.tsx).
  '--trees-git-added-color-override': 'var(--color-kumo-success)',
  '--trees-git-modified-color-override': 'var(--color-kumo-warning)',
  '--trees-git-deleted-color-override': 'var(--color-kumo-danger)',
  '--trees-git-renamed-color-override': 'var(--color-kumo-info)',
};

export const PIERRE_TREE_STYLE_LIGHT: CSSProperties = {
  ...TREE_BASE_STYLE,
  colorScheme: 'light',
};

export const PIERRE_TREE_STYLE_DARK: CSSProperties = {
  ...TREE_BASE_STYLE,
  colorScheme: 'dark',
};

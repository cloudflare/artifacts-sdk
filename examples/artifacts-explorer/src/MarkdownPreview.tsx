import { Link, Table } from '@cloudflare/kumo';
import { File } from '@pierre/diffs/react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  PIERRE_STYLE_DARK,
  PIERRE_STYLE_LIGHT,
  PIERRE_THEME,
  PIERRE_UNSAFE_CSS_DARK,
  PIERRE_UNSAFE_CSS_LIGHT,
} from './pierreTheme';
import { markdownImage } from './lib';

// Repo files are untrusted: raw HTML stays off (no rehype-raw), and react-markdown's
// default urlTransform drops `javascript:` and other unsafe link targets.
function components(dark: boolean): Components {
  return {
    h1: ({ children }) => <h1 className="mt-2 mb-4 border-b border-kumo-hairline pb-2 text-2xl font-semibold text-kumo-default">{children}</h1>,
    h2: ({ children }) => <h2 className="mt-7 mb-3 border-b border-kumo-hairline pb-1.5 text-xl font-semibold text-kumo-default">{children}</h2>,
    h3: ({ children }) => <h3 className="mt-6 mb-2 text-base font-semibold text-kumo-default">{children}</h3>,
    h4: ({ children }) => <h4 className="mt-5 mb-2 text-sm font-semibold text-kumo-default">{children}</h4>,
    p: ({ children }) => <p className="my-3 text-kumo-default">{children}</p>,
    a: ({ href, children }) => (
      <Link href={href} variant="inline" target="_blank" rel="noopener noreferrer">
        {children}
      </Link>
    ),
    ul: ({ children }) => <ul className="my-3 flex list-disc flex-col gap-1 pl-5">{children}</ul>,
    ol: ({ children }) => <ol className="my-3 flex list-decimal flex-col gap-1 pl-5">{children}</ol>,
    blockquote: ({ children }) => (
      <blockquote className="my-4 border-l-2 border-kumo-hairline pl-4 text-kumo-subtle">{children}</blockquote>
    ),
    hr: () => <hr className="my-6 border-0 border-t border-kumo-hairline" />,
    img: ({ src, alt }) => {
      const image = markdownImage(typeof src === 'string' ? src : '');
      if (image.kind === 'inline') {
        return <img src={image.src} alt={alt ?? ''} className="max-w-full" />;
      }
      if (image.kind === 'link') {
        return (
          <Link href={image.href} variant="inline" target="_blank" rel="noopener noreferrer">
            {alt || 'Remote image'}
          </Link>
        );
      }
      return <span className="text-kumo-subtle">{alt || 'Image'}</span>;
    },
    table: ({ children }) => (
      <div className="my-4 overflow-x-auto rounded-lg border border-kumo-hairline">
        <Table>{children}</Table>
      </div>
    ),
    thead: ({ children }) => <Table.Header>{children}</Table.Header>,
    tbody: ({ children }) => <Table.Body>{children}</Table.Body>,
    tr: ({ children }) => <Table.Row>{children}</Table.Row>,
    th: ({ children }) => <Table.Head>{children}</Table.Head>,
    td: ({ children }) => <Table.Cell>{children}</Table.Cell>,
    // Fenced blocks reach `pre`; inline code stays a plain `code`.
    pre: ({ children }) => <>{children}</>,
    code: ({ className, children }) => {
      const text = String(children ?? '');
      const lang = /language-([\w-]+)/.exec(className ?? '')?.[1];
      if (!lang && !text.includes('\n')) {
        return <code className="rounded bg-kumo-recessed px-1 py-0.5 font-mono text-[0.9em]">{children}</code>;
      }
      return (
        <div
          className="my-4 overflow-hidden rounded-lg border border-kumo-hairline"
          style={dark ? PIERRE_STYLE_DARK : PIERRE_STYLE_LIGHT}
        >
          <File
            file={{ name: `snippet.${lang ?? 'txt'}`, contents: text.replace(/\n$/, '') }}
            disableWorkerPool
            options={{
              disableFileHeader: true,
              disableLineNumbers: true,
              overflow: 'wrap',
              theme: PIERRE_THEME,
              themeType: dark ? 'dark' : 'light',
              unsafeCSS: dark ? PIERRE_UNSAFE_CSS_DARK : PIERRE_UNSAFE_CSS_LIGHT,
            }}
          />
        </div>
      );
    },
  };
}

export function MarkdownPreview({ content, dark }: { content: string; dark: boolean }) {
  return (
    <article className="mx-auto w-full max-w-3xl px-8 py-7 text-sm leading-relaxed text-kumo-default">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components(dark)}>
        {content}
      </ReactMarkdown>
    </article>
  );
}

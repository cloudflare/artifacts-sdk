import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Input, Link, Popover, Switch, Text } from '@cloudflare/kumo';
import { CodeIcon, GearSixIcon, GitDiffIcon } from '@phosphor-icons/react';
import type { ArtifactRepo } from '@cloudflare/artifacts';
import { agentPromptNames, artifactsRemote, gitWithToken, shellQuote } from './lib';
import { VIEWER } from './people';
import { Avatar, DemoNotice } from './shared';
import type { ConnectionMode } from './lib';
import { href } from './routes';
import type { RepoPage, RepoRef } from './routes';

export interface ChromeProps {
  dark: boolean;
  onToggleDark: () => void;
  connectionMode: ConnectionMode;
  proxyUrl: string;
  onChangeConnection: (mode: ConnectionMode, url: string) => void;
}


/**
 * Top of every page: where you are on the left, then page actions, the data
 * source, theme, docs and your avatar. `children` is an optional second row.
 */
export function AppHeader({
  crumbs,
  actions,
  chrome,
  children,
}: {
  crumbs: ReactNode;
  actions?: ReactNode;
  chrome: ChromeProps;
  children?: ReactNode;
}) {
  return (
    <header className="flex shrink-0 flex-col gap-2.5 px-5 pt-3.5 pb-3">
      <div className="flex min-h-7 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1 text-sm">{crumbs}</div>
        <div className="flex shrink-0 items-center gap-2">
          {actions}
          <ProfileMenu chrome={chrome} />
        </div>
      </div>
      {children}
    </header>
  );
}

/** Mock data or a live `createArtifactsHandler` proxy. Also shown as a card in Settings. */
export function ConnectionControls({
  connectionMode,
  proxyUrl,
  onChangeConnection,
}: Pick<ChromeProps, 'connectionMode' | 'proxyUrl' | 'onChangeConnection'>) {
  const [draft, setDraft] = useState(proxyUrl);
  const live = connectionMode === 'proxy';
  return (
    <div className="flex flex-col gap-3">
      <Switch
        label="Use a live proxy"
        checked={live}
        onCheckedChange={(next) => onChangeConnection(next ? 'proxy' : 'mock', draft)}
      />
      <div className="flex items-end gap-2">
        <Input
          label="Proxy base URL"
          size="sm"
          value={draft}
          disabled={!live}
          onChange={(e) => setDraft(e.target.value)}
          className="font-mono"
        />
        <Button
          size="sm"
          variant="secondary"
          disabled={!live || draft.trim() === proxyUrl}
          onClick={() => onChangeConnection('proxy', draft.trim())}
        >
          Apply
        </Button>
      </div>
      <Text variant="secondary" size="xs">
        Off: an in-browser copy of Artifacts with sample repos. On: your Worker running{' '}
        <code className="font-mono">createArtifactsHandler</code>.
      </Text>
    </div>
  );
}

/** Avatar button: who you are, the demo notice, the SDK docs and the theme. */
function ProfileMenu({ chrome }: { chrome: ChromeProps }) {
  return (
    <Popover.Root>
      <Popover.Trigger
        render={(p) => (
          <button {...p} type="button" aria-label="Profile and demo info" title={VIEWER.name} className="ml-1 flex cursor-pointer rounded-full focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand">
            <Avatar identity={{ kind: 'human', ...VIEWER }} size={28} />
          </button>
        )}
      />
      <Popover.Content side="bottom" align="end" className="flex w-80 flex-col gap-3 p-4">
        <Popover.Title className="text-sm font-semibold">{VIEWER.name}</Popover.Title>
        <DemoNotice />
        <Link href={href({ page: 'overview' })} variant="inline" className="text-sm">
          Artifacts SDK docs
        </Link>
        <Switch label="Dark mode" checked={chrome.dark} onCheckedChange={chrome.onToggleDark} />
      </Popover.Content>
    </Popover.Root>
  );
}

function mintTokenCommand(namespace: string, repo: string, scope: 'read' | 'write') {
  return `ARTIFACTS_TOKEN=$(cf artifacts namespaces tokens create ${shellQuote(namespace)} --repo ${shellQuote(repo)} --scope ${scope} --ttl 3600 \\
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).plaintext')`;
}

/**
 * Token-free on purpose: the agent mints its own token with `cf`, so nothing
 * secret is pasted into it. Agents read English, so this is not translated.
 * Takes the remote checked by `artifactsRemote`; names come from
 * `agentPromptNames`, so a repo's metadata cannot add instructions.
 */
function agentClonePrompt(repo: ArtifactRepo, remote: string): string | null {
  const names = agentPromptNames(remote, repo.default_branch);
  if (!names) {
    return null;
  }
  return `Clone my Cloudflare Artifacts Git repository "${names.repo}" (namespace "${names.namespace}").

Remote URL: ${remote}${names.branch ? `\nDefault branch: ${names.branch}` : ''}

Use the Cloudflare CLI (cf). If "cf --version" fails, install it with "npm install --global cf". If cf says I'm not signed in, ask me to run "cf auth login" and wait.

Mint a 1-hour read token and clone in one shell command, so the token only lives in a shell variable (use --scope write if I ask you to push):
${mintTokenCommand(names.namespace, names.repo, 'read')} && \\
${gitWithToken(remote, ['clone', remote])}

Never print the token or paste it into a command, and never put it in the remote URL, .git/config, a file, a commit or your output. For a later pull or push, mint a new token the same way and pass it with the same -c flag.`;
}

type SetupLabelState = 'idle' | 'hover' | 'copied';

const SETUP_LABELS: ReadonlyArray<{ state: SetupLabelState; text: string }> = [
  { state: 'idle', text: 'Set up locally' },
  { state: 'hover', text: 'Copy prompt' },
  { state: 'copied', text: 'Prompt copied' },
];
const SETUP_ORDER: Record<SetupLabelState, number> = { idle: 0, hover: 1, copied: 2 };

/**
 * Copies a token-free clone prompt for a coding agent. The label rolls through
 * "Set up locally" -> "Copy prompt" (hover or keyboard focus) -> "Prompt
 * copied" (click): inside a clipping mask, each label slides up out of the top
 * as the next one rises from the bottom, and the reverse on the way back. Only
 * the text moves. The mask is as wide as the longest label, so the button keeps
 * one width throughout. Labels earlier in that order wait above the mask, later
 * ones below.
 */
export function CodeMenu({ repo }: { repo: ArtifactRepo | undefined }) {
  const remote = artifactsRemote(repo?.remote);
  const prompt = repo && remote ? agentClonePrompt(repo, remote) : null;
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);
  const state: SetupLabelState = copied ? 'copied' : hovered ? 'hover' : 'idle';
  const [moving, setMoving] = useState<ReadonlySet<SetupLabelState>>(new Set());
  const previous = useRef(state);
  const widths = useRef<Partial<Record<SetupLabelState, HTMLSpanElement | null>>>({});
  const [width, setWidth] = useState<number>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useLayoutEffect(() => {
    // Only the outgoing and incoming labels animate; the rest jump to their side of the mask unseen.
    setMoving(new Set([previous.current, state]));
    previous.current = state;
  }, [state]);

  useLayoutEffect(() => {
    const measure = () => setWidth(Math.max(...Object.values(widths.current).map((el) => el?.offsetWidth ?? 0)));
    measure();
    // Widths change once the web font loads.
    void document.fonts.ready.then(measure);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = () => {
    if (!prompt) {return;}
    void navigator.clipboard.writeText(prompt).then(() => {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <Button
      variant="primary"
      size="sm"
      icon={<CodeIcon />}
      disabled={!prompt}
      title={repo && !prompt ? 'This repository has no usable Artifacts Git remote URL, so there is no prompt to copy.' : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={(e) => setHovered(e.currentTarget.matches(':focus-visible'))}
      onBlur={() => setHovered(false)}
      onClick={copy}
    >
      <span
        className="relative inline-block h-[1lh] overflow-hidden text-left"
        style={{ width }}
      >
        {SETUP_LABELS.map((label) => {
          const offset = Math.sign(SETUP_ORDER[label.state] - SETUP_ORDER[state]);
          return (
            <span
              key={label.state}
              ref={(el) => {
                widths.current[label.state] = el;
              }}
              aria-hidden={label.state !== state}
              style={{ transform: `translateY(${offset * 100}%)` }}
              className={`absolute top-0 left-0 whitespace-nowrap ${
                moving.has(label.state) ? 'transition-transform duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none' : ''
              }`}
            >
              {label.text}
            </span>
          );
        })}
      </span>
      <span className="sr-only" aria-live="polite">
        {copied ? 'Prompt copied' : ''}
      </span>
    </Button>
  );
}


const REPO_NAV = [
  { id: 'code', label: 'Code', icon: CodeIcon, to: (r: RepoRef) => href({ page: 'code', ...r }) },
  { id: 'commits', label: 'Diffs', icon: GitDiffIcon, to: (r: RepoRef) => href({ page: 'commits', ...r }) },
  { id: 'settings', label: 'Settings', icon: GearSixIcon, to: (r: RepoRef) => href({ page: 'settings', ...r }) },
] as const;

/** Code | Diffs | Settings. The underline sits on the header's bottom edge, against the page card. */
export function RepoNav({ route }: { route: RepoPage }) {
  // History is reached from the Code page, so it stays under Code.
  let active: string = route.page;
  if (route.page === 'commit' || route.page === 'compare') {active = 'commits';}
  if (route.page === 'history') {active = 'code';}
  const links = useRef<Partial<Record<string, HTMLAnchorElement | null>>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number }>();
  useLayoutEffect(() => {
    const measure = () => {
      const el = links.current[active];
      if (el) {setIndicator({ left: el.offsetLeft, width: el.offsetWidth });}
    };
    measure();
    // Widths change once the web font loads.
    void document.fonts.ready.then(measure);
  }, [active]);
  const base = { namespace: route.namespace, repo: route.repo };
  return (
    <nav aria-label="Repository sections" className="relative flex items-center gap-1">
      {REPO_NAV.map(({ id, label, icon: Icon, to }) => (
        <a
          key={id}
          ref={(el) => {
            links.current[id] = el;
          }}
          href={to(base)}
          aria-current={active === id ? 'page' : undefined}
          className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-kumo-brand motion-reduce:transition-none ${
            active === id ? 'font-semibold text-kumo-default' : 'font-medium text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default'
          }`}
        >
          <Icon className="size-3.5" />
          {label}
        </a>
      ))}
      {indicator && (
        <span
          aria-hidden="true"
          style={{ transform: `translateX(${indicator.left}px)`, width: indicator.width }}
          className="pointer-events-none absolute -bottom-3 left-0 z-10 h-0.5 rounded-t-full bg-kumo-contrast transition-[transform,width] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none"
        />
      )}
    </nav>
  );
}

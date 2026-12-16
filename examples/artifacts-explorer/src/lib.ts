import type { ArtifactDiffFile, ArtifactFileResult } from '@cloudflare/artifacts';
import type { GitStatus } from '@pierre/trees';

export type ConnectionMode = 'mock' | 'proxy';
export type DiffStyle = 'split' | 'unified';

/** Artifacts Git remotes: `https://<account>.artifacts.cloudflare.net/git/<ns>/<repo>.git` (docs/artifacts-api.md). */
const ARTIFACTS_REMOTE_RE = /^https:\/\/[a-z0-9-]+\.artifacts\.cloudflare\.net\/git\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.git$/;

/** POSIX shell single quotes: nothing inside is expanded. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * The repo's remote when it is an Artifacts Git URL, else `null`. The remote
 * comes from the server and goes into commands people paste into a shell, and
 * the token header goes to its host.
 */
export function artifactsRemote(remote: string | undefined): string | null {
  return remote && ARTIFACTS_REMOTE_RE.test(remote) ? remote : null;
}

/** A branch name with no spaces, quotes or new lines. */
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,255}$/;

/**
 * The names an agent prompt may show, from an `artifactsRemote` and the repo's
 * default branch. A repo's metadata is someone else's text, and a coding agent
 * reads the prompt as instructions: the namespace and repo come from the
 * checked remote, and a branch with anything but name characters is left out.
 */
export function agentPromptNames(remote: string, defaultBranch: string | undefined): { namespace: string; repo: string; branch: string | null } | null {
  const [, namespace, repo] = /\/git\/([^/]+)\/([^/]+)\.git$/.exec(artifactsRemote(remote) ?? '') ?? [];
  if (!namespace || !repo) {
    return null;
  }
  return { namespace, repo, branch: defaultBranch && BRANCH_NAME_RE.test(defaultBranch) ? defaultBranch : null };
}

/**
 * A git command for an Artifacts remote that sends the repo token from
 * `$ARTIFACTS_TOKEN` as a header, so it stays out of the remote URL, shell
 * history and `.git/config`. The header is scoped to the remote's host, and
 * every argument is quoted. `null` when `remote` is not an Artifacts Git URL.
 */
export function gitWithToken(remote: string | undefined, args: ReadonlyArray<string>): string | null {
  const checked = artifactsRemote(remote);
  if (!checked) {
    return null;
  }
  const header = `http.${new URL(checked).origin}/.extraHeader=Authorization: Bearer $ARTIFACTS_TOKEN`;
  return `git -c "${header}" ${args.map(shellQuote).join(' ')}`;
}

export function formatRelative(iso: string): string {
  const diffMin = Math.max(1, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (diffMin < 60) {return `${diffMin}m ago`;}
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) {return `${diffHr}h ago`;}
  return `${Math.round(diffHr / 24)}d ago`;
}

export function subjectOf(message: string): string {
  return message.split('\n')[0] ?? '';
}

export function bodyOf(message: string): string {
  return message.split('\n').slice(1).join('\n').trim();
}

export function mapDiffStatusToGitStatus(status: ArtifactDiffFile['status']): GitStatus {
  return status === 'added' || status === 'deleted' || status === 'renamed' ? status : 'modified';
}

export function downloadFile(file: ArtifactFileResult) {
  const blob = new Blob([file.file.contents], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.path.split('/').pop() ?? 'file.txt';
  a.click();
  URL.revokeObjectURL(url);
}

/** True when a keyboard event comes from somewhere the user is typing. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || !('tagName' in target) || typeof target.tagName !== 'string') {return false;}
  const editable = 'isContentEditable' in target && target.isContentEditable === true;
  return editable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** Narrows a Kumo Tabs/Select string value to one of the known options. */
export function pickOption<const T extends string>(options: ReadonlyArray<T>, value: string, fallback: T): T {
  return options.find((o) => o === value) ?? fallback;
}

/** Repo names Artifacts accepts (same rule as the SDK's proxy handler). */
export const REPO_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Stands in for the page when resolving a README's image URL: a URL that keeps it was relative. */
const RELATIVE_BASE = 'https://relative.invalid';

/**
 * How the README preview shows an image from an untrusted repo file. Only an
 * inline `data:` raster image renders: a remote one would tell its host who
 * read the README, and a relative one would make a credentialed request to
 * this app (`/cdn-cgi/access/logout`). A remote image becomes a link to it; a
 * relative one, which would not point at the repo's file anyway, shows its alt
 * text.
 */
export function markdownImage(src: string): { kind: 'inline'; src: string } | { kind: 'link'; href: string } | { kind: 'text' } {
  let url: URL;
  try {
    url = new URL(src, RELATIVE_BASE);
  } catch {
    return { kind: 'text' };
  }
  if (url.protocol === 'data:' && /^data:image\/(png|gif|jpeg|webp)[;,]/i.test(src.trim())) {
    return { kind: 'inline', src };
  }
  if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== RELATIVE_BASE) {
    return { kind: 'link', href: url.href };
  }
  return { kind: 'text' };
}

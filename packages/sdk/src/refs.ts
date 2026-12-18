import { abortErrorFor, createArtifactsError } from './errors.js';
import { canSharePendingIO } from './runtime.js';
import { readStreamCapped } from './streams.js';
import type { ArtifactRef, ArtifactRefs } from './types.js';

/**
 * Path segment of the one route the SDK adds to the Artifacts REST routes:
 * `GET /namespaces/:ns/repos/:repo/_sdk/refs`. It answers `ArtifactRefs`,
 * read on the server from Artifacts' ref list, or from git `info/refs` where
 * Artifacts has no ref list.
 */
export const SDK_REFS_ACTION = '_sdk';

/**
 * The SDK's template route: `POST /namespaces/:ns/repos/:repo/_sdk/from-template`
 * with `{ url, branch?, depth? }`. The proxy refuses it unless `allowTemplateUrl`
 * lists the URL's host.
 */
export const SDK_FROM_TEMPLATE_RESOURCE = 'from-template';

/** What a client without `engine.allowTemplateUrl` says when it has no proxy to send a template to. */
export const TEMPLATE_NEEDS_ALLOW_LIST =
  'createFromTemplate on a binding, API-token or mock client needs engine: { allowTemplateUrl: { hosts: [...] } }, the hosts it may import from. Without it the client sends the template to a createArtifactsHandler proxy, and this transport is not one.';

/** Refs per page of `listRefs` and REST `GET …/refs`: the most Artifacts allows. */
export const LIST_REFS_PAGE_SIZE = 100;

/** Short-lived on purpose: the token only reads the ref list. 60 s is the API minimum. */
export const REFS_TOKEN_TTL_SECONDS = 60;

/** The most `info/refs` bytes the server reads: about 80,000 refs. */
const MAX_ADVERTISEMENT_BYTES = 8 * 1024 * 1024;
/** The most branches plus tags returned. */
const MAX_REFS = 20_000;
/** The most ref-list pages read, so a cursor that never ends cannot loop. */
const MAX_REF_PAGES = 1000;

const REF_LINE_RE = /^([0-9a-f]{40}) refs\/(heads|tags)\/(.+)$/;
const SYMREF_HEAD_RE = /(?:^| )symref=HEAD:refs\/heads\/(\S+)/;

function toRefList(map: ReadonlyMap<string, string>): Array<ArtifactRef> {
  return Array.from(map, ([name, hash]) => ({ name, hash }));
}

/**
 * Parses a smart HTTP `info/refs?service=git-upload-pack` response (protocol
 * v0/v1 pkt-lines). Annotated tags are peeled to the commit they point at.
 */
export function parseRefAdvertisement(bytes: Uint8Array): ArtifactRefs {
  const decoder = new TextDecoder();
  let defaultBranch: string | null = null;
  const branches = new Map<string, string>();
  const tags = new Map<string, string>();

  for (let offset = 0; offset + 4 <= bytes.length; ) {
    const length = Number.parseInt(decoder.decode(bytes.subarray(offset, offset + 4)), 16);
    if (Number.isNaN(length)) {
      break;
    }
    if (length < 4) {
      // flush-pkt (0000) or delim-pkt
      offset += 4;
      continue;
    }
    const line = decoder.decode(bytes.subarray(offset + 4, offset + length)).replace(/\n$/, '');
    offset += length;

    if (line.startsWith('ERR ')) {
      throw ownRefsError("Artifacts refused to list refs: the account's daily operation limit was reached", 429);
    }

    const [ref = '', capabilities] = line.split('\0');
    const symref = capabilities?.match(SYMREF_HEAD_RE);
    if (symref?.[1]) {
      defaultBranch = symref[1];
    }
    const match = ref.match(REF_LINE_RE);
    if (!match) {
      continue;
    }
    const [, hash = '', kind, name = ''] = match;
    if (branches.size + tags.size >= MAX_REFS) {
      throw ownRefsError(`This repo has more than ${MAX_REFS} branches and tags; the SDK lists at most that many`, 413);
    }
    if (kind === 'heads') {
      branches.set(name, hash);
    } else if (name.endsWith('^{}')) {
      tags.set(name.slice(0, -3), hash);
    } else if (!tags.has(name)) {
      tags.set(name, hash);
    }
  }

  return {
    defaultBranch: defaultBranch && branches.has(defaultBranch) ? defaultBranch : null,
    branches: toRefList(branches),
    tags: toRefList(tags),
  };
}

/**
 * A refs error the SDK makes itself, with its message in an error envelope:
 * it names no upstream detail, so `createArtifactsHandler` answers it as sent
 * rather than as a generic upstream failure.
 */
function ownRefsError(message: string, status: number) {
  return createArtifactsError(message, status, [{ code: 0, message }]);
}

/**
 * One page of Artifacts' ref list: binding `listRefs`, or REST `GET …/refs`
 * with its fields camelCased and `result_info.cursor` as `cursor`.
 */
export interface RefsPage {
  /** `target` is the full ref `HEAD` points to (`refs/heads/main`). */
  head?: { target?: string | null } | null;
  /** Checked: a page without it fails with 502. */
  refs?: ReadonlyArray<{ name: string; hash: string; peeledHash?: string }>;
  cursor?: string;
}

const LISTED_REF_RE = /^refs\/(heads|tags)\/(.+)$/;

/** `Array.isArray` would widen the list to `any[]`. */
function isRefList(refs: RefsPage['refs']): refs is NonNullable<RefsPage['refs']> {
  return Array.isArray(refs);
}

/**
 * Every page of the ref list, named and capped like `parseRefAdvertisement`:
 * tags by the commit they peel to. `null` once a page says the list is missing.
 */
async function listAllRefs(
  listPage: (cursor: string | undefined) => Promise<RefsPage | null>,
  signal?: AbortSignal
): Promise<ArtifactRefs | null> {
  const branches = new Map<string, string>();
  const tags = new Map<string, string>();
  let head: string | null | undefined;
  let cursor: string | undefined;
  for (let pages = 0; pages === 0 || cursor; pages++) {
    if (pages === MAX_REF_PAGES) {
      throw ownRefsError(`Artifacts listed refs over more than ${MAX_REF_PAGES} pages; the SDK reads at most that many`, 413);
    }
    if (signal?.aborted) {
      throw abortErrorFor(signal);
    }
    const page = await listPage(cursor);
    if (page === null) {
      return null;
    }
    const refs = page?.refs;
    if (!isRefList(refs)) {
      throw createArtifactsError('Artifacts answered the ref list in a shape the SDK does not know', 502);
    }
    head ??= page.head?.target;
    for (const ref of refs) {
      const [, kind, name = ''] = ref.name.match(LISTED_REF_RE) ?? [];
      if (!kind) {
        continue;
      }
      if (branches.size + tags.size >= MAX_REFS) {
        throw ownRefsError(`This repo has more than ${MAX_REFS} branches and tags; the SDK lists at most that many`, 413);
      }
      if (kind === 'heads') {
        branches.set(name, ref.hash);
      } else {
        tags.set(name, ref.peeledHash ?? ref.hash);
      }
    }
    cursor = page.cursor;
  }
  const defaultBranch = head?.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : null;
  return {
    defaultBranch: defaultBranch && branches.has(defaultBranch) ? defaultBranch : null,
    branches: toRefList(branches),
    tags: toRefList(tags),
  };
}

/** A cached read token is reused while it has more than this left. */
const REFS_TOKEN_REUSE_MARGIN_MS = 20_000;

interface RefsCredentials {
  remote: string;
  /** A read token for `remote`. */
  token: string;
  /** Epoch ms. */
  expiresAt: number;
}

export interface RefsPolicy {
  /** 'none' requires native refs and prevents Git read-token creation. Defaults to 'git'. */
  refsFallback?: 'none' | 'git';
}

export function refsFallbackOf(policy: RefsPolicy): 'none' | 'git' {
  const { refsFallback = 'git' } = policy;
  if (refsFallback !== 'git' && refsFallback !== 'none') {
    throw new TypeError("refsFallback must be 'git' or 'none'");
  }
  return refsFallback;
}

/**
 * `refs()` for a server transport. It pages through Artifacts' ref list
 * (`listPage`, no token), deciding on every call. Where a page answers `null`
 * (a deploy or simulator without the list, or a rollout between versions) it
 * reads git `info/refs` instead, which needs a repo token: one 60 s read
 * token per repo is reused until 20 s before it expires, then left to
 * expire, and a reused token git refuses is replaced once.
 */
export function createRefsReader(options: RefsPolicy & {
  /** One page of the ref list, or `null` when Artifacts has no ref list to page. Other errors fail the read. */
  listPage: (namespace: string, repo: string, cursor: string | undefined, signal?: AbortSignal) => Promise<RefsPage | null>;
  /** A read token and the git remote, for `info/refs`. */
  mint: (namespace: string, repo: string) => Promise<{ remote: string; token: string; expiresAt: string }>;
  fetch?: typeof fetch;
}): (namespace: string, repo: string, signal?: AbortSignal, nativeOnly?: boolean) => Promise<ArtifactRefs> {
  const fallback = refsFallbackOf(options);
  const { listPage, mint, fetch: fetchImpl } = options;
  const live = new Map<string, { credentials: Promise<RefsCredentials> | RefsCredentials; expiresAt: number }>();
  const sharePending = canSharePendingIO();
  const credentialsFor = (namespace: string, repo: string, reuse: boolean) => {
    const key = `${namespace}/${repo}`;
    const now = Date.now();
    for (const [other, entry] of live) {
      if (entry.expiresAt - REFS_TOKEN_REUSE_MARGIN_MS <= now) {
        live.delete(other);
      }
    }
    const known = live.get(key);
    if (known && reuse) {
      return { credentials: known.credentials, reused: true };
    }
    // Not tied to one caller's signal: other calls may share it.
    const entry = {
      expiresAt: Number.POSITIVE_INFINITY,
      credentials: mint(namespace, repo).then((minted) => {
        const parsed = Date.parse(minted.expiresAt);
        const latest = now + REFS_TOKEN_TTL_SECONDS * 1000;
        const credentials = { remote: minted.remote, token: minted.token, expiresAt: Number.isNaN(parsed) ? latest : Math.min(parsed, latest) };
        // Only plain values can safely be reused in a later Worker request.
        if (!sharePending || live.get(key) === entry) {
          live.set(key, { expiresAt: credentials.expiresAt, credentials });
        }
        return credentials;
      }),
    };
    entry.credentials.catch(() => {
      if (live.get(key) === entry) {
        live.delete(key);
      }
    });
    if (sharePending) {live.set(key, entry);}
    return { credentials: entry.credentials, reused: false };
  };

  return async (namespace, repo, signal, nativeOnly) => {
    const listed = await listAllRefs((cursor) => listPage(namespace, repo, cursor, signal), signal);
    if (listed) {
      return listed;
    }
    if (nativeOnly || fallback === 'none') {
      throw createArtifactsError('Native ref listing unavailable and Git fallback disabled', 503);
    }
    if (signal?.aborted) {throw abortErrorFor(signal);}
    const first = credentialsFor(namespace, repo, true);
    const { remote, token } = await first.credentials;
    try {
      return await fetchRefAdvertisement({ remote, token, fetch: fetchImpl, signal });
    } catch (error) {
      if (!first.reused || signal?.aborted) {
        throw error;
      }
      // Revoked, or the repo was deleted and made again: start over once.
      const again = await credentialsFor(namespace, repo, false).credentials;
      return fetchRefAdvertisement({ remote: again.remote, token: again.token, fetch: fetchImpl, signal });
    }
  };
}

/** Reads the ref list from a repo's git remote with a read token. Server side only. */
export async function fetchRefAdvertisement(params: {
  remote: string;
  token: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ArtifactRefs> {
  if (!params.remote) {
    throw createArtifactsError('Artifacts did not return a git remote for this repo', 502);
  }
  const fetchImpl = params.fetch ?? globalThis.fetch.bind(globalThis);
  const res = await fetchImpl(`${params.remote.replace(/\/$/, '')}/info/refs?service=git-upload-pack`, {
    headers: { Authorization: `Bearer ${params.token}` },
    signal: params.signal,
    // The read token must not follow a redirect to another host.
    redirect: 'manual',
  });
  if (res.status >= 300 && res.status < 400) {
    throw createArtifactsError(`Reading git refs was redirected (HTTP ${res.status}); the SDK does not follow it with the token`, 502);
  }
  if (!res.ok) {
    // A git 401/403 means the server's own token failed, not the end user's session.
    throw res.status === 404
      ? ownRefsError('This repo\'s git remote has no ref list (HTTP 404); the repo may have just been deleted', 404)
      : createArtifactsError(`Reading git refs failed with HTTP ${res.status}`, 502);
  }
  return parseRefAdvertisement(await readAdvertisement(res));
}

/** The body, read only up to `MAX_ADVERTISEMENT_BYTES`; a pkt-line length bounds one line, not the total. */
async function readAdvertisement(res: Response): Promise<Uint8Array> {
  const tooLarge = () => ownRefsError(`The git ref list is over ${MAX_ADVERTISEMENT_BYTES} bytes; the SDK reads at most that much`, 413);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_ADVERTISEMENT_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) {
    return new Uint8Array(await res.arrayBuffer());
  }
  const { bytes } = await readStreamCapped(res.body, MAX_ADVERTISEMENT_BYTES);
  if (!bytes) {
    throw tooLarge();
  }
  return bytes;
}

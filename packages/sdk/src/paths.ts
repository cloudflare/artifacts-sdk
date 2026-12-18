import { createArtifactsError } from './errors.js';
import type { ArtifactsError } from './errors.js';
import type { TransportRequest } from './transport.js';

/** Each segment encoded once, then a file path piece by piece: the one spelling. The guard checks it on send. */
export function artifactsPath(segments: ReadonlyArray<string>, filePath?: string): string {
  const path = segments.map((segment) => `/${encodeURIComponent(segment)}`).join('');
  return filePath === undefined ? path : `${path}/${encodeFilePath(filePath)}`;
}

/** Artifacts' repo name rule (docs/artifacts-api.md, Repos); others are `400 10101`. */
export const REPO_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
/** Local bindings may also have a one-character alias. */
export const NAMESPACE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;

/** Physical names, including account-level creation, must be 2–63 characters. */
export function namespaceError(value: unknown): ArtifactsError | undefined {
  if (typeof value === 'string' && value.length >= 2 && NAMESPACE_NAME_RE.test(value)) {return undefined;}
  const message = 'Invalid namespace name. Use 2–63 letters, digits, dots, underscores or hyphens, starting with a letter or digit.';
  return createArtifactsError(message, 400, [{ code: 10_101, message }]);
}

/** Backslashes and control characters (C0, DEL) never belong in a name, ref or path. */
function hasUnsafeChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

/**
 * Decodes each valid `%XX` and leaves a stray `%` as it is, like a lenient
 * server: `%%2f..` becomes `%/..`, where `decodeURIComponent` would throw.
 */
function decodeEscapes(value: string): string {
  return value.replaceAll(/(?:%[\dA-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      // Not UTF-8: one character per byte, which is enough to spot `.`, `/` and control characters.
      return run.replaceAll(/%([\dA-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
  });
}

/**
 * A piece of a name, ref or path that would move a request somewhere else:
 * empty, `.` or `..`, or holding a backslash or control character, as written
 * and after each of up to three decodes (so `%2e%2e`, `%252e%252e` and
 * `%25252e%25252e` count too). A stray `%` is left as it is.
 */
function isUnsafePiece(value: string): boolean {
  let current = value;
  for (let round = 0; round <= 3; round++) {
    if (hasUnsafeChar(current)) {
      return true;
    }
    if (current.split('/').some((part) => part === '.' || part === '..')) {
      return true;
    }
    const next = round === 3 ? current : decodeEscapes(current);
    if (next === current) {
      return false;
    }
    current = next;
  }
  return false;
}

/** Whether a segment holds an encoded `/`, as written or after up to three decodes. */
function hidesSlash(segment: string): boolean {
  let current = segment;
  for (let round = 0; round < 3; round++) {
    const next = decodeEscapes(current);
    if (next.includes('/')) {
      return true;
    }
    if (next === current) {
      return false;
    }
    current = next;
  }
  return false;
}

/**
 * Why an encoded request path (`/namespaces/ns/repos/x/...`) is unsafe, or
 * `null`. Every transport checks it before sending, so `..` in a repo name,
 * ref, file path or token id cannot climb out of the repo, and a path cannot
 * change the host a transport joins it to (`@evil.example/x`).
 */
function unsafeRequestPathReason(path: string): string | null {
  if (!path.startsWith('/')) {
    return 'no leading `/`';
  }
  if (path.includes('?') || path.includes('#')) {
    return 'a `?` or `#` (query parameters go in `query`)';
  }
  const segments = path.split('/').slice(1);
  if (segments.some((segment) => segment === '')) {
    return 'an empty segment';
  }
  if (segments.some(isUnsafePiece)) {
    return 'a `.` or `..` segment, a backslash or a control character';
  }
  // Only a raw file's ref (`…/raw/feature%2Fx/…`) may hold a `/`; in a name,
  // hash or token id a server that decodes it would see another route.
  const rawRef = segments[4] === 'raw' ? 5 : -1;
  return segments.some((segment, index) => index !== rawRef && hidesSlash(segment)) ? 'an encoded `/` in a name, hash or id' : null;
}

/** Why a file path (`src/app.ts`) is unsafe, or `null`. Empty pieces (`a//b`) are allowed and dropped. */
function unsafeFilePathReason(path: string): string | null {
  return path.split('/').some((piece) => piece !== '' && isUnsafePiece(piece))
    ? 'a `.` or `..` segment, a backslash or a control character'
    : null;
}

/** The 400 for an unsafe path or query value (the file path rule), or `null`. The engine and every transport check it before sending. */
export function unsafeRequestError(req: Pick<TransportRequest, 'path' | 'query'>): ArtifactsError | null {
  const pathReason = unsafeRequestPathReason(req.path);
  if (pathReason) {
    return createArtifactsError(`Refusing Artifacts request path ${JSON.stringify(req.path)}: it has ${pathReason}`, 400);
  }
  for (const [key, value] of Object.entries(req.query ?? {})) {
    const reason = typeof value === 'string' ? unsafeFilePathReason(value) : null;
    if (reason) {
      return createArtifactsError(`Refusing Artifacts request ${key === 'path' ? 'path' : `query ${key}`} ${JSON.stringify(value)}: it has ${reason}`, 400);
    }
  }
  return null;
}

/** `unsafeRequestError`, thrown. For transports, which throw. */
export function assertSafeRequest(req: Pick<TransportRequest, 'path' | 'query'>): void {
  const error = unsafeRequestError(req);
  if (error) {
    throw error;
  }
}

/** A file path (`src/app.ts`) as encoded path segments; empty pieces are dropped. */
function encodeFilePath(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

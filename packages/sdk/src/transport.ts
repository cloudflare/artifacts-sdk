import { canSharePendingIO } from './runtime.js';
import { createArtifactsError } from './errors.js';
import { assertKnownOptions } from './options.js';
import { artifactsPath, assertSafeRequest } from './paths.js';
import { readStreamCapped } from './streams.js';
import type { ArtifactsError } from './errors.js';
import type { CloudflareEnvelope, CloudflareEnvelopeError } from './types.js';


export type HttpMethod = 'GET' | 'POST' | 'DELETE';

export interface TransportRequest {
  /** Require native ref discovery for this call. Built-in server transports
   * honor this even when their default permits the Git token fallback. */
  readonly nativeRefsOnly?: boolean;
  method: HttpMethod;
  /** Path relative to `/artifacts` (e.g. `/namespaces`, `/namespaces/my-ns/repos`). */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /**
   * `stream` is for the server handler and for diff blobs, which stop reading
   * at `maxBlobBytes`: transports that can (binding, fetch-based) answer a
   * `ReadableStream` instead of buffering the file; others may still answer bytes.
   */
  responseType?: 'json' | 'text' | 'bytes' | 'stream';
  signal?: AbortSignal;
}

export interface TransportResponse<T = unknown> {
  data: T;
  resultInfo?: CloudflareEnvelope<unknown>['result_info'];
  contentType?: string | null;
  /** Byte length, when known, for `bytes` and `stream` responses. */
  contentLength?: number;
  /** For `bytes`, `stream` and `text` responses, when the upstream sends them: the `ETag`, `Last-Modified` and `Content-Disposition` headers. */
  etag?: string;
  lastModified?: string;
  contentDisposition?: string;
  /** A JSON answer without the `{ success, result }` envelope: `data` is the whole body. */
  withoutEnvelope?: true;
}

export interface ArtifactsTransport {
  request<T = unknown>(req: TransportRequest): Promise<TransportResponse<T>>;
  /**
   * Optional URL builder for direct `<img src>` / download links to raw files
   * (e.g. when talking through a same-origin proxy).
   */
  getRawUrl?(namespace: string, repo: string, ref: string, path: string): string;
  /**
   * `true` when the transport talks to Artifacts itself (a binding, an API
   * token, the mock) rather than to a `createArtifactsHandler` proxy. There
   * `createFromTemplate` needs `engine.allowTemplateUrl`: there is no proxy to
   * check the URL.
   */
  readonly direct?: boolean;
  /**
   * Forgets the signed-in user's credentials: a cached token, and any token
   * load or refresh in flight. `client.setSession` calls it when the session
   * changes (the first call, or a new value), so a transport shared across
   * sign-ins never sends the last user's token for the next one.
   */
  resetSession?(): void;
}

export function buildQueryString(
  query?: Record<string, string | number | boolean | undefined>
): string {
  if (!query) {return '';}
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') {
      params.set(key, String(value));
    }
  }
  const str = params.toString();
  return str ? `?${str}` : '';
}

/** Reads the secret from a created token (`token ?? plaintext`), failing with 502 if neither is present. */
export function readCreatedToken(
  raw: { token?: unknown; plaintext?: unknown } | null | undefined
): string {
  const value =
    typeof raw?.token === 'string' && raw.token !== ''
      ? raw.token
      : typeof raw?.plaintext === 'string' && raw.plaintext !== ''
        ? raw.plaintext
        : undefined;
  if (value === undefined) {
    throw createArtifactsError('Artifacts returned no token', 502);
  }
  return value;
}

/** The most of an error body the SDK reads: Artifacts' error envelopes are small. */
const MAX_ERROR_BODY_BYTES = 64 * 1024;

const jsonErrorResponses = new WeakSet<ArtifactsError>();
const nonEnvelopeErrorResponses = new WeakSet<ArtifactsError>();

/** Whether `error` came from a JSON error response (including an envelope with empty `errors`). */
export function isJsonErrorResponse(error: ArtifactsError): boolean {
  return jsonErrorResponses.has(error);
}

/** Whether `error` came from an HTTP error response whose body was not a documented Artifacts error envelope. */
export function isNonEnvelopeErrorResponse(error: unknown): boolean {
  return typeof error === 'object' && error !== null && nonEnvelopeErrorResponses.has(error as ArtifactsError);
}

function isEnvelopeError(entry: unknown): entry is CloudflareEnvelopeError {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'code' in entry &&
    typeof entry.code === 'number' &&
    Number.isFinite(entry.code) &&
    'message' in entry &&
    typeof entry.message === 'string'
  );
}

/** Whether `json` is a documented Artifacts error envelope (`success: false`, `errors`, `messages`, `result`). */
function isArtifactsErrorEnvelope(json: unknown): json is CloudflareEnvelope<unknown> {
  return (
    typeof json === 'object' &&
    json !== null &&
    !Array.isArray(json) &&
    'success' in json &&
    json.success === false &&
    'result' in json &&
    'errors' in json &&
    Array.isArray(json.errors) &&
    json.errors.length > 0 &&
    json.errors.every(isEnvelopeError) &&
    'messages' in json &&
    Array.isArray(json.messages)
  );
}

async function parseErrorResponse(res: Response): Promise<ArtifactsError> {
  let message = `Artifacts API request failed with HTTP ${res.status}`;
  let errors: CloudflareEnvelope<unknown>['errors'] = [];
  let isJson = false;
  let isEnvelope = false;
  // Read the body once, and only so far: a failed `res.json()` leaves nothing
  // for `res.text()`, and an error page can be any size.
  const capped = res.body ? await readStreamCapped(res.body, MAX_ERROR_BODY_BYTES).catch(() => ({ bytes: null })) : { bytes: null };
  const text = capped.bytes ? new TextDecoder().decode(capped.bytes) : '';
  try {
    const json = JSON.parse(text) as unknown;
    if (typeof json === 'object' && json !== null) {
      isJson = true;
      isEnvelope = isArtifactsErrorEnvelope(json);
      const env = json as Partial<CloudflareEnvelope<unknown>>;
      if (Array.isArray(env.errors) && env.errors.length > 0) {
        errors = env.errors;
        message = env.errors.map((e) => e.message).join('; ');
      }
    } else if (text.trim()) {
      message = text.trim();
    }
  } catch {
    if (text.trim()) {message = text.trim();}
  }
  const error = createArtifactsError(message, res.status, errors, parseRetryAfter(res.headers.get('retry-after')));
  if (isJson || res.headers.get('content-type')?.toLowerCase().includes('json')) {
    jsonErrorResponses.add(error);
  }
  if (!isEnvelope) {
    nonEnvelopeErrorResponses.add(error);
  }
  return error;
}

/** `Retry-After` as seconds: a number of seconds or an HTTP date; blank or invalid is `undefined`. */
function parseRetryAfter(value: string | null): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

export async function executeFetch<T>(
  url: string,
  req: TransportRequest,
  headers: Record<string, string>,
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
): Promise<TransportResponse<T>> {
  assertSafeRequest(req);
  const requestHeaders = new Headers(headers);
  if (req.body !== undefined) {
    requestHeaders.set('Content-Type', 'application/json');
  }
  const init: RequestInit = {
    method: req.method,
    headers: requestHeaders,
    body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
    signal: req.signal,
    // Credentials (a bearer token, or app headers) must not follow a redirect to
    // another host. A browser answers an opaque redirect; a server, the 3xx.
    redirect: 'manual',
  };

  const res = await fetchImpl(url, init);
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw createArtifactsError(
      `Artifacts request to ${req.path} was redirected (HTTP ${res.status || 'redirect'}); the SDK does not follow redirects with credentials. A sign-in page or a wrong baseUrl can cause this.`,
      0
    );
  }
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }

  const contentType = res.headers.get('content-type');
  const responseType = req.responseType ?? 'json';

  if (responseType !== 'json') {
    const header = (name: string) => res.headers.get(name) ?? undefined;
    const meta = { contentType, etag: header('etag'), lastModified: header('last-modified'), contentDisposition: header('content-disposition') };
    if (responseType === 'stream' && res.body) {
      // A body fetch decompressed no longer has the upstream's length.
      const length = res.headers.has('content-encoding') ? Number.NaN : Number(res.headers.get('content-length') ?? Number.NaN);
      return { ...meta, data: res.body as T, contentLength: Number.isFinite(length) ? length : undefined };
    }
    if (responseType === 'text') {
      // File text, returned as is: a repo's JSON file is not an API envelope.
      return { ...meta, data: (await res.text()) as T };
    }
    return { ...meta, data: new Uint8Array(await res.arrayBuffer()) as T };
  }

  // A 204 (`DELETE /namespaces/:ns`) or any other empty body has no JSON to parse.
  const text = res.status === 204 ? '' : await res.text();
  if (text.trim() === '') {
    return { data: undefined as T, contentType };
  }
  let json: CloudflareEnvelope<T> | T;
  try {
    json = JSON.parse(text) as CloudflareEnvelope<T> | T;
  } catch {
    throw createArtifactsError(`Artifacts request to ${req.path} answered HTTP ${res.status} with a body that is not JSON`, 0);
  }
  if (json && typeof json === 'object' && 'success' in json && 'result' in json) {
    const env = json;
    if (!env.success) {
      throw createArtifactsError(
        env.errors?.[0]?.message ?? 'Artifacts API error',
        res.status,
        env.errors
      );
    }
    return { data: env.result, resultInfo: env.result_info, contentType };
  }

  return { data: json, contentType, withoutEnvelope: true };
}

const DEFAULT_PROXY_BASE_URL = '/api/artifacts';
const ABSOLUTE_URL_RE = /^[a-z][a-z\d+.-]*:/i;

export interface ProxyTransportOptions {
  /** Where your `createArtifactsHandler` proxy is mounted. Defaults to `/api/artifacts` on the page's origin. */
  baseUrl?: string;
  /** Static headers or async header factory (e.g. end-user session JWT). */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  fetch?: typeof fetch;
}

/**
 * Browser-safe transport talking to your backend proxy (`@cloudflare/artifacts/server`).
 */
export function createProxyTransport(
  options: ProxyTransportOptions
): ArtifactsTransport {
  assertKnownOptions('createProxyTransport', options, ['baseUrl', 'headers', 'fetch']);
  const baseUrl = (options.baseUrl ?? DEFAULT_PROXY_BASE_URL).replace(/\/$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);

  return {
    async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
      const resolvedHeaders =
        typeof options.headers === 'function'
          ? await options.headers()
          : (options.headers ?? {});
      // A relative URL needs a page to resolve against; `fetch` on a server would only say it cannot parse it.
      if (!options.fetch && !ABSOLUTE_URL_RE.test(baseUrl) && typeof location === 'undefined') {
        throw createArtifactsError(`No page origin to resolve baseUrl "${baseUrl}" against: on a server, pass an absolute baseUrl or a transport`, 0);
      }
      const url = `${baseUrl}${req.path}${buildQueryString(req.query)}`;
      return executeFetch<T>(url, req, resolvedHeaders, fetchImpl);
    },
    getRawUrl(namespace: string, repo: string, ref: string, path: string): string {
      const rawPath = artifactsPath(['namespaces', namespace, 'repos', repo, 'raw', ref], path);
      assertSafeRequest({ path: rawPath });
      return `${baseUrl}${rawPath}`;
    },
  };
}

export interface TokenTransportOptions {
  /** Base URL of an Artifacts endpoint that accepts bearer tokens. */
  baseUrl: string;
  /** Returns the first token. Called once, then cached. */
  getToken: () => string | Promise<string>;
  /** Returns a new token after a 401. Concurrent 401s share one call. */
  refreshToken: () => string | Promise<string>;
  /** Static headers sent with every request; `Authorization` is always the current token. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/**
 * Bearer-token transport: caches the token, and on a 401 refreshes it once
 * (shared across concurrent requests) and retries the request once.
 *
 * A new session (`client.setSession`, which `ArtifactsProvider` calls with its
 * `sessionKey`) makes it forget the token and call `getToken` again; a request
 * from before the switch that gets a 401 fails instead of retrying with the
 * new user's token.
 *
 * It has no `getRawUrl`: `<img src>` and download links cannot send the token,
 * so raw files are fetched as bytes instead.
 */
export function createTokenTransport(options: TokenTransportOptions): ArtifactsTransport {
  const sharePending = canSharePendingIO();
  assertKnownOptions('createTokenTransport', options, ['baseUrl', 'getToken', 'refreshToken', 'headers', 'fetch']);
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const staticHeaders = options.headers ?? {};

  let cachedToken: string | undefined;
  let tokenPromise: Promise<string> | undefined;
  let refreshPromise: Promise<string> | undefined;
  /** Bumped by `resetSession`: a load started before it does not cache its token. */
  let session = 0;

  function shared(current: Promise<string> | undefined, load: () => string | Promise<string>) {
    if (current) {
      return current;
    }
    const startedIn = session;
    return Promise.resolve()
      .then(load)
      .then((token) => {
        if (startedIn === session) {
          cachedToken = token;
        }
        return token;
      });
  }

  function resolveToken(): Promise<string> {
    if (cachedToken !== undefined) {
      return Promise.resolve(cachedToken);
    }
    const pending = shared(tokenPromise, options.getToken).finally(() => {
      if (tokenPromise === pending) {
        tokenPromise = undefined;
      }
    });
    if (sharePending) {tokenPromise = pending;}
    return pending;
  }

  function refreshAfter(failedToken: string): Promise<string> {
    // Another request already refreshed while this one was in flight.
    if (cachedToken !== undefined && cachedToken !== failedToken) {
      return Promise.resolve(cachedToken);
    }
    const pending = shared(refreshPromise, options.refreshToken).finally(() => {
      if (refreshPromise === pending) {
        refreshPromise = undefined;
      }
    });
    if (sharePending) {refreshPromise = pending;}
    return pending;
  }

  return {
    async request<T>(req: TransportRequest): Promise<TransportResponse<T>> {
      const url = `${baseUrl}${req.path}${buildQueryString(req.query)}`;
      const send = (token: string) =>
        executeFetch<T>(url, req, { ...staticHeaders, Authorization: `Bearer ${token}` }, fetchImpl);
      const startedIn = session;
      const token = await resolveToken();
      try {
        return await send(token);
      } catch (error) {
        const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : null;
        // After a session switch, a retry would run the last user's request with the next user's token.
        if (status !== 401 || startedIn !== session) {
          throw error;
        }
        return send(await refreshAfter(token));
      }
    },
    resetSession() {
      session++;
      cachedToken = undefined;
      tokenPromise = undefined;
      refreshPromise = undefined;
    },
  };
}

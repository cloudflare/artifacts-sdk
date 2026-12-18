import type { CloudflareEnvelopeError } from './types.js';

export type ArtifactsErrorTag =
  | 'ArtifactsError'
  | 'ArtifactsNotFoundError'
  | 'ArtifactsRefNotFoundError'
  | 'ArtifactsIsDirectoryError'
  | 'ArtifactsUnauthorizedError'
  | 'ArtifactsConflictError'
  | 'ArtifactsRateLimitError';

// A global symbol, so an error made by another copy of the SDK (two installed
// versions, or a bundler that duplicated a module) still passes `instanceof`.
const ARTIFACTS_ERROR = Symbol.for('@cloudflare/artifacts/ArtifactsError');

/** The class a subclass narrows, so a ref-not-found error still passes `instanceof ArtifactsNotFoundError`. */
const PARENT_TAG = new Map<string, ArtifactsErrorTag>([
  ['ArtifactsRefNotFoundError', 'ArtifactsNotFoundError'],
  ['ArtifactsIsDirectoryError', 'ArtifactsNotFoundError'],
]);

/**
 * Every error the SDK throws or fails with, besides an `AbortError` for a
 * cancelled call. A 404, 401/403, 409 and 429 come as the subclasses below;
 * anything else (other statuses, a dropped connection with status 0, a bad
 * argument with 400) as this class. `catch (e) { if (e instanceof ArtifactsError) … }`.
 */
export class ArtifactsError extends Error {
  /** `instanceof` matches by brand and `_tag`, not by prototype, so it works across SDK copies. */
  static [Symbol.hasInstance](value: unknown): boolean {
    if (typeof value !== 'object' || value === null || !(ARTIFACTS_ERROR in value)) {return false;}
    if (this.tag === undefined) {return true;}
    let tag: unknown = '_tag' in value ? value._tag : undefined;
    while (typeof tag === 'string' && tag !== this.tag) {
      tag = PARENT_TAG.get(tag);
    }
    return tag === this.tag;
  }

  /** The `_tag` a subclass's `instanceof` matches; none for the base class. */
  static readonly tag: ArtifactsErrorTag | undefined = undefined;

  readonly _tag: ArtifactsErrorTag = 'ArtifactsError';
  readonly status: number;
  readonly errors: Array<CloudflareEnvelopeError>;
  readonly code?: number;
  /**
   * From a `Retry-After` header (seconds, or an HTTP date turned into seconds):
   * 5 while a repo is still importing (409 10302), or the wait on a 429. Kept
   * on any status that sends one.
   */
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    options: {
      status: number;
      errors?: Array<CloudflareEnvelopeError>;
      retryAfterSeconds?: number;
    }
  ) {
    super(message);
    this.name = 'ArtifactsError';
    this.status = options.status;
    this.errors = options.errors ?? [];
    this.code = this.errors[0]?.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    Object.defineProperty(this, ARTIFACTS_ERROR, { value: true });
  }

  /** The repo is still being imported or forked; other routes answer 409 until it is done. */
  get isBusy(): boolean {
    return this.status === 409 && (this.code === 10_302 || this.code === 10_303);
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isUnauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get isConflict(): boolean {
    return this.status === 409;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  get isRetryable(): boolean {
    return this.status === 429 || this.status === 502 || this.status === 503 || this.status === 504;
  }
}

export class ArtifactsNotFoundError extends ArtifactsError {
  static override readonly tag = 'ArtifactsNotFoundError';
  override readonly _tag = 'ArtifactsNotFoundError' as const;
  constructor(message: string, errors?: Array<CloudflareEnvelopeError>, retryAfterSeconds?: number) {
    super(message, { status: 404, errors, retryAfterSeconds });
    this.name = 'ArtifactsNotFoundError';
  }
}

/**
 * A branch, tag or commit the repo does not have, while the repo itself has
 * commits. A 404, so it is also an `ArtifactsNotFoundError`; the repo's other
 * refs still load.
 */
export class ArtifactsRefNotFoundError extends ArtifactsError {
  static override readonly tag = 'ArtifactsRefNotFoundError';
  override readonly _tag = 'ArtifactsRefNotFoundError' as const;
  constructor(message: string, errors?: Array<CloudflareEnvelopeError>, retryAfterSeconds?: number) {
    super(message, { status: 404, errors, retryAfterSeconds });
    this.name = 'ArtifactsRefNotFoundError';
  }
}

/**
 * A file read whose path is a folder at that ref. A 404, so it is also an
 * `ArtifactsNotFoundError`; open the folder instead.
 */
export class ArtifactsIsDirectoryError extends ArtifactsError {
  static override readonly tag = 'ArtifactsIsDirectoryError';
  override readonly _tag = 'ArtifactsIsDirectoryError' as const;
  constructor(message: string, errors?: Array<CloudflareEnvelopeError>, retryAfterSeconds?: number) {
    super(message, { status: 404, errors, retryAfterSeconds });
    this.name = 'ArtifactsIsDirectoryError';
  }
}

export class ArtifactsUnauthorizedError extends ArtifactsError {
  static override readonly tag = 'ArtifactsUnauthorizedError';
  override readonly _tag = 'ArtifactsUnauthorizedError' as const;
  constructor(message: string, status: 401 | 403 = 403, errors?: Array<CloudflareEnvelopeError>, retryAfterSeconds?: number) {
    super(message, { status, errors, retryAfterSeconds });
    this.name = 'ArtifactsUnauthorizedError';
  }
}

export class ArtifactsConflictError extends ArtifactsError {
  static override readonly tag = 'ArtifactsConflictError';
  override readonly _tag = 'ArtifactsConflictError' as const;
  constructor(message: string, errors?: Array<CloudflareEnvelopeError>, retryAfterSeconds?: number) {
    super(message, { status: 409, errors, retryAfterSeconds });
    this.name = 'ArtifactsConflictError';
  }
}

export class ArtifactsRateLimitError extends ArtifactsError {
  static override readonly tag = 'ArtifactsRateLimitError';
  override readonly _tag = 'ArtifactsRateLimitError' as const;
  constructor(message: string, errors?: Array<CloudflareEnvelopeError>, retryAfterSeconds?: number) {
    super(message, { status: 429, errors, retryAfterSeconds });
    this.name = 'ArtifactsRateLimitError';
  }
}

/** Any thrown value as an `ArtifactsError`; one that is not from the API gets status 0 and keeps it as `cause`. */
export function toArtifactsError(cause: unknown): ArtifactsError {
  if (cause instanceof ArtifactsError) {return cause;}
  const message = cause instanceof Error ? cause.message : String(cause);
  const error = new ArtifactsError(message, { status: 0 });
  Object.defineProperty(error, 'cause', { value: cause });
  return error;
}

/**
 * What a cancelled call rejects with: the signal's reason when it is an
 * `AbortError` or `TimeoutError`, else a new `AbortError`, so
 * `error.name === 'AbortError'` works as it does for `fetch`.
 */
export function abortErrorFor(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    return reason;
  }
  return new DOMException('The operation was aborted', 'AbortError');
}

export function createArtifactsError(
  message: string,
  status: number,
  errors?: Array<CloudflareEnvelopeError>,
  retryAfterSeconds?: number
): ArtifactsError {
  if (status === 404) {return new ArtifactsNotFoundError(message, errors, retryAfterSeconds);}
  if (status === 401 || status === 403) {return new ArtifactsUnauthorizedError(message, status, errors, retryAfterSeconds);}
  if (status === 409) {return new ArtifactsConflictError(message, errors, retryAfterSeconds);}
  if (status === 429) {return new ArtifactsRateLimitError(message, errors, retryAfterSeconds);}
  return new ArtifactsError(message, { status, errors, retryAfterSeconds });
}

/** The 413 for a file read past `maxBytes`. */
export function overMaxBytes(maxBytes: number): ArtifactsError {
  return createArtifactsError(`This file is over ${maxBytes} bytes (maxBytes)`, 413);
}

/** What a walk or listing ran past: `amount` reads as "5000 tree reads", and `option` is the limit that sets it. */
export interface OverBudget {
  readonly what: string;
  readonly amount: string;
  readonly option?: string;
}

const overBudgets = new WeakMap<ArtifactsError, OverBudget>();

export function overBudgetMessage({ what, amount, option }: OverBudget, advice = 'raise the limit to allow more'): string {
  return `${what} needs more than ${amount}${option ? ` (${option})` : ''}; ${advice}`;
}

/** A 413 for a walk or listing past one of its limits, naming the option that raises it. */
export function overBudget(budget: OverBudget): ArtifactsError {
  const error = createArtifactsError(overBudgetMessage(budget), 413);
  overBudgets.set(error, budget);
  return error;
}

/** The limit an `overBudget` error ran past. */
export function overBudgetOf(error: ArtifactsError): OverBudget | undefined {
  return overBudgets.get(error);
}

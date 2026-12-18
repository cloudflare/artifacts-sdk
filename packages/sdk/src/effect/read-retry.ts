import { Clock, Effect, Random } from 'effect';
import type { ArtifactsError } from '../errors.js';

const DEFAULT_IMPORT_WAIT_MS = 120_000;
/** What Artifacts sends while a repo imports (`Retry-After: 5`, docs/artifacts-api.md Import). */
const DEFAULT_RETRY_AFTER_SECONDS = 5;
/** The longest `Retry-After` a GET retry waits; longer fails at once with `retryAfterSeconds`. */
const MAX_RETRY_AFTER_SECONDS = 10;
/** A busy repo is asked again no sooner than this, even on `Retry-After: 0`. */
const MIN_BUSY_WAIT_MS = 1000;
/** Busy answers one read waits out before it fails, whatever `importWaitMs` allows. */
const MAX_BUSY_WAITS = 60;

/** One budget per upstream GET. Busy polls and ordinary retries account for
 * one another's elapsed time without resetting either counter. */
export function makeReadRetry({ maxRetries = 2, importWaitMs = DEFAULT_IMPORT_WAIT_MS }: {
  maxRetries?: number;
  importWaitMs?: number;
}) {
  return <A>(attempt: Effect.Effect<A, ArtifactsError>, waitWhileBusy = true): Effect.Effect<A, ArtifactsError> =>
    Effect.gen(function* () {
      let retries = 0;
      let polls = 0;
      let deadline: number | undefined;
      while (true) {
        const result = yield* Effect.result(attempt);
        if (result._tag === 'Success') {return result.success;}
        const error = result.failure;
        const wait = error.retryAfterSeconds;
        const now = yield* Clock.currentTimeMillis;
        let delay: number;
        if (error.isBusy) {
          if (!waitWhileBusy || polls >= MAX_BUSY_WAITS) {return yield* Effect.fail(error);}
          deadline ??= now + importWaitMs;
          delay = Math.max(MIN_BUSY_WAIT_MS, (wait ?? DEFAULT_RETRY_AFTER_SECONDS) * 1000);
          polls++;
        } else {
          if (retries >= maxRetries || !error.isRetryable || (wait !== undefined && wait > MAX_RETRY_AFTER_SECONDS)) {
            return yield* Effect.fail(error);
          }
          retries++;
          delay = wait === undefined ? (yield* Random.next) * 150 * 2 ** retries : wait * 1000;
        }
        if (deadline !== undefined && now + delay > deadline) {return yield* Effect.fail(error);}
        yield* Effect.annotateCurrentSpan({ 'artifacts.read.retries': retries, 'artifacts.read.polls': polls });
        yield* Effect.sleep(delay);
      }
    });
}

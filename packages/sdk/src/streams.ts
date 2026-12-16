/**
 * Reads a stream to its end, or until it passes `cap` bytes: then it cancels
 * the stream and `bytes` is `null`, so a huge body is never buffered whole.
 * `read` is what was downloaded either way. Aborting `signal` cancels the
 * stream and rejects with its reason.
 */
export async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  cap: number,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array<ArrayBuffer> | null; read: number }> {
  const reader = stream.getReader();
  const stop = () => void reader.cancel(signal?.reason).catch(() => undefined);
  if (signal?.aborted) {
    stop();
  }
  signal?.addEventListener('abort', stop, { once: true });
  const chunks: Array<Uint8Array> = [];
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        break;
      }
      read += value.byteLength;
      if (read > cap) {
        await reader.cancel().catch(() => undefined);
        return { bytes: null, read };
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  const bytes = new Uint8Array(read);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, read };
}

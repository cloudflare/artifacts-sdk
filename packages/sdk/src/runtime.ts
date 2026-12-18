/** A Worker isolate can keep completed data, but only the originating
 * request may await its I/O. Older compatibility dates omit navigator. */
export function canSharePendingIO(): boolean {
  return globalThis.navigator?.userAgent !== 'Cloudflare-Workers' && !('WebSocketPair' in globalThis);
}

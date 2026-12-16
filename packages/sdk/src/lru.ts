/**
 * Small bounded LRU cache behind `effect/object-cache.ts`, its only user.
 * Prevents unbounded memory growth in long-lived SPAs and stateless Workers.
 *
 * Bounded by entry count, and optionally by total weight (for blobs, bytes):
 * the oldest entries go until both limits hold. A value heavier than
 * `maxWeight` on its own is not stored.
 */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly maxEntries: number;
  private readonly maxWeight: number;
  private readonly weigh: (value: V) => number;
  private totalWeight = 0;

  constructor(maxEntries: number, options: { maxWeight?: number; weigh?: (value: V) => number } = {}) {
    // 0 turns the cache off: nothing is kept, so nothing is served without a request.
    this.maxEntries = Math.max(0, maxEntries);
    this.maxWeight = options.maxWeight ?? Number.POSITIVE_INFINITY;
    this.weigh = options.weigh ?? (() => 0);
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) {return undefined;}
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.delete(key);
    const weight = this.weigh(value);
    if (this.maxEntries === 0 || this.maxWeight === 0 || weight > this.maxWeight) {
      return;
    }
    while (this.map.size > 0 && (this.map.size >= this.maxEntries || this.totalWeight + weight > this.maxWeight)) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.delete(oldest);
    }
    this.map.set(key, value);
    this.totalWeight += weight;
  }

  /** Drops every entry whose key matches. */
  deleteWhere(match: (key: K) => boolean): void {
    // Deleting the current key while iterating a Map is safe.
    for (const key of this.map.keys()) {
      if (match(key)) {
        this.delete(key);
      }
    }
  }

  /** Keys that match, oldest first, without changing which entries are recent. */
  keysWhere(match: (key: K) => boolean): Array<K> {
    return [...this.map.keys()].filter(match);
  }

  clear(): void {
    this.map.clear();
    this.totalWeight = 0;
  }

  delete(key: K): void {
    const value = this.map.get(key);
    if (value !== undefined || this.map.has(key)) {
      this.map.delete(key);
      this.totalWeight -= value === undefined ? 0 : this.weigh(value);
    }
  }
}

/**
 * Small bounded-collection helpers shared by ring buffers and LRU caches.
 * Keeping eviction in one place prevents the off-by-one / ordering drift that
 * appears when each module re-implements `push` + `shift` or `set` +
 * `keys().next()`.
 */

/** Appends and trims the oldest entries so `items.length <= max`. */
export function pushBounded<T>(items: T[], item: T, max: number): void {
  items.push(item);
  const overflow = items.length - Math.max(0, max);
  if (overflow > 0) items.splice(0, overflow);
}

/** Prepends and trims the newest tail so `items.length <= max`. */
export function unshiftBounded<T>(items: T[], item: T, max: number): void {
  items.unshift(item);
  if (items.length > Math.max(0, max)) items.length = Math.max(0, max);
}

/**
 * A `Map` capped at `maxEntries` with LRU ordering: setting an existing key
 * moves it to the newest position, and the oldest key is evicted at the cap.
 */
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(
    private readonly maxEntries: number,
    private readonly onEvict?: (key: K, value: V) => void,
  ) {
    super();
  }

  override set(key: K, value: V): this {
    // Re-insertion moves the key to the back (most-recently-used).
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    while (this.size > Math.max(0, this.maxEntries)) {
      const oldest = this.entries().next().value as [K, V] | undefined;
      if (!oldest) break;
      this.delete(oldest[0]);
      this.onEvict?.(oldest[0], oldest[1]);
    }
    return this;
  }
}

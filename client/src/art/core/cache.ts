// Size-limited cache for the generated drawings: when full, it drops the oldest quarter (the Map's insertion order;
// reading an item doesn't refresh it) instead of everything, so the whole screen isn't redrawn at once.
export class Cache<T> {
  private readonly map = new Map<string, T>();
  constructor(private readonly limit: number) {}

  get size(): number {
    return this.map.size;
  }

  get(key: string, make: () => T): T {
    let v = this.map.get(key);
    if (v === undefined) {
      if (this.map.size >= this.limit) this.evict();
      v = make();
      this.map.set(key, v);
    }
    return v;
  }

  private evict(): void {
    let n = Math.max(1, Math.ceil(this.limit / 4));
    for (const k of this.map.keys()) {
      this.map.delete(k);
      if (--n === 0) break;
    }
  }
}

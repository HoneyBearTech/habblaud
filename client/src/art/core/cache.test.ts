import { describe, expect, it } from 'vitest';
import { Cache } from './cache';

/** A cache whose items count how many times each key was drawn. */
function counted(limit: number) {
  const cache = new Cache<number>(limit);
  const draws: Record<string, number> = {};
  const get = (k: string) => cache.get(k, () => (draws[k] = (draws[k] ?? 0) + 1));
  return { cache, draws, get };
}

describe('Cache', () => {
  it('returns a cached item without drawing it again', () => {
    const { draws, get } = counted(8);
    expect(get('a')).toBe(1);
    expect(get('a')).toBe(1);
    expect(draws.a).toBe(1);
  });

  it('never grows past its limit', () => {
    for (const limit of [1, 2, 5, 8, 64]) {
      const { cache, get } = counted(limit);
      for (let i = 0; i < limit * 3; i++) {
        get(`k${i}`);
        expect(cache.size).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('rounds the quarter up when the limit does not divide by four', () => {
    const { cache, get } = counted(5);
    for (const k of 'abcdef') get(k);
    expect(cache.size).toBe(4);
  });

  it('when full, drops the quarter drawn longest ago and keeps the rest', () => {
    const { cache, draws, get } = counted(8);
    for (const k of 'abcdefgh') get(k);
    get('a'); // reading doesn't refresh: "a" is still the oldest
    get('i');
    expect(cache.size).toBe(7);
    for (const k of 'cdefghi') get(k);
    expect(Object.values(draws)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
    get('a');
    get('b');
    expect(draws.a).toBe(2);
    expect(draws.b).toBe(2);
  });

  it('with a limit of 1, each new key replaces the previous one', () => {
    const { cache, draws, get } = counted(1);
    for (const k of 'abca') {
      get(k);
      expect(cache.size).toBe(1);
    }
    expect(draws.a).toBe(2);
  });
});

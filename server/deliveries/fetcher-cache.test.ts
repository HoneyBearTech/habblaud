import { describe, expect, it } from 'vitest';
import { FileFetcher } from './fetcher';

// A small limit, so the tests don't need 80 MB of data. A file over a quarter of it (100 bytes) is not cached.
const LIMIT = 400;

/** What the cache really holds, adding up the stored buffers. */
function stored(f: FileFetcher): Map<string, number> {
  const cache = (f as unknown as { cache: Map<string, Buffer> }).cache;
  return new Map([...cache].map(([path, data]) => [path, data.length]));
}

const sum = (f: FileFetcher) => [...stored(f).values()].reduce((a, b) => a + b, 0);

/** A fetcher with the helper present: files arrive through poll → ack. */
function fetcher(): FileFetcher {
  const f = new FileFetcher({ cacheMaxBytes: LIMIT });
  f.poll();
  return f;
}

/** Requests the paths all at once, then the helper answers them in order with files of the given sizes. */
async function load(f: FileFetcher, files: Array<[path: string, size: number]>): Promise<void> {
  const pending = files.map(([path]) => f.get(path));
  const results = f.poll().map((r, i) => ({ id: r.id, ok: true, data: Buffer.alloc(files[i][1]).toString('base64') }));
  expect(results).toHaveLength(files.length);
  f.ack({ results });
  await Promise.all(pending);
}

describe('FileFetcher: cache size', () => {
  it('two overlapping reads of the same file count it once', async () => {
    const f = fetcher();
    await load(f, [
      ['/a/x.png', 80],
      ['/a/x.png', 80],
    ]);
    expect(stored(f)).toEqual(new Map([['/a/x.png', 80]]));
    expect(f.cachedBytes).toBe(80);
  });

  it('the total is always the sum of what is stored, through replacements, hits and evictions', async () => {
    const f = fetcher();
    await load(f, [
      ['/a/1.png', 90],
      ['/a/1.png', 60],
    ]);
    expect(f.cachedBytes).toBe(60);
    for (const n of [2, 3, 4, 5, 6]) {
      await load(f, [[`/a/${n}.png`, 90]]);
      await f.get(`/a/${n}.png`);
      expect(f.cachedBytes).toBe(sum(f));
      expect(f.cachedBytes).toBeLessThanOrEqual(LIMIT);
    }
    expect([...stored(f).keys()]).toEqual(['/a/3.png', '/a/4.png', '/a/5.png', '/a/6.png']);
  });

  it('a file that fits is not evicted early', async () => {
    const f = fetcher();
    await load(f, [['/a/first.png', 100]]);
    await load(f, [
      ['/a/twice.png', 100],
      ['/a/twice.png', 100],
    ]);
    await load(f, [['/a/third.png', 100]]);
    await load(f, [['/a/fourth.png', 100]]);
    expect([...stored(f).keys()]).toEqual(['/a/first.png', '/a/twice.png', '/a/third.png', '/a/fourth.png']);
    expect(f.cachedBytes).toBe(LIMIT);
  });

  it('a replacement too large to cache leaves the old copy and the total in step', async () => {
    const f = fetcher();
    await load(f, [
      ['/a/x.png', 80],
      ['/a/x.png', 101],
    ]);
    expect(stored(f)).toEqual(new Map([['/a/x.png', 80]]));
    expect(f.cachedBytes).toBe(80);
  });
});

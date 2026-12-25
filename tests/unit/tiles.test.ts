import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isCancelled } from '@/core/errors';
import { Gate, SharedWork, untilCancelled } from '@/core/shared';
import type { GeoBuilding } from '@/core/types';
import { GeoDataService } from '@/data/service';
import { BuildingLayer } from '@/map/BuildingLayer';
import type { MapWorkers } from '@/map/MapWorkers';
import { paintRelief } from '@/map/drawTile';
import { MapTiles } from '@/map/mapTiles';
import type { MapStatus, MapView, PlacedBuilding } from '@/map/types';
import { RenderingQualityManager } from '@/quality/RenderingQualityManager';
import { IndexedDBCache, MemoryCache } from '@/storage/cache';
import { closeWorldwalkDB, openWorldwalkDB } from '@/storage/db';
import { building, ORIGIN, rect } from '../helpers';

const later = <T>(value: T, ms = 5) => new Promise<T>((r) => setTimeout(() => r(value), ms));

describe('sharing downloads', () => {
  it('does the work once however many ask', async () => {
    const shared = new SharedWork<number>();
    const start = vi.fn(() => later(7));
    expect(await Promise.all([shared.run('a', start), shared.run('a', start), shared.run('a', start)])).toEqual([7, 7, 7]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('keeps going while anyone still wants it, and stops when nobody does', async () => {
    const shared = new SharedWork<number>();
    let signal!: AbortSignal;
    const start = (s: AbortSignal) => ((signal = s), later(1, 20));
    const [a, b] = [new AbortController(), new AbortController()];
    const first = shared.run('a', start, a.signal);
    const second = shared.run('a', start, b.signal);
    a.abort();
    await expect(first).rejects.toSatisfy(isCancelled);
    expect(signal.aborted).toBe(false);
    b.abort();
    await expect(second).rejects.toSatisfy(isCancelled);
    expect(signal.aborted).toBe(true);
  });

  it('cancels one wait without spoiling a lookup others use', async () => {
    const lookup = later('release', 15);
    const abort = new AbortController();
    const mine = untilCancelled(lookup, abort.signal);
    abort.abort();
    await expect(mine).rejects.toSatisfy(isCancelled);
    expect(await lookup).toBe('release');
  });

  it('lets the important jobs past the queue, never too many at once', async () => {
    const gate = new Gate(2);
    const order: string[] = [];
    let now = 0;
    let most = 0;
    const job = (name: string) => async () => {
      most = Math.max(most, ++now);
      order.push(name);
      await later(0);
      now--;
      if (name === 'fails') throw new Error('no');
    };
    await Promise.allSettled([gate.run(2, job('a')), gate.run(2, job('fails')), gate.run(2, job('water')), gate.run(1, job('road')), gate.run(0, job('building'))]);
    expect(order).toEqual(['a', 'fails', 'building', 'road', 'water']);
    expect(most).toBe(2);
  });
});

describe('caches', () => {
  beforeEach(closeWorldwalkDB);
  afterEach(() => new IndexedDBCache().clear());

  it('keeps memory within its size', async () => {
    const cache = new MemoryCache(100, 1000);
    for (let i = 0; i < 5; i++) await cache.set(`${i}`, new ArrayBuffer(400), 1000);
    expect(await cache.get('2')).toBeUndefined();
    expect(await cache.get('3')).toBeDefined();
    expect(await cache.get('4')).toBeDefined();
  });

  it('drops the oldest tiles when storage is full', async () => {
    const cache = new IndexedDBCache(1000);
    for (let i = 0; i < 6; i++) {
      await cache.set(`${i}`, new ArrayBuffer(300), 60_000);
      await later(0, 2);
    }
    expect(await cache.size()).toBeLessThanOrEqual(1000);
    const fresh = new IndexedDBCache(1000);
    expect(await fresh.get('0')).toBeUndefined();
    expect((await fresh.get<ArrayBuffer>('5'))?.byteLength).toBe(300);
  });

  it('keeps projects when the older cache layout is replaced', async () => {
    const name = 'worldwalk';
    await new Promise((done) => (indexedDB.deleteDatabase(name).onsuccess = done));
    const old = await openDB(name, 1, {
      upgrade(db) {
        db.createObjectStore('cache', { keyPath: 'key' }).createIndex('used', 'used');
        db.createObjectStore('projects', { keyPath: 'id' });
        db.createObjectStore('contributions', { keyPath: 'id' });
        db.createObjectStore('files');
      },
    });
    await old.put('projects', { id: 'mine', name: 'My house' });
    old.close();
    const db = await openWorldwalkDB();
    expect(await db.get('projects', 'mine')).toMatchObject({ name: 'My house' });
    const cache = new IndexedDBCache();
    await cache.set('k', 1, 1000);
    expect(await new IndexedDBCache().get('k')).toBe(1);
  });
});

describe('quality under load', () => {
  it('reacts within about two seconds when the map crawls', () => {
    const m = new RenderingQualityManager('balanced', () => 1.5);
    let t = 0;
    while (t < 2000) m.frame(150, (t += 150));
    expect(m.current.pixelRatio).toBeLessThan(1);
  });
  it('is not misled by a few loading hitches', () => {
    const m = new RenderingQualityManager('balanced', () => 1.5);
    let t = 0;
    for (let i = 0; i < 400; i++) m.frame(i % 12 ? 16 : 120, (t += 16));
    expect(m.current.pixelRatio).toBe(1.5);
  });
});

describe('map tiles', () => {
  const image = { close: () => undefined } as ImageBitmap;
  afterEach(() => vi.unstubAllGlobals());

  it('takes whole-Earth tiles from the app itself', async () => {
    const picture = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['x']))));
    vi.stubGlobal('createImageBitmap', async () => image);
    expect(await new MapTiles({ picture } as unknown as MapWorkers, '/tiles/').render({ z: 2, x: 1, y: 3 }, 'map')).toBe(image);
    expect(fetch).toHaveBeenCalledWith('/tiles/map/2/1/3.webp', expect.anything());
    expect(picture).not.toHaveBeenCalled();
  });

  it('draws them when the files are missing, and reports sources that fail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    const picture = vi.fn(async () => ({ image, terrain: false, streets: undefined }));
    const night = new MapTiles({ picture } as unknown as MapWorkers, '/tiles/');
    night.onHealth = vi.fn();
    expect(await night.render({ z: 2, x: 1, y: 3 }, 'map')).toBe(image);
    expect(night.onHealth).toHaveBeenCalledWith({ terrain: false, streets: true });
  });

  it('paints land, sea and light from the north-west', () => {
    const size = 8;
    const grid = 9;
    const heights = new Float32Array(grid * grid);
    for (let y = 0; y < grid; y++) for (let x = 0; x < grid; x++) heights[y * grid + x] = x < 4 ? -200 : 100 + (x < 6 ? x : 12 - x) * 30;
    const mask = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) mask[i * 4 + 3] = i % size >= 4 ? 255 : 0;
    const px = new Uint8ClampedArray(size * size * 4);
    paintRelief(px, size, { z: 12, x: 2100, y: 1400 }, heights, grid, mask);
    const at = (x: number) => [...px.slice(x * 4, x * 4 + 4)];
    expect(at(1)[2]).toBeGreaterThan(at(1)[0]); // sea is blue
    expect(at(4)[1]).toBeGreaterThan(at(6)[1]); // the slope facing west is lit
    expect(at(4)[3]).toBe(255);
  });
});

describe('buildings on the map', () => {
  const near: MapStatus = { centre: ORIGIN, metresPerPixel: 0.5, heading: 0, tilt: 0, bbox: null };
  const view = (status: MapStatus) => {
    const added: PlacedBuilding[] = [];
    const map = { kind: 'globe', element: { clientWidth: 800, clientHeight: 600 }, status: () => status, addBuildings: (_: string, l: PlacedBuilding[]) => added.push(...l), removeBuildings: () => undefined } as unknown as MapView;
    return { map, added };
  };
  const quality = { current: { profile: { name: 'low' } } } as RenderingQualityManager;
  const whole = building(rect(20, 10));
  const cut: GeoBuilding = { ...building(rect(9, 10)), partial: true };
  const provider = { id: 'overture', label: 'Test', fetchBuildings: vi.fn(async (_: unknown, o: { draft?: boolean }) => [o.draft ? cut : whole]) };
  const data = new GeoDataService({ buildings: [provider], context: [], geocoding: [], elevation: null, indoor: [] } as never);
  const terrain = { sample: async (p: unknown[]) => p.map(() => 3) };

  it('starts loading a destination before the camera gets there', async () => {
    const { map, added } = view({ ...near, centre: [0, 0], metresPerPixel: 9000 });
    const layer = new BuildingLayer(data, terrain, quality, () => undefined);
    layer.attach(map);
    layer.update();
    await later(0, 20);
    expect(added).toHaveLength(0);
    layer.update(near);
    await vi.waitFor(() => expect(added.length).toBeGreaterThan(0));
    expect(added[0].ground).toBe(3);
  });

  it('completes a cut outline before it is rebuilt', async () => {
    expect(await data.complete(cut)).toBe(whole);
  });
});

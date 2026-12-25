import { bboxesOverlap, bboxOf, lonLatToTile, tileBBox, type TileId } from '@/core/geo';
import type { BBox, LonLat } from '@/core/types';
import { RequestManager } from '@/data/http';
import { OvertureProvider } from '@/data/overture';
import { IndexedDBCache, type CacheStore } from '@/storage/cache';
import { TerrainEngine } from '@/terrain/TerrainEngine';
import { drawNightTile, type VectorSource } from './nightTile';

export interface MakerConfig {
  terrain?: string;
  overtureRelease?: string;
}

export interface Picture {
  image: ImageBitmap;
  /** Whether each source answered; undefined when it was not needed. */
  terrain?: boolean;
  streets?: boolean;
}

/** Raise when the drawing changes, so pictures kept from an older version are not shown. */
const STYLE = 1;
const GRID = 129;
const MONTH = 30 * 86_400_000;
/** Coarser vector tiles are megabytes each, so relief and coastlines have to do. */
const WATER_FROM = 11;
const ROADS_FROM = 13;
/** One zoom deeper, Overture adds every bench and lamp post: 28 times the bytes, and nothing this map draws. */
const WATER_ZOOM = 12;
const ROADS_ZOOM = 14;

type Outline = { line: LonLat[]; box: BBox };

const above = (t: TileId, zoom: number): TileId => {
  const shift = Math.max(0, t.z - zoom);
  return { z: t.z - shift, x: t.x >> shift, y: t.y >> shift };
};

/**
 * Makes everything the map surface consists of: elevation grids and night tiles. It downloads, decodes
 * and draws in one place, a worker, so none of the raw data ever passes through the page's own thread.
 */
export class TileMaker {
  private readonly terrain: TerrainEngine;
  private readonly overture: OvertureProvider;
  private readonly cache: CacheStore;
  private outlines: Promise<{ land: Outline[]; borders: Outline[] }> | null = null;

  constructor(config: MakerConfig, cache: CacheStore = new IndexedDBCache()) {
    this.cache = cache;
    this.terrain = new TerrainEngine(cache, config.terrain);
    this.overture = new OvertureProvider(new RequestManager(cache), cache, { run: () => Promise.reject(new Error('Only raw tiles are read here.')) }, config.overtureRelease);
  }

  heightmap(tile: TileId, size: number): Promise<Float32Array> {
    return this.terrain.heightmap(tile, size);
  }

  sample(points: LonLat[]): Promise<number[]> {
    return this.terrain.sample(points);
  }

  /** Fetches what a street-level view of a place will need, while the camera is still on its way there. */
  async prepare(at: LonLat): Promise<void> {
    const deep = lonLatToTile(at, ROADS_ZOOM);
    await Promise.allSettled([this.terrain.sample([at]), this.overture.rawTile('base', above(deep, WATER_ZOOM)), this.overture.rawTile('transportation', deep)]);
  }

  /** Learns where the street data lives, which takes three round trips the first tile would otherwise wait for. */
  async warm(): Promise<void> {
    await this.overture.warm(['base', 'transportation']);
  }

  private loadOutlines() {
    const box = (line: LonLat[]): Outline => ({ line, box: bboxOf(line) });
    return (this.outlines ??= import('@/assets/land.json').then((m) => {
      const d = m.default as unknown as { land: LonLat[][]; borders: LonLat[][] };
      return { land: d.land.map(box), borders: d.borders.map(box) };
    }));
  }

  async picture(tile: TileId, size: number, flip: boolean, signal?: AbortSignal): Promise<Picture> {
    // WebGL ignores UNPACK_FLIP_Y for bitmaps, so Cesium wants them already upside down.
    const options: ImageBitmapOptions = { imageOrientation: flip ? 'flipY' : 'from-image' };
    const key = `night/${STYLE}/${size}/${tile.z}/${tile.x}/${tile.y}`;
    const drawn = await this.cache.get<ArrayBuffer>(key);
    if (drawn) return { image: await createImageBitmap(new Blob([drawn]), options) };

    let streets: boolean | undefined;
    const vector = async (theme: 'base' | 'transportation', from: number, zoom: number): Promise<VectorSource | undefined> => {
      if (tile.z < from) return undefined;
      const source = above(tile, zoom);
      try {
        const data = await this.overture.rawTile(theme, source, signal);
        streets ??= true;
        return data ? { tile: source, data } : undefined;
      } catch {
        streets = false;
        return undefined;
      }
    };
    const [heights, base, roads, outlines] = await Promise.all([
      this.terrain.heightmap(tile, GRID, true).catch(() => null),
      vector('base', WATER_FROM, WATER_ZOOM),
      vector('transportation', ROADS_FROM, ROADS_ZOOM),
      this.loadOutlines(),
    ]);
    signal?.throwIfAborted();
    const box = tileBBox(tile);
    const near = (list: Outline[]) => list.filter((o) => bboxesOverlap(o.box, box)).map((o) => o.line);
    const canvas = drawNightTile({ tile, size, heights, grid: GRID, land: near(outlines.land), borders: tile.z < 13 ? near(outlines.borders) : [], base, roads });
    // Only complete pictures are worth keeping.
    if (heights && streets !== false) void this.keep(key, canvas);
    return { image: await createImageBitmap(canvas, options), terrain: heights !== null, streets };
  }

  private async keep(key: string, canvas: OffscreenCanvas): Promise<void> {
    try {
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 });
      await this.cache.set(key, await blob.arrayBuffer(), MONTH);
    } catch {
      // It will simply be drawn again.
    }
  }
}

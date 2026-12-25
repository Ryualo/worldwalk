import { bboxCentre, bboxesOverlap, bboxOf, lonLatToTile, tileBBox, type TileId } from '@/core/geo';
import type { BBox, LonLat } from '@/core/types';
import { RequestManager } from '@/data/http';
import { OvertureProvider } from '@/data/overture';
import { IndexedDBCache, type CacheStore } from '@/storage/cache';
import { TerrainEngine } from '@/terrain/TerrainEngine';
import { drawNames, drawTile, type Style, type VectorSource } from './drawTile';
import { PHOTO_FROM, photoSourceAt, WORLD } from './imagery';

/** photo-bare has no names on it, for use as a texture. */
export type TileStyle = Style | 'photo' | 'photo-bare';

export interface MakerConfig {
  terrain?: string;
  overtureRelease?: string;
}

export interface Picture {
  image: ImageBitmap;
  /** Whether each source answered; undefined when it was not needed. */
  terrain?: boolean;
  streets?: boolean;
  /** False when a national aerial photo should be here, but the satellite picture had to do. */
  sharp?: boolean;
}

/** Raise when the drawing changes, so pictures kept from an older version are not shown. */
const STYLE = 7;
const GRID = 129;
const MONTH = 30 * 86_400_000;
/** Coarser vector tiles are megabytes each, so relief and coastlines have to do. */
const WATER_FROM = 10;
const BUILDINGS_FROM = 15;
/** One zoom deeper, Overture adds every bench and lamp post: 28 times the bytes, and nothing this map draws. */
const WATER_ZOOM = 12;
/** Small parks and gardens are missing before this zoom, so views close enough to see them pay for it. */
const PARKS_FROM = 15;
const PARKS_ZOOM = 13;
const ROADS_ZOOM = 14;
const PHOTO_TIMEOUT = 15_000;

type Outline = { line: LonLat[]; box: BBox };

/** Which road tiles a wider view is drawn from, the most detailed first. See drawNetwork. */
const NETWORK: Record<number, number[]> = { 6: [6], 7: [6], 8: [7, 6], 9: [7, 6], 10: [9, 7, 6], 11: [11, 7, 6], 12: [12, 9, 7, 6], 13: [13, 9, 7, 6] };
const above = (t: TileId, zoom: number): TileId => {
  const shift = Math.max(0, t.z - zoom);
  return { z: t.z - shift, x: t.x >> shift, y: t.y >> shift };
};

/**
 * Makes everything the map surface consists of: elevation grids, drawn map tiles and photo tiles. It downloads, decodes
 * and draws in one place, a worker, so none of the raw data ever passes through the page's own thread.
 */
/**
 * A coastline that crosses the 180th meridian jumps to the other side of the world, which fills everything
 * in between the wrong way round. Continues it past 180 degrees instead, with a copy for the other edge of the map.
 */
export function unwrap(ring: LonLat[]): LonLat[][] {
  let shift = 0;
  const out = ring.map(([lon, lat], i): LonLat => {
    const step = i ? lon - ring[i - 1][0] : 0;
    if (step > 180) shift -= 360;
    else if (step < -180) shift += 360;
    return [lon + shift, lat];
  });
  // Antarctica goes all the way round, so it is closed below the edge of the map.
  if (shift) out.push([out[out.length - 1][0], -86], [out[0][0], -86]);
  const lons = out.map((p) => p[0]);
  const moved = Math.min(...lons) < -180 ? 360 : Math.max(...lons) > 180 ? -360 : 0;
  return moved ? [out, out.map(([lon, lat]): LonLat => [lon + moved, lat])] : [out];
}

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
    await this.overture.warm(['base', 'transportation', 'buildings']);
  }

  private loadOutlines() {
    const box = (line: LonLat[]): Outline => ({ line, box: bboxOf(line) });
    return (this.outlines ??= import('@/assets/land.json').then((m) => {
      const d = m.default as unknown as { land: LonLat[][]; borders: LonLat[][] };
      return { land: d.land.flatMap(unwrap).map(box), borders: d.borders.map(box) };
    }));
  }

  async picture(tile: TileId, style: TileStyle, size: number, flip: boolean, signal?: AbortSignal): Promise<Picture> {
    // WebGL ignores UNPACK_FLIP_Y for bitmaps, so Cesium wants them already upside down.
    const options: ImageBitmapOptions = { imageOrientation: flip ? 'flipY' : 'from-image' };
    const key = `tile/${style}/${STYLE}/${size}/${tile.z}/${tile.x}/${tile.y}`;
    const drawn = await this.cache.get<ArrayBuffer>(key);
    if (drawn) return { image: await createImageBitmap(new Blob([drawn]), options) };

    let streets: boolean | undefined;
    const vector = async (theme: 'base' | 'transportation' | 'buildings', from: number, zoom: number): Promise<VectorSource | undefined> => {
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
    if (style === 'photo-bare') {
      const { canvas, best } = await this.photo(tile, size, signal, false); // a blurred one is no use there
      if (best) void this.keep(key, canvas);
      return { image: await createImageBitmap(canvas, options), sharp: best };
    }
    if (style === 'photo') {
      const [photo, base, roads] = await Promise.all([this.photo(tile, size, signal), vector('base', ROADS_ZOOM, WATER_ZOOM), vector('transportation', ROADS_ZOOM, ROADS_ZOOM)]);
      signal?.throwIfAborted();
      drawNames(photo.canvas.getContext('2d')!, { style, tile, size, base, roads });
      if (photo.best && streets !== false) void this.keep(key, photo.canvas);
      return { image: await createImageBitmap(photo.canvas, options), streets, sharp: photo.best };
    }
    const [heights, base, roads, network, buildings, outlines] = await Promise.all([
      this.terrain.heightmap(tile, GRID, true).catch(() => null),
      vector('base', WATER_FROM, style === 'map' && tile.z >= PARKS_FROM ? PARKS_ZOOM : WATER_ZOOM),
      vector('transportation', ROADS_ZOOM, ROADS_ZOOM),
      Promise.all((NETWORK[tile.z] ?? []).map((zoom) => vector('transportation', 0, zoom))),
      style === 'map' ? vector('buildings', BUILDINGS_FROM, ROADS_ZOOM) : undefined,
      this.loadOutlines(),
    ]);
    signal?.throwIfAborted();
    const box = tileBBox(tile);
    const near = (list: Outline[]) => list.filter((o) => bboxesOverlap(o.box, box)).map((o) => o.line);
    const canvas = drawTile({ style, tile, size, heights, grid: GRID, land: near(outlines.land), borders: tile.z < 13 ? near(outlines.borders) : [], base, roads, buildings, network: network.filter((n) => n !== undefined) });
    // Only complete pictures are worth keeping.
    if (heights && streets !== false) void this.keep(key, canvas);
    return { image: await createImageBitmap(canvas, options), terrain: heights !== null, streets };
  }

  /** The best open picture of a tile: a national aerial photo where one exists, else the world's satellite picture. */
  private async photo(tile: TileId, size: number, signal?: AbortSignal, fallback = true): Promise<{ canvas: OffscreenCanvas; best: boolean }> {
    const own = tile.z >= PHOTO_FROM ? photoSourceAt(bboxCentre(tileBBox(tile))) : null;
    if (own) {
      try {
        return { canvas: await this.mosaic(own, tile, size, signal), best: true };
      } catch (error) {
        if (signal?.aborted || !fallback) throw error;
      }
    }
    return { canvas: await this.mosaic(WORLD, tile, size, signal), best: !own };
  }

  /** Photo servers offer 256-pixel tiles: four of the next zoom make one sharp tile here. */
  private async mosaic(source: { url: (t: TileId) => string; maxZoom: number }, tile: TileId, size: number, signal?: AbortSignal): Promise<OffscreenCanvas> {
    const canvas = new OffscreenCanvas(size, size);
    const g = canvas.getContext('2d')!;
    const get = async (t: TileId) => {
      const timeout = AbortSignal.timeout(PHOTO_TIMEOUT);
      const response = await fetch(source.url(t), { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return createImageBitmap(await response.blob());
    };
    if (tile.z >= source.maxZoom) {
      const parent = above(tile, source.maxZoom);
      const k = 2 ** (tile.z - parent.z);
      const image = await get(parent);
      const w = image.width / k;
      g.drawImage(image, (tile.x - parent.x * k) * w, (tile.y - parent.y * k) * w, w, w, 0, 0, size, size);
      image.close();
      return canvas;
    }
    const half = size / 2;
    await Promise.all([0, 1, 2, 3].map(async (i) => {
      const image = await get({ z: tile.z + 1, x: tile.x * 2 + (i % 2), y: tile.y * 2 + (i >> 1) });
      g.drawImage(image, (i % 2) * half, (i >> 1) * half, half, half);
      image.close();
    }));
    return canvas;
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

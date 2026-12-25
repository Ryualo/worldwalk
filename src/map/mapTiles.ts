import type { TileId } from '@/core/geo';
import type { MapWorkers } from './MapWorkers';
import type { Picture, TileStyle } from './tileMaker';

/** Whole-Earth tiles ship with the app (npm run data:tiles), so the first view needs no server and no drawing. */
export const BAKED_ZOOM = 4;

/** The app's own tiles: maps drawn from open elevation and Overture data, which need no map server, and open photos. */
export class MapTiles {
  static readonly maxZoom = 18;
  static readonly size = 512;
  /** Told whenever terrain or street data starts or stops answering. */
  onHealth: (state: { terrain: boolean; streets: boolean }) => void = () => undefined;
  private health = { terrain: true, streets: true };

  constructor(private readonly workers: MapWorkers, private readonly baked: string) {}

  private report(key: 'terrain' | 'streets', ok: boolean | undefined): void {
    if (ok === undefined || this.health[key] === ok) return;
    this.health = { ...this.health, [key]: ok };
    this.onHealth(this.health);
  }

  /** `flip` turns the picture upside down, which is how Cesium wants bitmaps. */
  async render(tile: TileId, style: TileStyle, signal?: AbortSignal, flip = false): Promise<ImageBitmap> {
    if (tile.z <= BAKED_ZOOM && (style === 'map' || style === 'night')) {
      try {
        const response = await fetch(`${this.baked}${style}/${tile.z}/${tile.x}/${tile.y}.webp`, { signal });
        if (response.ok) return await createImageBitmap(await response.blob(), { imageOrientation: flip ? 'flipY' : 'from-image' });
      } catch {
        signal?.throwIfAborted();
      }
    }
    return (await this.picture(tile, style, signal, flip)).image;
  }

  /** Like render, and also tells which sources answered. */
  async picture(tile: TileId, style: TileStyle, signal?: AbortSignal, flip = false): Promise<Picture> {
    const picture = await this.workers.picture(tile, style, MapTiles.size, flip, signal);
    this.report('terrain', picture.terrain);
    this.report('streets', picture.streets);
    return picture;
  }
}

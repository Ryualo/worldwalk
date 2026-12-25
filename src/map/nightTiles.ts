import type { TileId } from '@/core/geo';
import type { MapWorkers } from './MapWorkers';

/** Whole-Earth tiles ship with the app (npm run data:night), so the first view needs no server and no drawing. */
export const BAKED_ZOOM = 4;

/** The app's own base map, drawn from open elevation and Overture data. Works without any map server. */
export class NightTiles {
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
  async render(tile: TileId, signal?: AbortSignal, flip = false): Promise<ImageBitmap> {
    if (tile.z <= BAKED_ZOOM) {
      try {
        const response = await fetch(`${this.baked}${tile.z}/${tile.x}/${tile.y}.webp`, { signal });
        if (response.ok) return await createImageBitmap(await response.blob(), { imageOrientation: flip ? 'flipY' : 'from-image' });
      } catch {
        signal?.throwIfAborted();
      }
    }
    const { image, terrain, streets } = await this.workers.picture(tile, NightTiles.size, flip, signal);
    this.report('terrain', terrain);
    this.report('streets', streets);
    return image;
  }
}

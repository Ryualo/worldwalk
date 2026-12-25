import { cancelled, throwIfAborted } from '@/core/errors';
import { lonLatToTile, type TileId } from '@/core/geo';
import type { LonLat } from '@/core/types';
import type { ElevationProvider, FetchOptions } from '@/data/providers';
import type { MakerConfig, Picture, TileMaker, TileStyle } from './tileMaker';

type Order =
  | { do: 'heightmap'; tile: TileId; size: number }
  | { do: 'picture'; tile: TileId; style: TileStyle; size: number; flip: boolean }
  | { do: 'sample'; points: LonLat[] }
  | { do: 'prepare'; at: LonLat };
export type MapRequest = { do: 'start'; config: MakerConfig } | { do: 'cancel'; id: number } | (Order & { id: number });
export interface MapReply {
  id: number;
  value?: unknown;
  error?: string;
}

/** Tiles below the same one at this zoom go to the same worker, because they share their source data. */
const HOME = 13;

interface Job {
  order: Order;
  resolve: (v: never) => void;
  reject: (e: unknown) => void;
}

/** The page's side of the map workers. Where workers don't start, the same code runs in the page. */
export class MapWorkers implements ElevationProvider {
  readonly id = 'terrarium';
  readonly label = 'AWS Terrain Tiles';
  readonly attribution = 'Terrain Tiles: Mapzen, SRTM, GMTED2010, ETOPO1 and others';
  readonly license = 'Mixed open licences';

  private readonly workers: Worker[] = [];
  private inline: Promise<TileMaker> | null = null;
  private readonly jobs = new Map<number, Job>();
  private nextId = 1;

  constructor(private readonly config: MakerConfig, count: number) {
    if (typeof Worker === 'undefined') return;
    for (let i = 0; i < count; i++) {
      const w = new Worker(new URL('../workers/map.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }: MessageEvent<MapReply>) => {
        const job = this.jobs.get(data.id);
        this.jobs.delete(data.id);
        if (!job) return (data.value as Picture | undefined)?.image?.close?.(); // cancelled meanwhile
        if (data.error !== undefined) job.reject(new Error(data.error));
        else job.resolve(data.value as never);
      };
      w.onerror = () => this.giveUp();
      w.postMessage({ do: 'start', config } satisfies MapRequest);
      this.workers.push(w);
    }
  }

  private giveUp(): void {
    for (const w of this.workers.splice(0)) w.terminate();
    const stranded = [...this.jobs.values()];
    this.jobs.clear();
    for (const j of stranded) this.here(j.order).then(j.resolve as (v: unknown) => void, j.reject);
  }

  private async here(o: Order, signal?: AbortSignal): Promise<unknown> {
    this.inline ??= import('./tileMaker').then((m) => new m.TileMaker(this.config));
    const maker = await this.inline;
    throwIfAborted(signal);
    if (o.do === 'heightmap') return maker.heightmap(o.tile, o.size);
    if (o.do === 'picture') return maker.picture(o.tile, o.style, o.size, o.flip, signal);
    return o.do === 'sample' ? maker.sample(o.points) : maker.prepare(o.at);
  }

  private run<T>(order: Order, near: TileId, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelled());
    if (!this.workers.length) return this.here(order, signal) as Promise<T>;
    const shift = near.z >= HOME ? near.z - HOME : 1;
    const worker = this.workers[((near.x >> shift) + (near.y >> shift)) % this.workers.length];
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const stop = () => {
        if (!this.jobs.delete(id)) return;
        worker.postMessage({ do: 'cancel', id } satisfies MapRequest);
        reject(cancelled());
      };
      const free = () => signal?.removeEventListener('abort', stop);
      signal?.addEventListener('abort', stop, { once: true });
      this.jobs.set(id, { order, resolve: (v) => (free(), resolve(v)), reject: (e) => (free(), reject(e)) });
      worker.postMessage({ ...order, id } satisfies MapRequest);
    });
  }

  heightmap(tile: TileId, size: number): Promise<Float32Array> {
    return this.run({ do: 'heightmap', tile, size }, tile);
  }

  picture(tile: TileId, style: TileStyle, size: number, flip: boolean, signal?: AbortSignal): Promise<Picture> {
    return this.run({ do: 'picture', tile, style, size, flip }, tile, signal);
  }

  /** Fetches what a view of this place will need, ahead of arriving there. */
  prepare(at: LonLat): Promise<void> {
    return this.run({ do: 'prepare', at }, lonLatToTile(at, HOME));
  }

  sample(points: LonLat[], { signal }: FetchOptions = {}): Promise<number[]> {
    if (!points.length) return Promise.resolve([]);
    return this.run({ do: 'sample', points }, lonLatToTile(points[0], HOME), signal);
  }
}

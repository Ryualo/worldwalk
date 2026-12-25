import { PMTiles, type RangeResponse, type Source } from 'pmtiles';
import { WorldwalkError, isCancelled, throwIfAborted } from '@/core/errors';
import { bboxOf, bboxesOverlap, bboxSize, tilesCovering, type TileId } from '@/core/geo';
import { Gate, SharedWork, untilCancelled } from '@/core/shared';
import { emptyContext, type AreaContext, type BBox, type GeoBuilding } from '@/core/types';
import type { WorkerPool } from '@/core/workerPool';
import type { CacheStore } from '@/storage/cache';
import { httpError, networkError, type RequestManager } from './http';
import type { BuildingDataProvider, ContextProvider, FetchOptions } from './providers';
import { mergeTiles, type DecodedBuilding } from './tiles';

const DAY = 86_400_000;
const BUCKET = 'https://overturemaps-extras-us-west-2.s3.amazonaws.com';
/** Finest zoom worth using. Themes differ (base stops at 13), so each archive's own limit applies too. */
const ZOOM = 14;
type Theme = 'buildings' | 'transportation' | 'base';

/**
 * Browsers open six connections per server, shared by the page and its workers. The two map workers
 * keep to two each, so buildings, which the page itself asks for, always find one free.
 */
const GATE = new Gate(typeof document === 'undefined' ? 2 : 4);
/** What the visitor waits for comes first. */
const ORDER: Record<Theme, number> = { buildings: 0, transportation: 1, base: 2 };

/** Reads byte ranges of a PMTiles archive, turning failures into typed errors. */
class RangeSource implements Source {
  constructor(private readonly url: string, private readonly order: number) {}
  getKey = () => this.url;
  getBytes(offset: number, length: number, signal?: AbortSignal): Promise<RangeResponse> {
    return GATE.run(this.order, () => (throwIfAborted(signal), this.read(offset, length, signal)));
  }
  private async read(offset: number, length: number, signal?: AbortSignal): Promise<RangeResponse> {
    const timeout = AbortSignal.timeout(30000);
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(this.url, {
          headers: { Range: `bytes=${offset}-${offset + length - 1}` },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (response.status === 403 || response.status === 404) {
          throw new WorldwalkError('unavailable', 'This Overture Maps release is no longer online.', `HTTP ${response.status}`);
        }
        if (response.status !== 206) throw response.ok ? new WorldwalkError('bad-response', 'Overture Maps ignored the range request.') : httpError(response, 'Overture Maps');
        return { data: await response.arrayBuffer(), etag: response.headers.get('etag') ?? undefined };
      } catch (error) {
        if (error instanceof WorldwalkError) throw error;
        if (signal?.aborted) throw error;
        if (timeout.aborted) throw new WorldwalkError('timeout', 'Overture Maps took too long to answer.');
        if (attempt >= 1) throw networkError('Overture Maps', error);
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  }
}

/**
 * Global buildings, streets, water and trees from the Overture Maps Foundation's
 * public vector tiles. No key, no quota; one range request per ~2 km tile.
 */
export class OvertureProvider implements BuildingDataProvider, ContextProvider {
  readonly id = 'overture';
  readonly label = 'Overture Maps';
  readonly attribution = '© OpenStreetMap contributors, Overture Maps Foundation';
  readonly license = 'ODbL-1.0';
  readonly maxAreaM2 = 9_000_000;

  private releasePromise: Promise<string> | null = null;
  private readonly archives = new Map<string, PMTiles>();
  private readonly decoded = new Map<string, Promise<unknown>>();
  private readonly fetching = new SharedWork<ArrayBuffer | null>();

  constructor(
    private readonly http: RequestManager,
    private readonly cache: CacheStore,
    private readonly pool: Pick<WorkerPool, 'run'>,
    private readonly fixedRelease?: string,
  ) {}

  /** Overture keeps only recent releases online, so the newest is looked up, not hardcoded. */
  private release(signal?: AbortSignal): Promise<string> {
    if (this.fixedRelease) return Promise.resolve(this.fixedRelease);
    this.releasePromise ??= this.http
      .text(`${BUCKET}/?list-type=2&delimiter=/&prefix=tiles/`, { service: 'Overture Maps', cacheMs: DAY })
      .then((xml) => {
        const found = [...xml.matchAll(/<Prefix>tiles\/(\d{4}-\d{2}-\d{2}\.\d+)\/<\/Prefix>/g)].map((m) => m[1]).sort();
        if (!found.length) throw new WorldwalkError('bad-response', 'No Overture Maps release is listed right now.');
        return found[found.length - 1];
      })
      .catch((error) => {
        this.releasePromise = null;
        throw error;
      });
    return untilCancelled(this.releasePromise, signal);
  }

  private async archive(theme: Theme, signal?: AbortSignal): Promise<PMTiles> {
    const release = await this.release(signal);
    let archive = this.archives.get(theme);
    if (!archive) {
      archive = new PMTiles(new RangeSource(`${BUCKET}/tiles/${release}/${theme}.pmtiles`, ORDER[theme]));
      this.archives.set(theme, archive);
    }
    return archive;
  }

  private async zoom(theme: Theme, signal?: AbortSignal): Promise<number> {
    const key = `overture/${await this.release(signal)}/${theme}/zoom`;
    const known = await this.cache.get<number>(key);
    if (known) return known;
    const zoom = Math.min(ZOOM, (await untilCancelled((await this.archive(theme, signal)).getHeader(), signal)).maxZoom);
    await this.cache.set(key, zoom, 30 * DAY);
    return zoom;
  }

  /** Undecoded tile, cached; also feeds the base map. Callers that want the same tile share one download. */
  async rawTile(theme: Theme, tile: TileId, signal?: AbortSignal): Promise<ArrayBuffer | null> {
    const release = await this.release(signal);
    const key = `overture/${release}/${theme}/${tile.z}/${tile.x}/${tile.y}`;
    return this.fetching.run(key, async (shared) => {
      const hit = await this.cache.get<ArrayBuffer>(key);
      if (hit) return hit.byteLength ? hit : null;
      const fetchTile = async () => {
        const archive = await this.archive(theme, shared);
        try {
          const found = await archive.getZxy(tile.z, tile.x, tile.y, shared);
          const data = found?.data ?? new ArrayBuffer(0);
          // Whoever waits for the lock below looks here next.
          await this.cache.set(key, data, 30 * DAY);
          return data.byteLength ? data : null;
        } catch (error) {
          if (!isCancelled(error) && !shared.aborted) this.archives.delete(theme); // don't keep a half-read directory
          throw error;
        }
      };
      const locks = (globalThis.navigator as Navigator | undefined)?.locks;
      if (!locks) return fetchTile();
      // Several map workers often need the same large tile at once: one downloads it, the others read its copy.
      return locks.request(key, { signal: shared }, async () => {
        const made = await this.cache.get<ArrayBuffer>(key);
        return made ? (made.byteLength ? made : null) : fetchTile();
      });
    }, signal);
  }

  /** Looks up the current release and archive index ahead of time, so the first real request is the data itself. */
  async warm(themes: Theme[]): Promise<void> {
    await Promise.all(themes.map((t) => this.zoom(t)));
  }

  /** Decoded tiles stay in memory briefly: panning and re-selecting hit the same ones. */
  private decodedTile<T>(theme: Theme, tile: TileId, decode: (data: ArrayBuffer) => Promise<T>, empty: T, signal?: AbortSignal): Promise<T> {
    const key = `${theme}/${tile.z}/${tile.x}/${tile.y}`;
    const existing = this.decoded.get(key) as Promise<T> | undefined;
    if (existing) {
      this.decoded.delete(key);
      this.decoded.set(key, existing);
      return existing.catch((error) => {
        // Someone else's cancellation is not ours.
        if (isCancelled(error) && !signal?.aborted) return this.decodedTile(theme, tile, decode, empty, signal);
        throw error;
      });
    }
    const promise = this.rawTile(theme, tile, signal).then((data) => (data ? decode(data) : empty));
    this.decoded.set(key, promise);
    promise.catch(() => this.decoded.delete(key));
    while (this.decoded.size > 24) this.decoded.delete(this.decoded.keys().next().value!);
    return promise;
  }

  private buildingTile(tile: TileId, signal?: AbortSignal): Promise<DecodedBuilding[]> {
    const at = new Date().toISOString();
    return this.decodedTile('buildings', tile, (data) => this.pool.run('decodeBuildingTile', [data, tile, at], { signal }), [], signal);
  }

  async fetchBuildings(bbox: BBox, { signal, onProgress, draft }: FetchOptions): Promise<GeoBuilding[]> {
    if (bboxSize(bbox).areaM2 > this.maxAreaM2) throw new WorldwalkError('too-large', 'That area is too large. Draw a smaller one.');
    const zoom = await this.zoom('buildings', signal);
    // A box that ends exactly on a tile edge must not pull in the tile beyond it.
    const [w, s, e, n] = bbox;
    const [dx, dy] = [(e - w) * 1e-4, (n - s) * 1e-4];
    const tiles = new Map(tilesCovering([w + dx, s + dy, e - dx, n - dy], zoom).map((t) => [`${t.x}/${t.y}`, t]));
    const loaded: DecodedBuilding[][] = [];
    const load = async (list: TileId[], label: string) => {
      let done = 0;
      const results = await Promise.all(
        list.map(async (t) => {
          const r = await this.buildingTile(t, signal);
          onProgress?.(label, ++done / list.length);
          return r;
        }),
      );
      loaded.push(...results);
      return results.flat();
    };
    onProgress?.('Reading building tiles', 0);
    const first = (await load([...tiles.values()], 'Reading building tiles')).filter((b) => bboxesOverlap(bboxOf(b.footprint.outer), bbox));

    if (draft) return first.map(({ cut, ...b }) => (cut.length ? { ...b, partial: true } : b));

    // Outlines cut by a tile edge need the neighbour to be whole again.
    const extra = new Map<string, TileId>();
    for (const b of first) {
      if (!b.cut.length) continue;
      for (const home of tiles.values()) {
        const hb = bboxOf(b.footprint.outer);
        if (!tilesCovering(hb, zoom).some((t) => t.x === home.x && t.y === home.y)) continue;
        for (const [dx, dy] of b.cut) {
          const key = `${home.x + dx}/${home.y + dy}`;
          if (!tiles.has(key)) extra.set(key, { z: zoom, x: home.x + dx, y: home.y + dy });
        }
      }
    }
    if (extra.size) await load([...extra.values()], 'Completing edge buildings');
    const wanted = new Set(first.map((b) => b.id));
    return mergeTiles(loaded.map((t) => t.filter((b) => wanted.has(b.id))));
  }

  async fetchContext(bbox: BBox, { signal, onProgress }: FetchOptions): Promise<AreaContext> {
    const out = emptyContext();
    onProgress?.('Reading streets, water and trees');
    const [roadZoom, baseZoom] = await Promise.all([this.zoom('transportation', signal), this.zoom('base', signal)]);
    await Promise.all([
      ...tilesCovering(bbox, roadZoom).map(async (tile) => {
        const roads = await this.decodedTile('transportation', tile, (d) => this.pool.run('decodeRoadTile', [d, tile], { signal }), [], signal);
        out.roads.push(...roads.filter((r) => bboxesOverlap(bboxOf(r.line), bbox)));
      }),
      ...tilesCovering(bbox, baseZoom).map(async (tile) => {
        const base = await this.decodedTile('base', tile, (d) => this.pool.run('decodeBaseTile', [d, tile], { signal }), { water: [], green: [], trees: [] }, signal);
        out.water.push(...base.water.filter((p) => bboxesOverlap(bboxOf(p.outer), bbox)));
        out.green.push(...base.green.filter((p) => bboxesOverlap(bboxOf(p.outer), bbox)));
        out.trees.push(...base.trees.filter(([x, y]) => x >= bbox[0] && x <= bbox[2] && y >= bbox[1] && y <= bbox[3]));
      }),
    ]);
    return out;
  }
}

import { WorkerPool } from '@/core/workerPool';
import { NominatimProvider, OfflineGazetteer, PhotonProvider, type Gazetteer } from '@/data/geocoding';
import { RequestManager } from '@/data/http';
import { DEFAULT_OVERPASS, OverpassProvider } from '@/data/overpass';
import { OvertureProvider } from '@/data/overture';
import { GeoDataService } from '@/data/service';
import { MapWorkers } from '@/map/MapWorkers';
import { NightTiles } from '@/map/nightTiles';
import { IndexedDBCache } from '@/storage/cache';

/** Optional deployment settings. Everything works without any of them. */
export interface Config {
  overpass: string[];
  photon?: string;
  nominatim?: string;
  terrain?: string;
  overtureRelease?: string;
  ionToken: string;
}

export function readConfig(env: Record<string, string | undefined> = import.meta.env as never): Config {
  const text = (k: string) => env[k]?.trim() || undefined;
  return {
    overpass: text('VITE_OVERPASS_URLS')?.split(',').map((s) => s.trim()).filter(Boolean) ?? DEFAULT_OVERPASS,
    photon: text('VITE_PHOTON_URL'), nominatim: text('VITE_NOMINATIM_URL'), terrain: text('VITE_TERRARIUM_URL'), overtureRelease: text('VITE_OVERTURE_RELEASE'), ionToken: text('VITE_CESIUM_ION_TOKEN') ?? '',
  };
}

export const loadGazetteer = (): Promise<Gazetteer> => import('@/assets/gazetteer.json').then((m) => m.default as unknown as Gazetteer);

export function createServices(config: Config) {
  const cache = new IndexedDBCache();
  const pool = new WorkerPool(2);
  // The public services ask for at most about one request a second.
  const http = new RequestManager(cache, undefined, { 'nominatim.openstreetmap.org': 1100, 'overpass-api.de': 1000, 'photon.komoot.io': 250 });
  const overture = new OvertureProvider(http, cache, pool, config.overtureRelease);
  const overpass = new OverpassProvider(http, config.overpass);
  // Two keep pictures coming while one waits for a slow download; a phone's four small cores need the rest.
  const terrain = new MapWorkers({ terrain: config.terrain, overtureRelease: config.overtureRelease }, (navigator.hardwareConcurrency || 4) >= 4 ? 2 : 1);
  const data = new GeoDataService({
    buildings: [overture, overpass],
    context: [overture],
    geocoding: [new PhotonProvider(http, config.photon), new NominatimProvider(http, config.nominatim), new OfflineGazetteer(loadGazetteer)],
    elevation: terrain,
    indoor: [overpass],
  });
  const night = new NightTiles(terrain, new URL(`${import.meta.env.BASE_URL}night/`, document.baseURI).href);
  return { cache, pool, http, terrain, data, night, overture };
}

export type Services = ReturnType<typeof createServices>;

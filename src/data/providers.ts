import type { AreaContext, BBox, GeoBuilding, GeoPolygon, LonLat } from '@/core/types';

export interface FetchOptions {
  signal?: AbortSignal;
  /** fraction is 0..1, or undefined when the total is unknown. */
  onProgress?: (message: string, fraction?: number) => void;
  /** Good enough to draw from afar: outlines may be cut at tile edges and are then marked partial. Much faster. */
  draft?: boolean;
}

interface ProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly attribution: string;
  readonly license: string;
}

/** Implement this and register it with GeoDataService to add a building source. */
export interface BuildingDataProvider extends ProviderInfo {
  readonly maxAreaM2: number;
  fetchBuildings(bbox: BBox, options: FetchOptions): Promise<GeoBuilding[]>;
}

/** Knows more about buildings in one country than the worldwide sources do. */
export interface BuildingDetailProvider extends ProviderInfo {
  covers(bbox: BBox): boolean;
  /** Fetches what it knows about a place, and returns a function that adds it to buildings found there. */
  fetchDetails(bbox: BBox, options: FetchOptions): Promise<(buildings: GeoBuilding[]) => GeoBuilding[]>;
}

export interface ContextProvider extends ProviderInfo {
  fetchContext(bbox: BBox, options: FetchOptions): Promise<AreaContext>;
}

export interface ElevationProvider extends ProviderInfo {
  /** Ground elevation in metres above mean sea level, one per input point. */
  sample(points: LonLat[], options: FetchOptions): Promise<number[]>;
}

export interface PlaceResult {
  id: string;
  name: string;
  detail: string;
  kind: string;
  position: LonLat;
  bbox?: BBox;
  source: string;
}

export interface GeocodingProvider extends ProviderInfo {
  /** Whether the service allows search-as-you-type. */
  readonly autocomplete: boolean;
  search(query: string, options: FetchOptions & { near?: LonLat }): Promise<PlaceResult[]>;
}

export interface IndoorArea {
  id: string;
  level: number;
  kind: 'room' | 'corridor' | 'area' | 'wall' | 'stairs' | 'elevator';
  name?: string;
  polygon: GeoPolygon;
}

export interface IndoorMap {
  areas: IndoorArea[];
  doors: { position: LonLat; level: number }[];
  source: string;
  attribution: string;
}

export interface IndoorDataProvider extends ProviderInfo {
  fetchIndoor(building: GeoBuilding, options: FetchOptions): Promise<IndoorMap | null>;
}

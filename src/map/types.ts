import type { BBox, GeoBuilding, LonLat } from '@/core/types';
import { photoSourceAt, WORLD } from './imagery';
import type { TileStyle } from './tileMaker';

export type MapKind = 'globe' | 'flat' | 'basic';

const OPEN = 'Terrain Tiles (Mapzen, SRTM, GMTED2010, ETOPO1) · © OpenStreetMap contributors, Overture Maps Foundation';

export interface Basemap {
  label: string;
  detail: string;
  attribution: string;
  /** Tiles made by the app itself, in this style. */
  own?: TileStyle;
  external?: { url: string; maxZoom: number };
  /** Works only on the globe, and only with the visitor's own key. */
  key?: 'google' | 'ion';
}
export const BASEMAPS = {
  map: { label: 'Map', detail: 'Streets, names, parks and water, drawn here from open data', attribution: OPEN, own: 'map' },
  satellite: { label: 'Aerial photos', detail: 'Sharp in the US, France, the Netherlands, Switzerland, Austria and Japan; 10 m satellite pictures elsewhere', attribution: WORLD.attribution, own: 'photo' },
  photoreal: { label: 'Photoreal 3D', detail: 'Real photographed buildings by Google, with your own key', attribution: 'Google Photorealistic 3D Tiles', key: 'google' },
  night: { label: 'Night relief', detail: 'Dark, with hills and contour lines', attribution: OPEN, own: 'night' },
  bluemarble: { label: 'Blue Marble', detail: 'NASA GIBS, for whole-Earth views', attribution: 'NASA EOSDIS GIBS, Blue Marble', external: { url: 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg', maxZoom: 8 } },
  streets: { label: 'OpenStreetMap', detail: 'The standard OpenStreetMap map', attribution: '© OpenStreetMap contributors', external: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', maxZoom: 19 } },
  ion: { label: 'Cesium World Imagery', detail: 'Needs your own Cesium ion token', attribution: 'Cesium ion and its imagery suppliers', key: 'ion' },
} as const satisfies Record<string, Basemap>;
export type BasemapId = keyof typeof BASEMAPS;
export const basemap = (id: BasemapId): Basemap => BASEMAPS[id];

/** Buildings on the map: recorded height, estimated height. Dark ones only suit the dark map. */
export const buildingColours = (id: BasemapId): { known: string; guessed: string; opacity: number } => ({
  ...(id === 'night' ? { known: '#cfc6b4', guessed: '#8d8a80' } : { known: '#dccdb0', guessed: '#c3beb4' }),
  // On a photo the real roofs should stay visible through them.
  opacity: id === 'satellite' ? 0.35 : 1,
});

/** Who to credit for what is on screen, which for photos depends on the place. */
export function creditFor(id: BasemapId, at: LonLat, metresPerPixel: number): string {
  const photo = id === 'satellite' && metresPerPixel < 40 ? photoSourceAt(at) : null;
  return photo ? `${photo.attribution} · Names © OpenStreetMap contributors, Overture Maps Foundation` : BASEMAPS[id].attribution;
}

export interface MapStatus {
  centre: LonLat;
  /** Ground metres per CSS pixel at the centre of the view. */
  metresPerPixel: number;
  /** Compass heading the view faces, degrees. */
  heading: number;
  /** 0 looks straight down, 90 at the horizon. */
  tilt: number;
  /** Visible area, or null when most of the globe is in view. */
  bbox: BBox | null;
}

export interface PlacedBuilding {
  building: GeoBuilding;
  /** Ground elevation under it, metres. */
  ground: number;
  height: number;
  base: number;
  /** Whether the height is recorded or guessed; guessed ones are drawn differently. */
  known: boolean;
}

export interface MapEvents {
  /** The picture moved. Overlays re-project on this. */
  onRender: () => void;
  /** Movement has stopped. */
  onSettled: () => void;
  onClick: (at: LonLat, buildingId: string | null) => void;
  onHover: (at: LonLat | null) => void;
  /** Tiles of the chosen base map stopped (or resumed) loading. */
  onBasemapHealth: (ok: boolean) => void;
  onContextLost: (lost: boolean) => void;
}

/** What the app needs from a map, whichever engine draws it. */
export interface MapView {
  readonly kind: MapKind;
  readonly element: HTMLElement;
  status(): MapStatus;
  flyTo(target: { position: LonLat; bbox?: BBox; radius?: number }, instant?: boolean): void;
  zoomBy(factor: number): void;
  resetNorth(): void;
  /** Screen position in CSS pixels, or null behind the horizon. */
  project(p: LonLat): [number, number] | null;
  unproject(x: number, y: number): LonLat | null;
  setBasemap(id: BasemapId): void;
  setTerrain(on: boolean): void;
  addBuildings(key: string, list: PlacedBuilding[]): void;
  removeBuildings(key: string): void;
  select(id: string | null): void;
  /** Off while a rectangle is being drawn. */
  setInteractive(on: boolean): void;
  setPaused(paused: boolean): void;
  dispose(): void;
}

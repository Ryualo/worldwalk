import areas from '@/assets/imagery-areas.json';
import type { TileId } from '@/core/geo';
import type { LonLat } from '@/core/types';

/** Aerial photos a country publishes under an open licence, as Web Mercator tiles without a key. */
export interface PhotoSource {
  id: keyof typeof areas;
  attribution: string;
  maxZoom: number;
  url: (t: TileId) => string;
}

export const PHOTOS: PhotoSource[] = [
  { id: 'nl', attribution: 'Aerial photo © Beeldmateriaal.nl / PDOK, CC BY 4.0', maxZoom: 20, url: (t) => `https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/${t.z}/${t.x}/${t.y}.jpeg` },
  { id: 'ch', attribution: 'Aerial photo © swisstopo', maxZoom: 20, url: (t) => `https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/${t.z}/${t.x}/${t.y}.jpeg` },
  { id: 'at', attribution: 'Aerial photo: basemap.at, CC BY 4.0', maxZoom: 19, url: (t) => `https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/${t.z}/${t.y}/${t.x}.jpeg` },
  {
    id: 'fr', attribution: 'Aerial photo © IGN France, Licence Ouverte 2.0', maxZoom: 19,
    url: (t) => `https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX=${t.z}&TILEROW=${t.y}&TILECOL=${t.x}`,
  },
  { id: 'jp', attribution: 'Aerial photo: Geospatial Information Authority of Japan', maxZoom: 18, url: (t) => `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${t.z}/${t.x}/${t.y}.jpg` },
  { id: 'us', attribution: 'Aerial photo: USGS The National Map', maxZoom: 16, url: (t) => `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${t.z}/${t.y}/${t.x}` },
];

/** Satellite pictures for everywhere else, and for views too wide for aerial photos. */
export const WORLD: Omit<PhotoSource, 'id'> = {
  attribution: 'Sentinel-2 cloudless by EOX (contains modified Copernicus Sentinel data 2016), CC BY 4.0', maxZoom: 14,
  url: (t) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/${t.z}/${t.y}/${t.x}.jpg`,
};
/** Aerial photos take over from this zoom on. */
export const PHOTO_FROM = 12;

function inside(ring: number[][], [x, y]: LonLat): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/** The outlines are coarse enough to cut off harbours and small islands, so up to this many degrees outside counts too. */
const COAST = 0.05;

function near(ring: number[][], [x, y]: LonLat): boolean {
  const squeeze = Math.cos((y * Math.PI) / 180);
  return ring.some(([bx, by], i) => {
    if (!i) return false;
    const [ax, ay] = ring[i - 1];
    const [ex, ey] = [(bx - ax) * squeeze, by - ay];
    const [px, py] = [(x - ax) * squeeze, y - ay];
    const t = Math.max(0, Math.min(1, (px * ex + py * ey) / (ex * ex + ey * ey || 1)));
    return Math.hypot(px - ex * t, py - ey * t) < COAST;
  });
}

const answers = new Map<string, PhotoSource | null>();

/** Who has aerial photos of this place. */
export function photoSourceAt(at: LonLat): PhotoSource | null {
  // Asked again for every credit line and tile, mostly about the same place.
  const key = `${at[0].toFixed(3)},${at[1].toFixed(3)}`;
  const known = answers.get(key);
  if (known !== undefined) return known;
  const find = (test: (ring: number[][], at: LonLat) => boolean) => PHOTOS.find((p) => (areas[p.id] as number[][][]).some((ring) => test(ring, at)));
  const found = find(inside) ?? find(near) ?? null;
  if (answers.size > 500) answers.clear();
  answers.set(key, found);
  return found;
}

/** Sharp enough to lay under and on top of 3D buildings: about half a metre a pixel or better. */
export const sharpPhotoAt = (at: LonLat): PhotoSource | null => {
  const p = photoSourceAt(at);
  return p && p.maxZoom >= 18 ? p : null;
};

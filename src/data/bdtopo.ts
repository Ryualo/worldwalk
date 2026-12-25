import { bboxCentre, bboxesOverlap, bboxOf } from '@/core/geo';
import { pointInPolygon } from '@/core/polygon';
import type { BBox, BuildingAttributes, GeoBuilding, GeoPolygon, LonLat, Sourced } from '@/core/types';
import { photoSourceAt } from '@/map/imagery';
import type { RequestManager } from './http';
import type { BuildingDetailProvider, FetchOptions } from './providers';

interface Feature {
  geometry: { type: string; coordinates: number[][][][] } | null;
  properties: {
    hauteur: number | null;
    nombre_d_etages: number | null;
    materiaux_des_murs: string | null;
    materiaux_de_la_toiture: string | null;
    methode_d_acquisition_altimetrique: string | null;
    precision_altimetrique: number | null;
    etat_de_l_objet: string | null;
  };
}
interface Reference {
  polygon: GeoPolygon;
  box: BBox;
  attributes: BuildingAttributes;
}

const NAME = 'IGN BD TOPO';
/** Land registry codes. Two digits name two materials; the first that says something is the main one. */
const WALLS: Record<string, string> = { 1: 'stone', 2: 'stone', 3: 'concrete', 4: 'brick', 5: 'cement_block', 6: 'wood' };
const ROOFS: Record<string, string> = { 1: 'roof_tiles', 2: 'slate', 3: 'metal', 4: 'concrete' };
const decode = (code: string | null, table: Record<string, string>): string | undefined => [...(code ?? '')].map((c) => table[c]).find(Boolean);

function attributesOf(p: Feature['properties']): BuildingAttributes {
  const recorded = <T>(value: T, source: string): Sourced<T> => ({ value, basis: 'documented', source });
  const out: BuildingAttributes = {};
  if (p.hauteur && p.hauteur > 2) {
    const accuracy = p.precision_altimetrique && p.precision_altimetrique < 100 ? `, accurate to about ${p.precision_altimetrique} m` : '';
    // Most heights were interpolated from older surveys, which is not the same as measuring the building.
    const computed = !/photogramm|lidar|lev[ée]|gps/i.test(p.methode_d_acquisition_altimetrique ?? '');
    out.eaveHeight = { value: p.hauteur, basis: computed ? 'derived' : 'documented', source: `${NAME}, to the gutter${accuracy}` };
  }
  if (p.nombre_d_etages) out.levels = recorded(p.nombre_d_etages, `${NAME}, from the land registry`);
  const wall = decode(p.materiaux_des_murs, WALLS);
  if (wall) out.facadeMaterial = recorded(wall, `${NAME}, from the land registry`);
  const roof = decode(p.materiaux_de_la_toiture, ROOFS);
  if (roof) out.roofMaterial = recorded(roof, `${NAME}, from the land registry`);
  return out;
}

/** Points spread over an outline, all inside it. */
function samplesOf({ outer, holes }: GeoPolygon): LonLat[] {
  const [w, s, e, n] = bboxOf(outer);
  const out: LonLat[] = [];
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 6; j++) {
      const p: LonLat = [w + ((i + 0.5) / 6) * (e - w), s + ((j + 0.5) / 6) * (n - s)];
      if (pointInPolygon(p, { outer, holes })) out.push(p);
    }
  }
  return out;
}

/** Fills in what a building's own record lacks from the reference building it mostly stands on. Recorded values stay. */
export function merge(buildings: GeoBuilding[], references: Reference[]): GeoBuilding[] {
  return buildings.map((b) => {
    const box = bboxOf(b.footprint.outer);
    const near = references.filter((r) => bboxesOverlap(r.box, box));
    if (!near.length) return b;
    const points = samplesOf(b.footprint);
    let best: Reference | null = null;
    let most = points.length * 0.4;
    for (const r of near) {
      const hits = points.filter((p) => pointInPolygon(p, r.polygon)).length;
      if (hits > most) [best, most] = [r, hits];
    }
    if (!best) return b;
    const extra = { ...best.attributes };
    if (b.attributes.height) delete extra.eaveHeight;
    const attributes = { ...extra, ...Object.fromEntries(Object.entries(b.attributes).filter(([, v]) => v !== undefined)) };
    if (Object.keys(attributes).length === Object.keys(b.attributes).length) return b;
    return { ...b, attributes, provenance: { ...b.provenance, attribution: `${b.provenance.attribution} · ${BdTopoProvider.credit}` } };
  });
}

/** Heights, storeys and materials of buildings in France, from the national mapping agency. */
export class BdTopoProvider implements BuildingDetailProvider {
  static readonly credit = 'Heights and materials: IGN BD TOPO';
  readonly id = 'bdtopo';
  readonly label = NAME;
  readonly attribution = '© IGN France';
  readonly license = 'Licence Ouverte 2.0';

  constructor(private readonly http: RequestManager) {}

  covers(bbox: BBox): boolean {
    return photoSourceAt(bboxCentre(bbox))?.id === 'fr';
  }

  async fetchDetails(bbox: BBox, { signal }: FetchOptions): Promise<(buildings: GeoBuilding[]) => GeoBuilding[]> {
    const [w, s, e, n] = bbox.map((v) => Number(v.toFixed(5)));
    const fields = 'hauteur,nombre_d_etages,materiaux_des_murs,materiaux_de_la_toiture,methode_d_acquisition_altimetrique,precision_altimetrique,etat_de_l_objet,geometrie';
    const url = `https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=BDTOPO_V3:batiment&OUTPUTFORMAT=application/json&SRSNAME=EPSG:4326&PROPERTYNAME=${fields}&BBOX=${s},${w},${n},${e},urn:ogc:def:crs:EPSG::4326&COUNT=5000`;
    const data = await this.http.json<{ features?: Feature[] }>(url, { service: NAME, signal, timeoutMs: 10_000, retries: 0, cacheMs: 30 * 86_400_000 });
    const references = (data.features ?? []).flatMap((f): Reference[] => {
      if (f.geometry?.type !== 'MultiPolygon' || (f.properties.etat_de_l_objet && f.properties.etat_de_l_objet !== 'En service')) return [];
      const attributes = attributesOf(f.properties);
      const ring = (r: number[][]) => r.map(([x, y]): LonLat => [x, y]);
      return f.geometry.coordinates.map((p) => ({ polygon: { outer: ring(p[0]), holes: p.slice(1).map(ring) }, box: bboxOf(ring(p[0])), attributes }));
    });
    return (buildings) => merge(buildings, references);
  }
}

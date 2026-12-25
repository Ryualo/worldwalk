import { describe, expect, it } from 'vitest';
import { bboxAround, LocalFrame } from '@/core/geo';
import { BdTopoProvider } from '@/data/bdtopo';
import { RequestManager } from '@/data/http';
import { GeoDataService } from '@/data/service';
import type { GeoBuilding, LonLat } from '@/core/types';
import { building, documented, rect, spec } from '../helpers';

const PARIS: LonLat = [2.3653, 48.8553];
const at = new LocalFrame(PARIS);
const here = (x: number, y: number, w: number, d: number) => rect(w, d, x, y).map((p) => at.toLonLat(p));
const place = (x: number, y: number, attributes: GeoBuilding['attributes'] = {}): GeoBuilding => {
  const b = building(rect(12, 10), attributes);
  return { ...b, id: `${x}`, footprint: { outer: here(x, y, 12, 10), holes: [] } };
};
const feature = (x: number, y: number, properties: object) => ({
  geometry: { type: 'MultiPolygon', coordinates: [[[...here(x, y, 12, 10), here(x, y, 12, 10)[0]]]] },
  properties: { hauteur: 15.4, nombre_d_etages: 5, materiaux_des_murs: '14', materiaux_de_la_toiture: '30', methode_d_acquisition_altimetrique: 'Interpolation bâti BDTopo', precision_altimetrique: 2.5, etat_de_l_objet: 'En service', ...properties },
});
const cache = { get: async () => undefined, set: async () => undefined } as never;
const provider = (features: object[] | null) =>
  new BdTopoProvider(new RequestManager(cache, async () => (features ? new Response(JSON.stringify({ features })) : new Response('', { status: 500 }))));
const ask = async (list: GeoBuilding[], features: object[]) => (await provider(features).fetchDetails(bboxAround(PARIS, 100), {}))(list);

describe('French building records', () => {
  it('only answers for France', () => {
    expect(provider([]).covers(bboxAround(PARIS, 100))).toBe(true);
    expect(provider([]).covers(bboxAround([-73.985, 40.7484], 100))).toBe(false);
  });
  it('fills in what is missing and says how sure it is', async () => {
    const [b] = await ask([place(0, 0)], [feature(1, 1, {})]);
    expect(b.attributes.eaveHeight).toMatchObject({ value: 15.4, basis: 'derived' });
    expect(b.attributes.eaveHeight!.source).toContain('2.5 m');
    expect(b.attributes.levels).toMatchObject({ value: 5, basis: 'documented' });
    expect(b.attributes.facadeMaterial!.value).toBe('stone');
    expect(b.attributes.roofMaterial!.value).toBe('metal');
    expect(b.provenance.attribution).toContain('IGN');
  });
  it('calls a height recorded only when it was measured', async () => {
    const [b] = await ask([place(0, 0)], [feature(0, 0, { methode_d_acquisition_altimetrique: 'Photogrammétrie' })]);
    expect(b.attributes.eaveHeight!.basis).toBe('documented');
  });
  it('never replaces a recorded value', async () => {
    const [b] = await ask([place(0, 0, { height: documented(21), levels: documented(6) })], [feature(0, 0, {})]);
    expect(b.attributes.height!.value).toBe(21);
    expect(b.attributes.levels!.value).toBe(6);
    expect(b.attributes.eaveHeight).toBeUndefined();
  });
  it('leaves buildings alone that it has no record of, or that are gone', async () => {
    const list = [place(0, 0)];
    expect((await ask(list, [feature(60, 0, {})]))[0]).toBe(list[0]);
    expect((await ask(list, [feature(0, 0, { etat_de_l_objet: 'En ruine' })]))[0]).toBe(list[0]);
    expect((await ask(list, [feature(0, 0, { hauteur: null, nombre_d_etages: null, materiaux_des_murs: '00', materiaux_de_la_toiture: null })]))[0]).toBe(list[0]);
  });
  it('does not hold up the buildings when it fails', async () => {
    const list = [place(0, 0)];
    const data = new GeoDataService({ buildings: [{ id: 'x', label: 'x', fetchBuildings: async () => list }], details: [provider(null)], context: [], geocoding: [], indoor: [], elevation: null } as never);
    expect((await data.buildings(bboxAround(PARIS, 100))).buildings).toBe(list);
  });
  it('adds the roof on top of a height to the gutter', () => {
    const flat = spec(building(rect(12, 10), { eaveHeight: documented(15), levels: documented(5) }));
    expect(flat.height.value).toBeCloseTo(15);
    expect(flat.eave).toBeCloseTo(15);
    const tiled = spec(building(rect(12, 10), { eaveHeight: documented(15), roofMaterial: documented('slate') }));
    expect(tiled.roof.shape).toBe('gabled');
    expect(tiled.eave).toBeCloseTo(15);
    expect(tiled.height.value).toBeGreaterThan(16);
    expect(tiled.height.basis).toBe('derived');
  });
});

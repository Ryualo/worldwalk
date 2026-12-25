import { describe, expect, it } from 'vitest';
import { readSettings } from '@/app/settings';
import { photoSourceAt, sharpPhotoAt, PHOTOS } from '@/map/imagery';
import { join } from '@/map/names';
import { unwrap } from '@/map/tileMaker';
import { creditFor } from '@/map/types';
import { zoomFor } from '@/scene/ground';
import type { LonLat } from '@/core/types';

describe('aerial photo sources', () => {
  it.each([
    [[2.3653, 48.8553], 'fr'], [[4.8836, 52.3745], 'nl'], [[7.4474, 46.948], 'ch'], [[16.3725, 48.2085], 'at'], [[139.7671, 35.6812], 'jp'], [[-73.985, 40.7484], 'us'],
    [[-0.1276, 51.5072], undefined], [[13.405, 52.52], undefined], [[-30, 40], undefined],
  ] as [LonLat, string | undefined][])('%j is photographed by %s', (at, id) => {
    expect(photoSourceAt(at)?.id).toBe(id);
  });
  it('only lays photos under buildings where they are sharp enough', () => {
    expect(sharpPhotoAt([2.3653, 48.8553])?.id).toBe('fr');
    expect(sharpPhotoAt([-73.985, 40.7484])).toBeNull();
  });
  it('asks for tiles over https with every coordinate filled in', () => {
    for (const p of PHOTOS) {
      const url = p.url({ z: 17, x: 66364, y: 45087 });
      expect(url).toMatch(/^https:/);
      for (const n of ['17', '66364', '45087']) expect(url).toContain(n);
    }
  });
  it('credits whoever took the picture on screen', () => {
    expect(creditFor('satellite', [2.36, 48.85], 1)).toContain('IGN');
    expect(creditFor('satellite', [2.36, 48.85], 5000)).toContain('Sentinel-2');
    expect(creditFor('satellite', [13.4, 52.5], 1)).toContain('Sentinel-2');
    expect(creditFor('map', [2.36, 48.85], 1)).toContain('OpenStreetMap');
  });
});

describe('map drawing', () => {
  it('continues a coastline past the date line and repeats it on the other side', () => {
    const rings = unwrap([[170, 60], [-170, 60], [-170, 70], [170, 70], [170, 60]]);
    expect(rings).toHaveLength(2);
    expect(rings[0].map((p) => p[0])).toEqual([170, 190, 190, 170, 170]);
    expect(rings[1].map((p) => p[0])).toEqual([-190, -170, -170, -190, -190]);
  });
  it('closes a coastline that goes all the way round below the map', () => {
    const [ring] = unwrap([[-180, -80], [-60, -70], [60, -70], [179, -80], [-180, -80]]);
    expect(ring.slice(-3)).toEqual([[180, -80], [180, -86], [-180, -86]]);
  });
  it('leaves other coastlines alone', () => {
    const ring: LonLat[] = [[0, 0], [10, 0], [10, 10], [0, 0]];
    expect(unwrap(ring)).toEqual([ring]);
  });
  it('joins the pieces of a street whichever way each was drawn', () => {
    const lines = join([[[10, 0], [20, 0]], [[10, 0], [0, 0]], [[20, 0], [30, 5]], [[100, 100], [110, 100]]]);
    expect(lines).toHaveLength(2);
    const xs = lines[0].map((p) => p[0]);
    expect(xs[0] < xs[3] ? xs : xs.reverse()).toEqual([0, 10, 20, 30]);
  });
  it('picks tiles about as sharp as the ground needs', () => {
    expect(zoomFor(0, 40_075_017 / 512 / 2 ** 15, 19)).toBe(15);
    expect(zoomFor(48.85, 0.01, 18)).toBe(18);
  });
});

describe('the default map', () => {
  const stored = (value: object) => {
    return readSettings({ getItem: () => JSON.stringify(value) } as unknown as Storage).basemap;
  };
  it('moves people from the old default to the street map once, and respects a later choice', () => {
    expect(stored({ basemap: 'night' })).toBe('map');
    expect(stored({ basemap: 'night', revision: 2 })).toBe('night');
    expect(stored({ basemap: 'satellite' })).toBe('satellite');
    expect(stored({ basemap: 'usgs' })).toBe('map');
  });
});

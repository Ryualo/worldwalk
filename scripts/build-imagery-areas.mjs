// Builds src/assets/imagery-areas.json: outlines of the countries whose own open aerial photos the
// app shows (Natural Earth 1:50m, public domain).
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { feature } from 'topojson-client';

const require = createRequire(import.meta.url);
const world = JSON.parse(readFileSync(require.resolve('world-atlas/countries-50m.json'), 'utf8'));
const WANTED = { France: 'fr', Netherlands: 'nl', Switzerland: 'ch', Austria: 'at', Japan: 'jp', 'United States of America': 'us' };
const r = (v) => Number(v.toFixed(2));
const size = (ring) => Math.abs(ring.reduce((s, p, i) => s + p[0] * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * p[1], 0) / 2);
const out = {};
for (const f of feature(world, world.objects.countries).features) {
  const id = WANTED[f.properties.name];
  if (!id) continue;
  const rings = (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates).map((p) => p[0]).filter((x) => size(x) > 0.01);
  // The Dutch photos cover the European part only.
  const gap = id === 'us' ? 0.05 : 0.02; // wide borders need no detail
  out[id] = rings.filter((x) => id !== 'nl' || x[0][1] > 50).map((x) => x.reduce((kept, [a, b]) => {
    const last = kept.at(-1);
    if (!last || Math.hypot(a - last[0], b - last[1]) > gap) kept.push([r(a), r(b)]);
    return kept;
  }, [])).filter((x) => x.length > 3);
}
writeFileSync('src/assets/imagery-areas.json', JSON.stringify(out));
console.log(Object.entries(out).map(([k, v]) => `${k}: ${v.length} outlines, ${v.flat().length} points`).join('\n'));
